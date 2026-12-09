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
if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker CLI was not found." }

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
try {
  # Rendered Compose output can contain secrets, so validate it without displaying it.
  $null = @(& $verifier -EnvFile $EnvFile -ComposeFile $ComposeFile *>&1)
  $validationExitCode = $LASTEXITCODE
} catch {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}
if ($validationExitCode -ne 0) {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}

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
  "--env-file", $EnvFile, "-f", $ComposeFile, "start"
) + $selectedServices
try {
  docker @composeArguments
} catch {
  throw "Docker Compose start could not be invoked. Check Docker Compose access and retry."
}
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) { throw "Docker Compose start failed (exit $exitCode). Confirm that the selected containers already exist, then retry." }

Write-Host ("Start command succeeded for existing containers: {0}; service health was not checked." -f ($selectedServices -join ", "))
