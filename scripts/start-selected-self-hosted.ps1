[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$HealthCheckUrl = "",
  [string[]]$Service = @(),
  [ValidateRange(1, 300)]
  [int]$HealthTimeoutSeconds = 60,
  [ValidateRange(1, 300)]
  [int]$DockerTimeoutSeconds = 15
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
. (Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
$healthCheckUrlSpecified = $PSBoundParameters.ContainsKey("HealthCheckUrl")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
if ($healthCheckUrlSpecified) {
  $healthCheckUri = Resolve-HealthCheckUri $HealthCheckUrl
}
$allowedServices = @("postgres", "signaling", "coturn", "caddy")
$selectedServices = @()
$seenServices = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
if ($Service.Count -eq 0) {
  throw "Specify one or more runtime services: postgres, signaling, coturn, caddy."
}
foreach ($serviceName in $Service) {
  if ([string]::IsNullOrWhiteSpace($serviceName) -or $serviceName -notin $allowedServices -or !$seenServices.Add($serviceName)) {
    throw "Service names must be unique runtime services: postgres, signaling, coturn, caddy."
  }
  $selectedServices += $serviceName.ToLowerInvariant()
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

$EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
$ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw "Deployment env file not found: $EnvFile" }
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) { throw "Docker Compose file not found: $ComposeFile" }
$dockerCommand = Get-Command docker -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$dockerCommand) { throw "Docker CLI was not found." }
$dockerPath = if ($dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application) { $dockerCommand.Source } else { $dockerCommand.Name }
$useBoundedDockerProcess = $dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application -and
  [System.IO.Path]::GetExtension([string]$dockerPath).ToLowerInvariant() -notin @(".cmd", ".bat")

function Invoke-SelectedDockerCommand([string[]]$Arguments) {
  if ($useBoundedDockerProcess) {
    return Invoke-BoundedDockerStatus $dockerPath $Arguments ($DockerTimeoutSeconds * 1000)
  }
  $output = @(& $dockerPath @Arguments 2>$null | ForEach-Object { [string]$_ }) -join "`n"
  $exitCode = $LASTEXITCODE
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $exitCode; Output = $output }
}

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
try {
  # Rendered Compose output can contain secrets, so validate it without displaying it.
  $verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
  $null = @(& $verifier @verifierArguments *>&1)
  $validationExitCode = $LASTEXITCODE
} catch {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}
if ($validationExitCode -ne 0) {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}

$engineResult = $null
try {
  $engineResult = Invoke-SelectedDockerCommand @("info")
} catch {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.TimedOut) {
  throw "Docker Engine preflight timed out (docker_engine_query_timeout). Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.ExitCode -ne 0) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composePrefix = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composePrefix += @("--project-name", $ProjectName) }
$composePrefix += @("--env-file", $EnvFile, "-f", $ComposeFile)
$statusResult = $null
try {
  $statusResult = Invoke-SelectedDockerCommand ($composePrefix + @("ps", "--all", "--format", "json"))
} catch {
  throw "Selected container status query failed (selected_container_query_failed). No services were started."
}
if ($statusResult.TimedOut) {
  throw "Selected container status query timed out (selected_container_query_timeout). No services were started."
}
if ($statusResult.ExitCode -ne 0) {
  throw "Selected container status query failed (selected_container_query_failed). No services were started."
}

$statusOutput = [string]$statusResult.Output
$statusRecords = @()
if (![string]::IsNullOrWhiteSpace($statusOutput)) {
  $statusParseFailed = $false
  try {
    $parsedStatus = ConvertFrom-Json -InputObject $statusOutput -ErrorAction Stop
  } catch {
    $statusParseFailed = $true
  }
  if ($statusParseFailed) {
    foreach ($line in @($statusOutput -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) })) {
      try {
        $lineRecord = ConvertFrom-Json -InputObject $line -ErrorAction Stop
      } catch {
        throw "Selected container status response was invalid (selected_container_status_invalid). No services were started."
      }
      if ($null -eq $lineRecord -or $lineRecord -isnot [System.Management.Automation.PSCustomObject]) {
        throw "Selected container status response was invalid (selected_container_status_invalid). No services were started."
      }
      $statusRecords += $lineRecord
    }
  } elseif ($null -eq $parsedStatus) {
    if ($statusOutput.Trim() -notmatch '\A\[\s*\]\z') {
      throw "Selected container status response was invalid (selected_container_status_invalid). No services were started."
    }
  } elseif ($parsedStatus -is [System.Array]) {
    $statusRecords = @($parsedStatus)
  } else {
    $statusRecords = @($parsedStatus)
  }
}

$existingServices = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($record in $statusRecords) {
  if ($null -eq $record -or $record -isnot [System.Management.Automation.PSCustomObject]) {
    throw "Selected container status response was invalid (selected_container_status_invalid). No services were started."
  }
  $serviceProperty = $record.PSObject.Properties["Service"]
  if (!$serviceProperty -or [string]::IsNullOrWhiteSpace([string]$serviceProperty.Value)) {
    throw "Selected container status response was invalid (selected_container_status_invalid). No services were started."
  }
  [void]$existingServices.Add([string]$serviceProperty.Value)
}

$missingServices = @($selectedServices | Where-Object { !$existingServices.Contains($_) })
if ($missingServices.Count -gt 0) {
  throw "Selected containers are missing: $($missingServices -join ", ") (selected_container_missing). Create the deployment with scripts/start-self-hosted.ps1, then retry. No services were started."
}

$composeArguments = $composePrefix + @("start") + $selectedServices
try {
  $composeResult = Invoke-SelectedDockerCommand $composeArguments
} catch {
  throw "Docker Compose start could not be invoked. Check Docker Compose access and retry."
}
if ($composeResult.TimedOut) {
  throw "Docker Compose start timed out (compose_start_timeout). The selected containers may already be starting; no services were stopped or rolled back."
}
if ($composeResult.ExitCode -ne 0) { throw "Docker Compose start failed (exit $($composeResult.ExitCode)). Confirm that the selected containers already exist, then retry." }

Wait-SelfHostedServicesHealthy -Action "Start" -DockerArguments $composePrefix -SelectedServices $selectedServices -TimeoutSeconds $HealthTimeoutSeconds

if ($healthCheckUrlSpecified) {
  Write-Host "Checking the external HTTPS /healthz endpoint..."
  if (!(Test-HealthEndpoint $healthCheckUri)) {
    throw "Start completed and selected Compose services are healthy, but external HTTPS /healthz verification failed. Services were not stopped or rolled back. Check DNS, certificate trust, and service health before retrying."
  }
  Write-Host "External HTTPS /healthz verification passed."
}
