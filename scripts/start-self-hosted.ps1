[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = ""
)

$ErrorActionPreference = "Stop"
# Preserve Docker's exit code while keeping the same checks in PowerShell 7 and Windows PowerShell.
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot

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
& $verifier -EnvFile $EnvFile -ComposeFile $ComposeFile
$validationExitCode = $LASTEXITCODE
if ($validationExitCode -ne 0) { throw "Deployment configuration validation failed (exit $validationExitCode)." }

$composeBase = @(
  "compose", "--project-directory", (Join-Path $root "deploy"),
  "--env-file", $EnvFile, "-f", $ComposeFile
)
$phases = @(
  @{ Name = "PostgreSQL startup"; Arguments = @("up", "-d", "--wait", "postgres") },
  @{ Name = "Signaling image build"; Arguments = @("build", "signaling") },
  @{ Name = "One-shot database migration"; Arguments = @("run", "--rm", "--no-deps", "signaling-migrate") },
  @{ Name = "Service startup"; Arguments = @("up", "-d", "--wait", "--no-build") }
)

foreach ($phase in $phases) {
  Write-Host "Starting $($phase.Name)..."
  $arguments = $composeBase + $phase.Arguments
  docker @arguments
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "$($phase.Name) failed (exit $exitCode); later startup steps were not run." }
}

Write-Host "RemoteAssist self-hosted services are healthy."
