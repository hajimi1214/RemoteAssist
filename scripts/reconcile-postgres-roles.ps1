<#
.SYNOPSIS
Reconcile PostgreSQL roles and grants after a committed restore's role-sync failure.
.DESCRIPTION
Run only after restore-postgres.ps1 reports that its data transaction committed but role ownership or grants were not reconciled. This command does not read or replay archives, run migrations, create or delete databases, or start or stop services.
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$DatabaseName,
  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$ConfirmDatabaseName,
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$roleSyncAttempted = $false

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

function Assert-NoRunningMigrator([string]$DockerPath, [string[]]$ComposeArguments) {
  $maintenanceArguments = @($ComposeArguments) + @("--profile", "maintenance")
  $PSNativeCommandUseErrorActionPreference = $false
  $containerIds = & $DockerPath @maintenanceArguments ps --all --quiet signaling-migrate 2>$null
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "Compose migration service state could not be verified." }

  $seenIds = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  foreach ($line in @($containerIds)) {
    $containerId = ([string]$line).Trim()
    if ([string]::IsNullOrWhiteSpace($containerId)) { continue }
    if ($containerId -cnotmatch '\A[0-9a-fA-F]{64}\z' -or !$seenIds.Add($containerId)) {
      throw "Compose migration service containers could not be identified safely."
    }

    $statusOutput = & $DockerPath inspect --type container --format '{{.State.Status}}' $containerId 2>$null
    $inspectExitCode = $LASTEXITCODE
    if ($inspectExitCode -ne 0) { throw "Compose migration service state could not be verified." }
    $status = (@($statusOutput) -join "`n").Trim()
    if ($status -ceq "running") { throw "A Compose signaling migrator is running." }
    if ($status -cnotin @("exited", "dead")) {
      throw "Compose migration service is in a state that cannot be verified safely."
    }
  }
}

$preflightShell = @'
set -eu
export PGPASSWORD="$POSTGRES_PASSWORD"
export PGCONNECT_TIMEOUT=5
export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000'
export PGDATABASE="$REMOTEASSIST_RECONCILE_TARGET_DATABASE"
psql --no-psqlrc --no-password --quiet --tuples-only --no-align \
  --username="$POSTGRES_USER" --set ON_ERROR_STOP=on <<'SQL'
\getenv target_database REMOTEASSIST_RECONCILE_TARGET_DATABASE
SELECT CASE WHEN
  current_database() = :'target_database' AND
  current_database() NOT IN ('postgres', 'template0', 'template1') AND
  EXISTS (
    SELECT 1 FROM pg_database
    WHERE datname = current_database() AND NOT datistemplate AND datallowconn
  ) AND
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper) AND
  (
    SELECT count(*) = 6
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND c.relname IN ('users', 'devices', 'refresh_tokens', 'remote_sessions', 'audit_logs', 'schema_migrations')
  ) AND
  EXISTS (SELECT 1 FROM public.schema_migrations) AND
  NOT EXISTS (
    SELECT 1 FROM pg_namespace
    WHERE nspname NOT IN ('public', 'information_schema')
      AND nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$'
  ) AND
  NOT EXISTS (SELECT 1 FROM pg_largeobject_metadata) AND
  NOT EXISTS (SELECT 1 FROM pg_collation WHERE collnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_conversion WHERE connamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_operator WHERE oprnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_opclass WHERE opcnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_opfamily WHERE opfnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_ts_dict WHERE dictnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_ts_parser WHERE prsnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_ts_template WHERE tmplnamespace = 'public'::regnamespace) AND
  NOT EXISTS (SELECT 1 FROM pg_statistic_ext WHERE stxnamespace = 'public'::regnamespace) AND
  NOT EXISTS (
    SELECT 1
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f', 'c', 'i', 'I')
      AND c.relname NOT IN (
        'users', 'devices', 'refresh_tokens', 'remote_sessions', 'audit_logs', 'schema_migrations',
        'users_pkey', 'users_username_key', 'users_email_key',
        'devices_pkey', 'devices_user_id_device_fingerprint_key',
        'refresh_tokens_pkey', 'refresh_tokens_token_hash_key',
        'remote_sessions_pkey', 'audit_logs_pkey', 'schema_migrations_pkey',
        'idx_devices_user_id', 'idx_devices_last_seen_at', 'idx_refresh_tokens_user_id',
        'idx_refresh_tokens_active_device',
        'idx_remote_sessions_host_device_id', 'idx_audit_logs_user_id',
        'idx_users_username_lower_unique', 'idx_users_email_lower_unique'
      )
  ) AND
  NOT EXISTS (
    SELECT 1 FROM pg_proc AS p
    JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
  ) AND
  NOT EXISTS (
    SELECT 1 FROM pg_type AS t
    JOIN pg_namespace AS n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typrelid = 0 AND t.typcategory <> 'A'
  )
