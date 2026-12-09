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

$composeBase = @(
  "compose", "--project-directory", (Join-Path $root "deploy"),
  "--env-file", $EnvFile, "-f", $ComposeFile
)
$rolePreflight = @'
set -eu
export PGCONNECT_TIMEOUT=5
export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000'

probe_role() {
  PGPASSWORD="$2" psql --host=127.0.0.1 --username="$1" --dbname="$POSTGRES_DB" \
    --no-psqlrc --no-password --quiet --set ON_ERROR_STOP=on --command='SELECT 1' \
    >/dev/null 2>&1
}

probe_bootstrap() {
  PGPASSWORD="$POSTGRES_PASSWORD" psql --host=127.0.0.1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" \
    --no-psqlrc --no-password --quiet --set ON_ERROR_STOP=on --command='SELECT 1' \
    >/dev/null 2>&1
}

result=$(PGPASSWORD="$POSTGRES_PASSWORD" psql --host=127.0.0.1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" \
  --no-psqlrc --no-password --tuples-only --no-align --quiet --set ON_ERROR_STOP=on \
  --set migration_user="$MIGRATION_DB_USER" --set signaling_user="$SIGNALING_DB_USER" <<'SQL'
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migration_user') AND
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'signaling_user')
THEN 'remoteassist_roles_ready'
ELSE 'remoteassist_roles_missing'
END;
SQL
)
case "$result" in
  remoteassist_roles_missing)
    printf '%s\n' "$result"
    exit 0
    ;;
  remoteassist_roles_ready) ;;
  *)
    printf '%s\n' 'remoteassist_preflight_unavailable'
    exit 0
    ;;
esac

if ! probe_role "$MIGRATION_DB_USER" "$MIGRATION_DB_PASSWORD"; then
  if probe_bootstrap; then
    printf '%s\n' 'remoteassist_migration_credentials_invalid'
  else
    printf '%s\n' 'remoteassist_preflight_unavailable'
  fi
  exit 0
fi

if ! probe_role "$SIGNALING_DB_USER" "$SIGNALING_DB_PASSWORD"; then
  if probe_bootstrap; then
    printf '%s\n' 'remoteassist_runtime_credentials_invalid'
  else
    printf '%s\n' 'remoteassist_preflight_unavailable'
  fi
  exit 0
fi

printf '%s\n' 'remoteassist_roles_ready'
'@
$phases = @(
  @{ Name = "PostgreSQL startup"; Arguments = @("up", "-d", "--wait", "postgres") },
  @{ Name = "Signaling image build"; Arguments = @("build", "signaling") },
  @{ Name = "One-shot database migration"; Arguments = @("run", "--rm", "--no-deps", "signaling-migrate") },
  @{ Name = "Service startup"; Arguments = @("up", "-d", "--wait", "--no-build") }
)

$script:postgresStartupSucceeded = $false
function Stop-StartupFailure([string]$Message) {
  if ($script:postgresStartupSucceeded) {
    $Message += " PostgreSQL may still be running; inspect Docker Compose service status, fix the reported issue, then rerun startup."
  }
  throw $Message
}

foreach ($phase in $phases) {
  Write-Host "Starting $($phase.Name)..."
  $arguments = $composeBase + $phase.Arguments
  try {
    docker @arguments
  } catch {
    Stop-StartupFailure "$($phase.Name) could not be invoked; later startup steps were not run."
  }
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { Stop-StartupFailure "$($phase.Name) failed (exit $exitCode); later startup steps were not run." }

  if ($phase.Name -ceq "PostgreSQL startup") {
    $script:postgresStartupSucceeded = $true
    Write-Host "Checking PostgreSQL migration and runtime roles..."
    $roleCheckArguments = $composeBase + @("exec", "-T", "postgres", "sh", "-c", $rolePreflight)
    try {
      $roleCheckOutput = @(docker @roleCheckArguments 2>$null)
    } catch {
      Stop-StartupFailure "PostgreSQL role preflight could not complete; this preflight made no database changes. Check database readiness and bootstrap credentials, then retry."
    }
    $roleCheckExitCode = $LASTEXITCODE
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

Write-Host "RemoteAssist self-hosted services are healthy."
