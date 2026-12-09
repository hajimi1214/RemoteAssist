[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string[]]$Service = @()
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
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
if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker CLI was not found." }

$dockerEngineAvailable = $false
try {
  docker info 1>$null 2>$null
  $dockerEngineAvailable = $LASTEXITCODE -eq 0
} catch {
  $dockerEngineAvailable = $false
}
if (!$dockerEngineAvailable) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeArguments = @(
  "compose", "--project-directory", (Join-Path $root "deploy"),
  "--env-file", $EnvFile, "-f", $ComposeFile, "stop"
)
if ($selectedServices.Count -gt 0) { $composeArguments += $selectedServices }
try {
  docker @composeArguments
} catch {
  throw "Docker Compose stop could not be invoked: $($_.Exception.Message)"
}
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) { throw "Docker Compose stop failed (exit $exitCode)." }

if ($selectedServices.Count -gt 0) {
  Write-Host ("RemoteAssist self-hosted services stopped: {0}. PostgreSQL data volumes were preserved." -f ($selectedServices -join ", "))
} else {
  Write-Host "RemoteAssist self-hosted services stopped. PostgreSQL data volumes were preserved."
}
