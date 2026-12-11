[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [Alias("Output")]
  [string]$BackupPath = "",
  [string]$ProjectName,
  [string]$HealthCheckUrl = "",
  [ValidateRange(1, 300)]
  [int]$HealthTimeoutSeconds = 60,
  [ValidateRange(1, 300)]
  [int]$DockerTimeoutSeconds = 300,
  [switch]$Plan
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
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

if ([string]::IsNullOrWhiteSpace($BackupPath)) {
  $backupName = "remoteassist-pre-upgrade-$([DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ'))-$([Guid]::NewGuid().ToString('N')).dump"
  $BackupPath = Join-Path (Join-Path $root ".local") $backupName
}
$BackupPath = [System.IO.Path]::GetFullPath($BackupPath)

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
$backupScript = Join-Path $PSScriptRoot "backup-postgres.ps1"
$rolePreflightPath = Join-Path $PSScriptRoot "postgres-role-preflight.ps1"
foreach ($scriptPath in @($verifier, $backupScript, $rolePreflightPath)) {
  if (!(Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "Required deployment script not found: $scriptPath" }
}

if ($Plan) {
  Write-Output "SELF-HOSTED UPGRADE PLAN - PLAN ONLY"
  Write-Output "No upgrade actions have been executed. Env file contents were not read."
  Write-Output "Deployment inputs:"
  Write-Output "  Env file: $EnvFile"
  Write-Output "  Compose file: $ComposeFile"
  if ($projectNameSpecified) { Write-Output "  Compose project: $ProjectName" }
  Write-Output "  Backup target: $BackupPath"
  Write-Output "Planned order:"
  Write-Output "  1. Validate the selected deployment configuration."
  Write-Output "  2. Create and verify a PostgreSQL backup at the target above."
  Write-Output "  3. Check PostgreSQL migration and runtime roles (read-only preflight)."
  Write-Output "  4. Build the signaling image."
  Write-Output "  5. Stop signaling; active RemoteAssist sessions will be interrupted and clients must create or join a new session after service returns."
  Write-Output "  6. Apply database migrations."
  Write-Output "  7. Start services and wait for Compose health checks (up to $HealthTimeoutSeconds seconds)."
  if ($healthCheckUrlSpecified) {
    Write-Output "  8. Check the external HTTPS /healthz endpoint configured by HealthCheckUrl."
  }
  Write-Output "Plan only: no backup was created, Docker was not queried, no services or database were changed, and no health request was sent."
  return
}

$healthHelperPath = Join-Path $PSScriptRoot "self-hosted-health.ps1"
if (!(Test-Path -LiteralPath $healthHelperPath -PathType Leaf)) {
  throw "Required bounded Docker health helper not found: $healthHelperPath"
}
. $healthHelperPath

$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
if (!$docker) { $docker = Get-Command docker -ErrorAction SilentlyContinue | Select-Object -First 1 }
if (!$docker) { throw "Docker CLI (docker.exe or docker) was not found." }
$dockerPath = if ($docker.CommandType -eq [System.Management.Automation.CommandTypes]::Application) {
  if (![string]::IsNullOrWhiteSpace([string]$docker.Source)) { [string]$docker.Source } else { [string]$docker.Name }
} else {
  [string]$docker.Name
}
$useBoundedDockerProcess = $docker.CommandType -eq [System.Management.Automation.CommandTypes]::Application -and
  [System.IO.Path]::GetExtension($dockerPath).ToLowerInvariant() -notin @(".cmd", ".bat")

function Invoke-UpgradeDockerCommand([string[]]$Arguments) {
  if ($useBoundedDockerProcess) {
    return Invoke-BoundedDockerStatus $dockerPath $Arguments ($DockerTimeoutSeconds * 1000)
  }

  # Keep function and command-shim mocks on the existing in-process path.
  $output = @(& $dockerPath @Arguments 2>$null | ForEach-Object { [string]$_ }) -join "`n"
  $exitCode = $LASTEXITCODE
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $exitCode; Output = $output }
}

Write-Host "Validating deployment configuration..."
try {
  $verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
  & $verifier @verifierArguments *> $null
} catch {
  throw "Deployment configuration validation failed. No backup or service changes were attempted; fix the selected deployment configuration and retry."
}

try {
  $engineResult = Invoke-UpgradeDockerCommand @("info")
} catch {
  throw "Docker Engine preflight could not be started. No backup or service changes were attempted; start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.TimedOut) {
  throw "Docker Engine preflight timed out (docker_engine_query_timeout). No backup or service changes were attempted; start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.ExitCode -ne 0) {
  throw "Docker Engine is unavailable. No backup or service changes were attempted; start Docker Desktop or check the active Docker context, then retry."
}

Write-Host "Creating and verifying PostgreSQL backup..."
try {
  $backupArguments = @{ Output = $BackupPath; EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $backupArguments.ProjectName = $ProjectName }
  & $backupScript @backupArguments *> $null
} catch {
  throw "PostgreSQL backup failed. Signaling was not stopped; check PostgreSQL health, backup destination permissions, and available disk space, then retry."
}
if (!(Test-Path -LiteralPath $BackupPath -PathType Leaf) -or (Get-Item -LiteralPath $BackupPath).Length -lt 5) {
  throw "PostgreSQL backup did not produce a valid archive at the selected path. Signaling was not stopped; inspect the backup destination and retry."
}
Write-Host "Verified PostgreSQL backup: $BackupPath"
Write-Host "Checking PostgreSQL migration and runtime roles..."
. $rolePreflightPath
$rolePreflight = Get-PostgresRolePreflightScript
$roleComposePrefix = @(
  "compose", "--project-directory", (Join-Path $root "deploy"),
  "--env-file", $EnvFile, "-f", $ComposeFile
)
if ($projectNameSpecified) { $roleComposePrefix += @("--project-name", $ProjectName) }
$roleArguments = $roleComposePrefix + @("exec", "-T", "postgres", "sh", "-c", $rolePreflight)
try {
  $roleCheckResult = Invoke-UpgradeDockerCommand $roleArguments
} catch {
  throw "PostgreSQL role preflight could not complete; no build or service changes were attempted. Check database readiness and bootstrap credentials, then retry."
}
$roleCheckExitCode = $roleCheckResult.ExitCode
if ($roleCheckResult.TimedOut) {
  throw "PostgreSQL role preflight timed out (postgres_role_preflight_timeout); no build or service changes were attempted. Check database readiness and bootstrap credentials, then retry."
}
$roleCheckText = [string]$roleCheckResult.Output
if ($roleCheckText.EndsWith("`r`n", [System.StringComparison]::Ordinal)) {
  $roleCheckText = $roleCheckText.Substring(0, $roleCheckText.Length - 2)
} elseif ($roleCheckText.EndsWith("`n", [System.StringComparison]::Ordinal)) {
  $roleCheckText = $roleCheckText.Substring(0, $roleCheckText.Length - 1)
}
$roleCheckOutput = @($roleCheckText -split "`r?`n")
if ($roleCheckExitCode -ne 0 -or $roleCheckOutput.Count -ne 1) {
  throw "PostgreSQL role preflight could not complete; no build or service changes were attempted. Check database readiness and bootstrap credentials, then retry."
}
$roleCheckResult = [string]$roleCheckOutput[0]
if ($roleCheckResult -ceq "remoteassist_roles_missing") {
  $sameDeploymentHint = "the same -EnvFile and -ComposeFile"
  if ($projectNameSpecified) { $sameDeploymentHint += " and -ProjectName '$ProjectName'" }
  throw "The existing PostgreSQL volume is missing a configured migration or runtime role. No build or service changes were attempted. Follow the existing-volume upgrade procedure in docs/public-server-deployment.md, then rerun this upgrade with $sameDeploymentHint."
}
if ($roleCheckResult -ceq "remoteassist_migration_credentials_invalid") {
  throw "The configured migration database role could not connect. No build or service changes were attempted. Check MIGRATION_DB_USER and MIGRATION_DB_PASSWORD, then retry."
}
if ($roleCheckResult -ceq "remoteassist_runtime_credentials_invalid") {
  throw "The configured runtime database role could not connect. No build or service changes were attempted. Check SIGNALING_DB_USER and SIGNALING_DB_PASSWORD, then retry."
}
if ($roleCheckResult -ceq "remoteassist_preflight_unavailable") {
  throw "PostgreSQL role preflight could not complete; no build or service changes were attempted. Check database readiness and bootstrap credentials, then retry."
}
if ($roleCheckResult -cne "remoteassist_roles_ready") {
  throw "PostgreSQL role preflight returned an unexpected result; no build or service changes were attempted."
}

$composePrefix = @(
  "compose", "--project-directory", (Join-Path $root "deploy"),
  "--env-file", $EnvFile, "-f", $ComposeFile
)
if ($projectNameSpecified) { $composePrefix += @("--project-name", $ProjectName) }

function Invoke-ComposeStage([string]$Name, [string[]]$Arguments, [string]$FailureHint) {
  Write-Host "$Name..."
  $stageArguments = $composePrefix + $Arguments
  try {
    $stageResult = Invoke-UpgradeDockerCommand $stageArguments
  } catch {
    throw "$Name could not be invoked. $FailureHint"
  }
  $timeoutCode = switch -Exact ($Name) {
    "Building the signaling image" { "signaling_image_build_timeout" }
    "Stopping signaling" { "signaling_stop_timeout" }
    "Applying database migrations" { "database_migration_timeout" }
    "Starting services and waiting for health checks" { "service_start_timeout" }
    default { "compose_stage_timeout" }
  }
  if ($stageResult.TimedOut) {
    throw "$Name timed out ($timeoutCode). $FailureHint"
  }
  $exitCode = $stageResult.ExitCode
  if ($exitCode -ne 0) { throw "$Name failed (exit $exitCode). $FailureHint" }
}

Invoke-ComposeStage "Building the signaling image" @("build", "signaling") "The deployment was not stopped. Correct the build issue and rerun the upgrade. The verified database backup is retained at $BackupPath."
Write-Warning "Stopping signaling interrupts active RemoteAssist sessions. Clients must create or join a new session after signaling is available again."
Invoke-ComposeStage "Stopping signaling" @("stop", "signaling") "Do not run migrations yet. Inspect the selected Compose signaling status, keep the verified backup, and resolve the stop failure before retrying."
Invoke-ComposeStage "Applying database migrations" @("run", "--rm", "--no-deps", "signaling-migrate") "Signaling remains stopped. Inspect migration status and service logs, then repair forward or follow the documented restore procedure using the retained backup at $BackupPath. No automatic rollback was attempted."
Invoke-ComposeStage "Starting services and waiting for health checks" @("up", "-d", "--wait", "--wait-timeout", [string]$HealthTimeoutSeconds, "--no-build") "Inspect the selected Compose project status and logs, correct the unhealthy service, then retry. Some services may already be running after a partial upgrade; this script does not automatically stop or roll back services. Keep the verified backup at $BackupPath."

if ($healthCheckUrlSpecified) {
  Write-Host "Checking the external HTTPS /healthz endpoint..."
  if (!(Test-HealthEndpoint $healthCheckUri)) {
    throw "External HTTPS /healthz verification failed. Some services may already be running; this script does not automatically stop or roll back services. The verified database backup is retained at $BackupPath. Check DNS, certificate trust, and service health before retrying."
  }
  Write-Host "External HTTPS /healthz verification passed."
}

Write-Host "RemoteAssist self-hosted upgrade completed; Compose health checks passed. Backup retained at $BackupPath"
