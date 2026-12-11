[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$HealthCheckUrl = "",
  [ValidateRange(1, 300)]
  [int]$HealthTimeoutSeconds = 60,
  [ValidateRange(1, 300)]
  [int]$DockerTimeoutSeconds = 15
)

$ErrorActionPreference = "Stop"
# Preserve Docker's exit code while keeping the same checks in PowerShell 7 and Windows PowerShell.
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
$healthCheckUrlSpecified = $PSBoundParameters.ContainsKey("HealthCheckUrl")
if ($projectNameSpecified -and ($ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, or underscores, starting with a lowercase letter or digit."
}
if ($healthCheckUrlSpecified) {
  . (Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1")
  $healthCheckUri = Resolve-HealthCheckUri $HealthCheckUrl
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

function Invoke-StartupDockerCommand([string[]]$Arguments) {
  if ($useBoundedDockerProcess) {
    return Invoke-BoundedDockerStatus $dockerPath $Arguments ($DockerTimeoutSeconds * 1000)
  }
  $output = @(& $dockerPath @Arguments 2>$null | ForEach-Object { [string]$_ }) -join "`n"
  $exitCode = $LASTEXITCODE
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $exitCode; Output = $output }
}

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
$verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
& $verifier @verifierArguments
$validationExitCode = $LASTEXITCODE
if ($validationExitCode -ne 0) { throw "Deployment configuration validation failed (exit $validationExitCode)." }

$engineResult = $null
try {
  $engineResult = Invoke-StartupDockerCommand @("info")
} catch {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.TimedOut) {
  throw "Docker Engine preflight timed out (docker_engine_query_timeout). Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.ExitCode -ne 0) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeBase = @(
  "compose", "--project-directory", (Join-Path $root "deploy"),
  "--env-file", $EnvFile, "-f", $ComposeFile
)
if ($projectNameSpecified) { $composeBase += @("--project-name", $ProjectName) }
$signalingStatusArguments = $composeBase + @("ps", "--quiet", "signaling")
try {
  $signalingStatusResult = Invoke-StartupDockerCommand $signalingStatusArguments
} catch {
  throw "Could not determine whether signaling is already running. No services were changed; check the selected Compose deployment status and retry."
}
$signalingStatusError = if ($signalingStatusResult.TimedOut) { "signaling_status_query_timeout" } else { "signaling_status_query_failed" }
if ($signalingStatusResult.TimedOut) {
  throw "Could not determine whether signaling is already running ($signalingStatusError). No services were changed; check the selected Compose deployment status and retry."
}
$signalingStatusExitCode = $signalingStatusResult.ExitCode
if ($signalingStatusExitCode -ne 0) {
  throw "Could not determine whether signaling is already running (exit $signalingStatusExitCode). No services were changed; check the selected Compose deployment status and retry."
}
$runningSignaling = @([string]$signalingStatusResult.Output -split "`r?`n" | ForEach-Object { $_ })
$runningSignaling = @($runningSignaling | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($runningSignaling.Count -gt 0) {
  throw "Signaling is already running. This startup command will not build an image or run migrations against a running service. Back up the database and use scripts/upgrade-self-hosted.ps1 for an intentional upgrade. No services were changed."
}

$rolePreflightPath = Join-Path $PSScriptRoot "postgres-role-preflight.ps1"
if (!(Test-Path -LiteralPath $rolePreflightPath -PathType Leaf)) { throw "PostgreSQL role preflight helper not found: $rolePreflightPath" }
. $rolePreflightPath
$rolePreflight = Get-PostgresRolePreflightScript
$waitTimeoutArguments = @("--wait-timeout", [string]$HealthTimeoutSeconds)
$phases = @(
  @{ Name = "PostgreSQL startup"; Arguments = (@("up", "-d", "--wait") + $waitTimeoutArguments + @("postgres")) },
  @{ Name = "Signaling image build"; Arguments = @("build", "signaling") },
  @{ Name = "One-shot database migration"; Arguments = @("run", "--rm", "--no-deps", "signaling-migrate") },
  @{ Name = "Service startup"; Arguments = (@("up", "-d", "--wait") + $waitTimeoutArguments + @("--no-build")) }
)

function Stop-StartupFailure([string]$Message) {
  $Message += " Some services may already be running after a partial startup; inspect Docker Compose service status. This script does not automatically stop or roll back services."
  throw $Message
}

foreach ($phase in $phases) {
  Write-Host "Starting $($phase.Name)..."
  $arguments = $composeBase + $phase.Arguments
  try {
    $phaseResult = Invoke-StartupDockerCommand $arguments
  } catch {
    Stop-StartupFailure "$($phase.Name) could not be invoked; later startup steps were not run."
  }
  $phaseTimeoutCode = switch -Exact ($phase.Name) {
    "PostgreSQL startup" { "postgres_start_timeout" }
    "Signaling image build" { "signaling_image_build_timeout" }
    "One-shot database migration" { "database_migration_timeout" }
    "Service startup" { "service_start_timeout" }
  }
  if ($phaseResult.TimedOut) {
    Stop-StartupFailure "$($phase.Name) timed out ($phaseTimeoutCode); later startup steps were not run."
  }
  if (![string]::IsNullOrWhiteSpace([string]$phaseResult.Output)) { Write-Output ([string]$phaseResult.Output) }
  $exitCode = $phaseResult.ExitCode
  if ($exitCode -ne 0) { Stop-StartupFailure "$($phase.Name) failed (exit $exitCode); later startup steps were not run." }

  if ($phase.Name -ceq "PostgreSQL startup") {
    Write-Host "Checking PostgreSQL migration and runtime roles..."
    $roleCheckArguments = $composeBase + @("exec", "-T", "postgres", "sh", "-c", $rolePreflight)
    try {
      $roleCheckResult = Invoke-StartupDockerCommand $roleCheckArguments
    } catch {
      Stop-StartupFailure "PostgreSQL role preflight could not complete; this preflight made no database changes. Check database readiness and bootstrap credentials, then retry."
    }
    if ($roleCheckResult.TimedOut) {
      Stop-StartupFailure "PostgreSQL role preflight timed out (postgres_role_preflight_timeout); this preflight made no database changes. Later startup steps were not run."
    }
    $roleCheckText = [string]$roleCheckResult.Output
    if ($roleCheckText.EndsWith("`r`n", [System.StringComparison]::Ordinal)) {
      $roleCheckText = $roleCheckText.Substring(0, $roleCheckText.Length - 2)
    } elseif ($roleCheckText.EndsWith("`n", [System.StringComparison]::Ordinal)) {
      $roleCheckText = $roleCheckText.Substring(0, $roleCheckText.Length - 1)
    }
    $roleCheckOutput = @($roleCheckText -split "`r?`n")
    $roleCheckExitCode = $roleCheckResult.ExitCode
    if ($roleCheckExitCode -ne 0) {
      Stop-StartupFailure "PostgreSQL role preflight could not complete; this preflight made no database changes. Check database readiness and bootstrap credentials, then retry."
    }
    if ($roleCheckOutput.Count -ne 1) {
      Stop-StartupFailure "PostgreSQL role preflight returned an unexpected result; this preflight made no database changes."
    }
    $roleCheckResult = [string]$roleCheckOutput[0]
    if ($roleCheckResult -ceq "remoteassist_roles_missing") {
      $upgradeScriptPath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "upgrade-postgres-roles.ps1"))
      $upgradeCommand = "& '{0}' -EnvFile '{1}' -ComposeFile '{2}'" -f @(
        $upgradeScriptPath.Replace("'", "''"),
        $EnvFile.Replace("'", "''"),
        $ComposeFile.Replace("'", "''")
      )
      if ($projectNameSpecified) {
        $escapedProjectName = $ProjectName.Replace("'", "''")
        $upgradeCommand += " -ProjectName '$escapedProjectName'"
      }
      Stop-StartupFailure "The existing PostgreSQL volume is missing a configured migration or runtime role. Back up the database, then follow the existing-volume upgrade procedure in docs/public-server-deployment.md. To use this deployment's configuration, run: $upgradeCommand. This preflight made no database changes."
    }
    if ($roleCheckResult -ceq "remoteassist_migration_credentials_invalid") {
      Stop-StartupFailure "The configured migration database role could not connect. Check MIGRATION_DB_USER and MIGRATION_DB_PASSWORD; no role or database data was changed by this preflight."
    }
    if ($roleCheckResult -ceq "remoteassist_runtime_credentials_invalid") {
      Stop-StartupFailure "The configured runtime database role could not connect. Check SIGNALING_DB_USER and SIGNALING_DB_PASSWORD; no role or database data was changed by this preflight."
    }
    if ($roleCheckResult -ceq "remoteassist_preflight_unavailable") {
      Stop-StartupFailure "PostgreSQL role preflight could not complete; this preflight made no database changes. Check database readiness and bootstrap credentials, then retry."
    }
    if ($roleCheckResult -cne "remoteassist_roles_ready") {
      Stop-StartupFailure "PostgreSQL role preflight could not confirm role readiness; this preflight made no database changes."
    }
  }
}

if ($healthCheckUrlSpecified) {
  Write-Host "Checking the external HTTPS /healthz endpoint..."
  if (!(Test-HealthEndpoint $healthCheckUri)) {
    Stop-StartupFailure "External HTTPS /healthz verification failed. Check DNS, certificate trust, and service health before retrying."
  }
  Write-Host "External HTTPS /healthz verification passed."
}

Write-Host "RemoteAssist self-hosted services are healthy."
