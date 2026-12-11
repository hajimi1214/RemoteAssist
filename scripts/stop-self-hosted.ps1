[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string[]]$Service = @(),
  [ValidateRange(1, 300)]
  [int]$DockerTimeoutSeconds = 15
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
$allowedServices = @("postgres", "signaling", "coturn", "caddy")
$selectedServices = @()
$seenServices = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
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

function Invoke-StopDockerCommand([string[]]$Arguments) {
  if ($useBoundedDockerProcess) {
    return Invoke-BoundedDockerStatus $dockerPath $Arguments ($DockerTimeoutSeconds * 1000)
  }
  $output = @(& $dockerPath @Arguments 2>$null | ForEach-Object { [string]$_ }) -join "`n"
  $exitCode = $LASTEXITCODE
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $exitCode; Output = $output }
}

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
try {
  # Rendered Compose configuration can contain secrets, so validate without displaying it.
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

if ($selectedServices.Count -eq 0 -or $selectedServices -contains "signaling") {
  Write-Warning "Stopping signaling interrupts active RemoteAssist sessions. Clients must create or join a new session after signaling is available again."
}
if ($selectedServices.Count -eq 0 -or $selectedServices -contains "postgres") {
  Write-Warning "Stopping PostgreSQL may temporarily make database-dependent signaling requests and health checks unavailable."
}

$engineResult = $null
try {
  $engineResult = Invoke-StopDockerCommand @("info")
} catch {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.TimedOut) {
  throw "Docker Engine preflight timed out (docker_engine_query_timeout). Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.ExitCode -ne 0) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "stop")
if ($selectedServices.Count -gt 0) { $composeArguments += $selectedServices }
try {
  $composeResult = Invoke-StopDockerCommand $composeArguments
} catch {
  throw "Docker Compose stop could not be invoked. Check Docker Compose access and retry."
}
if ($composeResult.TimedOut) {
  throw "Docker Compose stop timed out (compose_stop_timeout). Selected services may be partially stopped; no additional stop or rollback was attempted."
}
if ($composeResult.ExitCode -ne 0) { throw "Docker Compose stop failed (exit $($composeResult.ExitCode))." }

if ($selectedServices.Count -gt 0) {
  Write-Host ("RemoteAssist self-hosted services stopped: {0}. PostgreSQL data volumes were preserved." -f ($selectedServices -join ", "))
} else {
  Write-Host "RemoteAssist self-hosted services stopped. PostgreSQL data volumes were preserved."
}
