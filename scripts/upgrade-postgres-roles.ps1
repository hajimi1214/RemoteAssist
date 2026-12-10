param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$BackupArchive = ""
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($BackupArchive)) {
  throw "A verified PostgreSQL backup archive is required. Supply -BackupArchive before running the role upgrade. No Docker commands were run."
}
try {
  if (![System.IO.Path]::IsPathRooted($BackupArchive)) { $BackupArchive = Join-Path $root $BackupArchive }
  $BackupArchive = [System.IO.Path]::GetFullPath($BackupArchive)
} catch {
  throw "The PostgreSQL backup archive path is invalid. No Docker commands were run."
}
try {
  $null = & (Join-Path $PSScriptRoot "verify-postgres-backup.ps1") -Archive $BackupArchive -ThrowOnFailure
} catch {
  throw "PostgreSQL backup verification failed. Provide a readable custom-format archive with a matching .sha256 sidecar. No Docker commands were run."
}

$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ($ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, or underscores, starting with a lowercase letter or digit."
}
if ([string]::IsNullOrWhiteSpace($EnvFile)) {
  $EnvFile = Join-Path $root "deploy\.env"
} elseif (!(Split-Path -IsAbsolute $EnvFile)) {
  $EnvFile = Join-Path $root $EnvFile
}
$EnvFile = [System.IO.Path]::GetFullPath($EnvFile)
if ([string]::IsNullOrWhiteSpace($ComposeFile)) {
  $ComposeFile = Join-Path $root "deploy\docker-compose.yml"
} elseif (!(Split-Path -IsAbsolute $ComposeFile)) {
  $ComposeFile = Join-Path $root $ComposeFile
}
$ComposeFile = [System.IO.Path]::GetFullPath($ComposeFile)
$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1

if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw "Deployment env file not found: $EnvFile" }
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) { throw "Docker Compose file not found: $ComposeFile" }
if (!$docker) { throw "Docker CLI was not found." }

$verifyArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
if ($projectNameSpecified) { $verifyArguments.ProjectName = $ProjectName }
& (Join-Path $PSScriptRoot "verify-deploy-config.ps1") @verifyArguments
if ($LASTEXITCODE -ne 0) { throw "Deployment configuration validation failed (exit $LASTEXITCODE)." }

. (Join-Path $PSScriptRoot "postgres-maintenance.ps1")
$databaseTarget = Get-ComposePostgresTarget $EnvFile
if ($databaseTarget.DatabaseName -cne $databaseTarget.PostgresDatabase) {
  throw "Role upgrade must target POSTGRES_DB, not a separate recovery database."
}

$composeArguments = @("compose", "--env-file", $EnvFile, "-f", $ComposeFile)
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$signalingContainer = & $docker.Source @composeArguments ps --quiet signaling
if ($LASTEXITCODE -ne 0) { throw "Could not inspect the Compose signaling service (exit $LASTEXITCODE)." }
if ($signalingContainer) {
  Write-Warning "Stopping signaling interrupts active RemoteAssist sessions. Clients must create or join a new session after signaling is available again."
  & $docker.Source @composeArguments stop signaling
  if ($LASTEXITCODE -ne 0) { throw "Could not stop signaling before the PostgreSQL role upgrade (exit $LASTEXITCODE)." }
}

# Recreate only PostgreSQL so docker exec receives the newly configured role credentials.
# The named data volume remains attached and Compose does not run init scripts on it.
& $docker.Source @composeArguments up -d --force-recreate --wait postgres
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL did not become healthy (exit $LASTEXITCODE)." }

& $docker.Source @composeArguments exec -T postgres sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL role and ownership migration failed (exit $LASTEXITCODE). The data volume was preserved." }

& $docker.Source @composeArguments build signaling-migrate
if ($LASTEXITCODE -ne 0) { throw "Could not build the isolated one-shot migration image (exit $LASTEXITCODE)." }
& $docker.Source @composeArguments run --rm --no-deps signaling-migrate
if ($LASTEXITCODE -ne 0) { throw "Schema migration or runtime privilege verification failed (exit $LASTEXITCODE). The data volume was preserved and signaling remains stopped." }

Write-Host "PostgreSQL roles, schema ownership, migrations, and signaling grants are ready. Start signaling after reviewing the result."
