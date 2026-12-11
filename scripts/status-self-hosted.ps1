[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$HealthCheckUrl = "",
  [switch]$RequireHealthy,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

$healthCheckUri = $null
$statusFailureCode = "status_check_failed"
try {
$statusFailureCode = "invalid_project_name"
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
$statusFailureCode = "status_check_failed"
$EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
$ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) {
  $statusFailureCode = "invalid_health_check_url"
  $healthCheckUri = Resolve-HealthCheckUri $HealthCheckUrl
}
$statusFailureCode = "status_check_failed"
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
  $statusFailureCode = "env_file_not_found"
  throw "Deployment env file not found: $EnvFile"
}
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) {
  $statusFailureCode = "compose_file_not_found"
  throw "Docker Compose file not found: $ComposeFile"
}
if (!(Get-Command docker -ErrorAction SilentlyContinue)) {
  $statusFailureCode = "docker_cli_not_found"
  throw "Docker CLI was not found. Install Docker Desktop or the Docker CLI, then retry."
}

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
$statusFailureCode = "config_validation_failed"
try {
  # The verifier renders effective Compose configuration, which can contain secrets.
  $verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
  $null = @(& $verifier @verifierArguments *>&1)
  $validationExitCode = $LASTEXITCODE
} catch {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}
if ($validationExitCode -ne 0) {
  $statusFailureCode = "config_validation_failed"
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}

$dockerEngineAvailable = $false
$statusFailureCode = "docker_engine_unavailable"
try {
  docker info 1>$null 2>$null
  $dockerEngineAvailable = $LASTEXITCODE -eq 0
} catch {
  $dockerEngineAvailable = $false
}
if (!$dockerEngineAvailable) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "ps", "--all", "--format", "json")
$statusFailureCode = "compose_status_query_failed"
try {
  $composeOutput = @((docker @composeArguments 2>$null) | ForEach-Object { [string]$_ }) -join "`n"
} catch {
  throw "Could not query the selected Compose service status. Check Docker Compose access and retry."
}
$composeExitCode = $LASTEXITCODE
if ($composeExitCode -ne 0) {
  $statusFailureCode = "compose_status_query_failed"
  throw "Could not query the selected Compose service status (exit $composeExitCode). Check Docker Engine, Compose access, and the selected project."
}
$statusFailureCode = "status_check_failed"

$containers = @()
if (![string]::IsNullOrWhiteSpace($composeOutput)) {
  $records = @()
  $statusFailureCode = "compose_status_invalid_json"
  try {
    $parsed = ConvertFrom-Json -InputObject $composeOutput -ErrorAction Stop
    if ($null -eq $parsed) {
      throw "No JSON value was returned."
    }
  } catch {
    # Some Compose versions emit one JSON object per line instead of an array.
    try {
      $parsed = @($composeOutput -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
        ConvertFrom-Json -InputObject $_ -ErrorAction Stop
      })
    } catch {
      $statusFailureCode = "compose_status_invalid_json"
      throw "Compose returned an invalid service-status response. No raw Docker output was displayed."
    }
  }
  if ($parsed -is [System.Array]) {
    $records = @($parsed)
  } else {
    $records = @($parsed)
  }
  foreach ($record in $records) {
    $serviceProperty = $record.PSObject.Properties["Service"]
    $stateProperty = $record.PSObject.Properties["State"]
    if (!$serviceProperty -or !$stateProperty -or [string]::IsNullOrWhiteSpace([string]$serviceProperty.Value)) {
      $statusFailureCode = "compose_status_invalid_json"
      throw "Compose returned an invalid service-status response. No raw Docker output was displayed."
    }
    $healthProperty = $record.PSObject.Properties["Health"]
    $statusProperty = $record.PSObject.Properties["Status"]
    $exitCodeProperty = $record.PSObject.Properties["ExitCode"]
    $idProperty = $record.PSObject.Properties["ID"]
    $containers += [pscustomobject]@{
      Id = if ($idProperty) { [string]$idProperty.Value } else { "" }
      Service = [string]$serviceProperty.Value
      State = [string]$stateProperty.Value
      Health = if ($healthProperty) { [string]$healthProperty.Value } else { "" }
      Status = if ($statusProperty) { [string]$statusProperty.Value } else { "" }
      ExitCode = if ($exitCodeProperty -and $null -ne $exitCodeProperty.Value) { [int]$exitCodeProperty.Value } else { $null }
      RestartCount = $null
    }
  }
}
$statusFailureCode = "status_check_failed"

