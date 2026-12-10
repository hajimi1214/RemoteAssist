[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string[]]$Service = @(),
  [ValidateRange(1, 2147483647)]
  [int]$Tail = 200,
  [string]$Since,
  [switch]$Follow
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
$sinceSpecified = $PSBoundParameters.ContainsKey("Since")
if ($sinceSpecified -and $Since -notmatch '^0*[1-9][0-9]*[smh]$') {
  throw "Invalid log time range. Use a positive integer followed by s, m, or h (for example, 30m)."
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
if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker CLI was not found. Install Docker Desktop or the Docker CLI, then retry." }
foreach ($serviceName in $Service) {
  if ([string]::IsNullOrWhiteSpace($serviceName) -or $serviceName -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]*$') {
    throw "Invalid Compose service name. Use a service name from the selected Compose file."
  }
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

$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "logs", "--tail", [string]$Tail)
if ($sinceSpecified) { $composeArguments += @("--since", $Since) }
if ($Follow) { $composeArguments += "--follow" }
$composeArguments += $Service

try {
  docker @composeArguments
} catch {
  throw "Docker Compose logs could not be invoked. Check Docker Compose access and retry."
}
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) { throw "Docker Compose logs failed (exit $exitCode)." }