THEN 'REMOTEASSIST_RECONCILE_TARGET_OK'
ELSE 'REMOTEASSIST_RECONCILE_TARGET_REJECTED'
END;
SQL
'@

try {
  . (Join-Path $PSScriptRoot "postgres-maintenance.ps1")

  if (![string]::Equals($DatabaseName, $ConfirmDatabaseName, [System.StringComparison]::Ordinal)) {
    throw "Database confirmation did not match exactly."
  }
  if ([string]::IsNullOrWhiteSpace($DatabaseName) -or
      [System.Text.Encoding]::UTF8.GetByteCount($DatabaseName) -gt 63 -or
      $DatabaseName -match '[\x00-\x1F\x7F]' -or
      $DatabaseName.Contains('=') -or
      $DatabaseName -match '^(postgres|postgresql)://' -or
      $DatabaseName -cin @("postgres", "template0", "template1")) {
    throw "Database name is not an eligible PostgreSQL application target."
  }

  $projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
  if ($projectNameSpecified -and $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z') {
    throw "Compose project name is invalid."
  }

  $envFile = Resolve-RepoPath $EnvFile "deploy\.env"
  $composeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
  if (!(Test-Path -LiteralPath $envFile -PathType Leaf) -or !(Test-Path -LiteralPath $composeFile -PathType Leaf)) {
    throw "Deployment configuration files are unavailable."
  }

  $docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
  if (!$docker) { throw "Docker CLI is unavailable." }

  $databaseTarget = Get-ComposePostgresTarget $envFile
  $composeArguments = @("compose", "--env-file", $envFile, "-f", $composeFile)
  if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
  $compose = Read-ComposeConfiguration $docker.Source $composeArguments
  Assert-ComposeDatabaseSettings $compose (Read-DeploymentSettings $envFile)

  if ([string]::Equals($databaseTarget.BootstrapUserName, $databaseTarget.MigrationUserName, [System.StringComparison]::Ordinal) -or
      [string]::Equals($databaseTarget.BootstrapUserName, $databaseTarget.UserName, [System.StringComparison]::Ordinal) -or
      [string]::Equals($databaseTarget.MigrationUserName, $databaseTarget.UserName, [System.StringComparison]::Ordinal)) {
    throw "PostgreSQL bootstrap, migration, and signaling roles must be distinct."
  }

  $runtimeTargets = Assert-ComposeRuntimeDatabaseSettings $docker.Source $composeArguments $compose
  $postgresContainerId = $runtimeTargets.PostgresContainerId
  if ($runtimeTargets.HasRunningSignaling) { throw "Compose signaling is running." }
  Assert-NoRunningMigrator $docker.Source $composeArguments

  $targetCheckOutput = & $docker.Source exec -e "REMOTEASSIST_RECONCILE_TARGET_DATABASE=$DatabaseName" $postgresContainerId sh -c $preflightShell 2>$null
  $targetCheckExitCode = $LASTEXITCODE
  $targetCheckResult = (@($targetCheckOutput) -join "`n").Trim()
  if ($targetCheckExitCode -ne 0 -or $targetCheckResult -cne "REMOTEASSIST_RECONCILE_TARGET_OK") {
    throw "The selected database is not verified dedicated RemoteAssist recovery state."
  }

  $runtimeTargetsBeforeSync = Assert-ComposeRuntimeDatabaseSettings $docker.Source $composeArguments $compose
  if ($runtimeTargetsBeforeSync.HasRunningSignaling -or
      $runtimeTargetsBeforeSync.PostgresContainerId -cne $postgresContainerId) {
    throw "PostgreSQL runtime state changed after target preflight."
  }
  Assert-NoRunningMigrator $docker.Source $composeArguments

  $roleSyncAttempted = $true
  & $docker.Source exec -e "REMOTEASSIST_TARGET_DATABASE=$DatabaseName" $postgresContainerId sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh *> $null
  $roleSyncExitCode = $LASTEXITCODE
  if ($roleSyncExitCode -ne 0) { throw "PostgreSQL role synchronization failed." }

  [Console]::Out.WriteLine("PostgreSQL roles, ownership, and grants were reconciled for the confirmed target. No archive was read or replayed; no migrator or database/service lifecycle action was run.")
  exit 0
} catch {
  if ($roleSyncAttempted) {
    [Console]::Error.WriteLine("Roles-only PostgreSQL reconciliation did not complete. Review the target and PostgreSQL state before retrying; no archive was read or replayed, and no migrator or database/service lifecycle action was run.")
  } else {
    [Console]::Error.WriteLine("Roles-only PostgreSQL reconciliation was not started. Verify the confirmed target, stopped services, and dedicated RemoteAssist recovery data; no archive was read or replayed, and no migrator or database/service lifecycle action was run.")
  }
  exit 1
}