$restartCountById = @{}
$inspectIds = @($containers | Where-Object { $_.Id -match '\A[0-9a-fA-F]{12,64}\z' } | ForEach-Object { $_.Id } | Select-Object -Unique)
if ($inspectIds.Count -gt 0) {
  $inspectSucceeded = $false
  $inspectLines = @()
  try {
    $inspectLines = @(docker inspect --type=container --format '{{json .RestartCount}}' @inspectIds 2>$null | ForEach-Object { [string]$_ })
    $inspectSucceeded = $LASTEXITCODE -eq 0
  } catch {
    $inspectSucceeded = $false
  }

  if ($inspectSucceeded) {
    $inspectLines = @($inspectLines | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
    if ($inspectLines.Count -eq $inspectIds.Count) {
      for ($index = 0; $index -lt $inspectIds.Count; $index++) {
        $restartCount = [long]0
        if ([long]::TryParse([string]$inspectLines[$index], [System.Globalization.NumberStyles]::Integer,
            [System.Globalization.CultureInfo]::InvariantCulture, [ref]$restartCount) -and $restartCount -ge 0) {
          $restartCountById[$inspectIds[$index]] = $restartCount
        }
      }
    }
  }
}
$global:LASTEXITCODE = $composeExitCode
foreach ($container in $containers) {
  if ($restartCountById.ContainsKey($container.Id)) {
    $container.RestartCount = [long]$restartCountById[$container.Id]
  }
}

# The migration container is a one-shot maintenance task, not a long-running service.
$expectedServices = @("postgres", "signaling", "coturn", "caddy")
$healthy = $true
$serviceResults = @()
$warnings = @()
if (!$Json) { Write-Output "RemoteAssist self-hosted service status (read-only):" }
foreach ($service in $expectedServices) {
  $instances = @($containers | Where-Object { $_.Service -ceq $service })
  if (!$instances.Count) {
    $serviceResults += [pscustomobject][ordered]@{ name = $service; state = "missing"; health = "unknown"; required = $true; present = $false }
    if (!$Json) { Write-Output ("  {0}: MISSING; health=unknown; status=no container is present" -f $service) }
    $healthy = $false
    continue
  }

  foreach ($instance in $instances) {
    $state = if ([string]::IsNullOrWhiteSpace($instance.State)) { "unknown" } else { $instance.State.ToLowerInvariant() }
    $health = if ([string]::IsNullOrWhiteSpace($instance.Health)) { "not_reported" } else { $instance.Health.ToLowerInvariant() }
    $serviceResult = [ordered]@{ name = $service; state = $state; health = $health; required = $true; present = $true }
    if ($null -ne $instance.ExitCode) { $serviceResult.exitCode = [int]$instance.ExitCode }
    $serviceResult.restartCount = if ($null -ne $instance.RestartCount) { [long]$instance.RestartCount } else { $null }
    $serviceResults += [pscustomobject]$serviceResult
    if (!$Json) {
      $displayHealth = if ($health -ceq "not_reported") { "not reported" } else { $health }
      $status = if ([string]::IsNullOrWhiteSpace($instance.Status)) { "not reported" } else { $instance.Status }
      $exitCode = if ($null -ne $instance.ExitCode) { "; exitCode=$($instance.ExitCode)" } else { "" }
      $restartCount = if ($null -ne $instance.RestartCount) { [string]$instance.RestartCount } else { "unknown" }
      Write-Output ("  {0}: state={1}; health={2}; status={3}{4}; restartCount={5}" -f $service, $state, $displayHealth, $status, $exitCode, $restartCount)
    }
    if ($state -cne "running" -or $health -cne "healthy") { $healthy = $false }
  }
}

$runningSignalingInstances = @($containers | Where-Object {
  $_.Service -ceq "signaling" -and ([string]$_.State).Trim() -ieq "running"
})
if ($runningSignalingInstances.Count -gt 1) {
  $healthy = $false
  $warnings += [pscustomobject][ordered]@{
    code = "multiple_signaling_replicas"
    message = "More than one signaling container is running; active sessions are held in process memory. Use a single signaling instance."
  }
  if (!$Json) {
    Write-Output "WARNING: More than one signaling container is running; active sessions are held in process memory. Use a single signaling instance."
  }
}

foreach ($instance in @($containers | Where-Object { $_.Service -cnotin $expectedServices })) {
  $state = if ([string]::IsNullOrWhiteSpace($instance.State)) { "unknown" } else { $instance.State.ToLowerInvariant() }
  $health = if ([string]::IsNullOrWhiteSpace($instance.Health)) { "not_reported" } else { $instance.Health.ToLowerInvariant() }
  $serviceResult = [ordered]@{ name = $instance.Service; state = $state; health = $health; required = $false; present = $true }
  if ($null -ne $instance.ExitCode) { $serviceResult.exitCode = [int]$instance.ExitCode }
  $serviceResult.restartCount = if ($null -ne $instance.RestartCount) { [long]$instance.RestartCount } else { $null }
  $serviceResults += [pscustomobject]$serviceResult
  if (!$Json) {
    $displayHealth = if ($health -ceq "not_reported") { "not reported" } else { $health }
    $status = if ([string]::IsNullOrWhiteSpace($instance.Status)) { "not reported" } else { $instance.Status }
    $exitCode = if ($null -ne $instance.ExitCode) { "; exitCode=$($instance.ExitCode)" } else { "" }
    $restartCount = if ($null -ne $instance.RestartCount) { [string]$instance.RestartCount } else { "unknown" }
    Write-Output ("  {0}: state={1}; health={2}; status={3}{4}; restartCount={5} (non-runtime service)" -f $instance.Service, $state, $displayHealth, $status, $exitCode, $restartCount)
  }
}

$healthEndpoint = [ordered]@{ status = "not_checked"; diagnostic = "not_checked" }
if ($healthCheckUri) {
  $healthDiagnostic = "worker_failed"
  $healthEndpointHealthy = Test-HealthEndpointWithDiagnostic $healthCheckUri ([ref]$healthDiagnostic)
  $healthEndpoint.status = if ($healthEndpointHealthy) { "healthy" } else { "unhealthy" }
  $healthEndpoint.diagnostic = $healthDiagnostic
  if (!$Json) { Write-Output ("  HTTPS /healthz endpoint: {0} (diagnostic={1})" -f $(if ($healthEndpointHealthy) { "HEALTHY" } else { "UNHEALTHY" }), $healthDiagnostic) }
  if (!$healthEndpointHealthy) { $healthy = $false }
}

if ($Json) {
  $jsonResult = [ordered]@{
    status = if ($healthy) { "HEALTHY" } else { "DEGRADED" }
    healthy = $healthy
    services = @($serviceResults)
    healthEndpoint = $healthEndpoint
    warnings = @($warnings)
    error = $null
  }
  Write-Output (ConvertTo-Json -InputObject $jsonResult -Depth 8 -Compress)
} else {
  if ($healthy) {
    Write-Output "Deployment runtime services: HEALTHY"
  } else {
    Write-Output "Deployment runtime services: DEGRADED"
  }
  Write-Output "This local Compose snapshot does not verify external network reachability or client connectivity."
}
if (!$healthy -and $RequireHealthy) {
  if ($Json) { exit 1 }
  throw "Deployment runtime services are degraded."
}
} catch {
  if ($Json) {
    $jsonErrorResult = [ordered]@{
      status = "ERROR"
      healthy = $false
      services = @()
      healthEndpoint = [ordered]@{ status = "not_checked"; diagnostic = "not_checked" }
      warnings = @()
      error = $statusFailureCode
    }
    Write-Output (ConvertTo-Json -InputObject $jsonErrorResult -Depth 8 -Compress)
    exit 1
  }
  throw
}
