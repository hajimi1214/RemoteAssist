param(
  [Alias("Input")]
  [string]$InputFile = "remoteassist-backup.dump",
  [switch]$Latest,
  [switch]$RequireChecksum,
  [string]$BackupDirectory = "",
  [switch]$ValidateOnly,
  [string]$DatabaseName = "",
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$ExpectedSha256
)

$expectedSha256Specified = $PSBoundParameters.ContainsKey("ExpectedSha256")
if ($expectedSha256Specified -and $ExpectedSha256 -cnotmatch '\A[0-9a-fA-F]{64}\z') {
  throw "Expected SHA-256 fingerprint must contain exactly 64 hexadecimal characters."
}

$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ($ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, or underscores, starting with a lowercase letter or digit."
}

$sharedHelpers = Join-Path $PSScriptRoot "postgres-maintenance.ps1"
. $sharedHelpers
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot

if ($Latest -and $PSBoundParameters.ContainsKey("InputFile")) {
  throw "Specify either -Latest or -Input, not both."
}
$backupDirectorySpecified = $PSBoundParameters.ContainsKey("BackupDirectory")
if ($backupDirectorySpecified -and !$Latest) {
  throw "Specify -BackupDirectory only with -Latest."
}
if ($backupDirectorySpecified -and [string]::IsNullOrWhiteSpace($BackupDirectory)) {
  throw "BackupDirectory must name a directory when used with -Latest."
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

function Assert-BackupInput([string]$Path, [switch]$RequireChecksum, [string]$ExpectedSha256) {
  $expectedSha256Specified = $PSBoundParameters.ContainsKey("ExpectedSha256")
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Backup input must be a file: $Path" }
  if ((Get-Item -LiteralPath $Path).Length -eq 0) { throw "Backup input is empty: $Path" }
  if (-not (Test-PostgreSqlCustomArchive $Path)) {
    throw "Backup input is not a PostgreSQL custom archive produced by backup-postgres.ps1. Plain-SQL restore input is not accepted."
  }

  $checksumPath = "$Path.sha256"
  $checksumAttributes = $null
  try {
    $checksumAttributes = [System.IO.File]::GetAttributes($checksumPath)
  } catch [System.IO.FileNotFoundException] {
  } catch [System.IO.DirectoryNotFoundException] {
  } catch {
    throw "Backup SHA-256 sidecar could not be inspected."
  }
  if ($null -eq $checksumAttributes) {
    if ($RequireChecksum) { throw "Backup input requires a SHA-256 sidecar: $checksumPath" }
    if ($expectedSha256Specified) {
      try {
        $actualChecksum = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
      } catch {
        throw "Backup input could not be hashed for SHA-256 validation."
      }
      if (![string]::Equals($actualChecksum, $ExpectedSha256, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Backup archive does not match the supplied SHA-256 fingerprint."
      }
    }
    return
  }
  if (($checksumAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
      ($checksumAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Backup SHA-256 sidecar must be a regular file."
  }

  $checksumStream = $null
  try {
    $checksumStream = [System.IO.File]::OpenRead($checksumPath)
  } catch {
    throw "Backup SHA-256 sidecar could not be read."
  }
  try {
    if ($checksumStream.Length -notin @(65, 66)) { throw "Backup SHA-256 sidecar has an invalid format." }
    $checksumBytes = [byte[]]::new([int]$checksumStream.Length)
    $bytesRead = 0
    while ($bytesRead -lt $checksumBytes.Length) {
      $read = $checksumStream.Read($checksumBytes, $bytesRead, $checksumBytes.Length - $bytesRead)
      if ($read -eq 0) { break }
      $bytesRead += $read
    }
    if ($bytesRead -ne $checksumBytes.Length -or $checksumStream.ReadByte() -ne -1) {
      throw "Backup SHA-256 sidecar has an invalid format."
    }
  } finally {
    $checksumStream.Dispose()
  }

  $expectedChecksum = [System.Text.Encoding]::ASCII.GetString($checksumBytes)
  if ($expectedChecksum -cnotmatch '\A[0-9a-fA-F]{64}\r?\n\z') {
    throw "Backup SHA-256 sidecar has an invalid format."
  }
  $expectedChecksum = $expectedChecksum.Substring(0, 64)
  try {
    $actualChecksum = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
  } catch {
    throw "Backup input could not be hashed for SHA-256 validation."
  }
  if ($actualChecksum -ine $expectedChecksum) {
    throw "Backup archive SHA-256 does not match its sidecar."
  }
  if ($expectedSha256Specified -and
      ![string]::Equals($actualChecksum, $ExpectedSha256, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Backup archive does not match the supplied SHA-256 fingerprint."
  }
}

function Get-RestoreInputLock([string]$Path) {
  $directory = [System.IO.Path]::GetDirectoryName($Path)
  $name = [System.IO.Path]::GetFileName($Path)
  $lockPath = Join-Path $directory ".$name.lock"
  $lockAttributes = $null
  try {
    $lockAttributes = [System.IO.File]::GetAttributes($lockPath)
  } catch [System.IO.FileNotFoundException] {
  } catch [System.IO.DirectoryNotFoundException] {
  }
  if ($null -ne $lockAttributes -and
      (($lockAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
       ($lockAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw "Backup lock marker must be a regular file."
  }

  try {
    return [System.IO.File]::Open(
      $lockPath,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
  } catch {
    throw "Backup archive is locked or its lock marker could not be opened."
  }
}

if ($Latest) {
  if ($backupDirectorySpecified) {
    $backupDirectory = Resolve-RepoPath $BackupDirectory ".local"
  } else {
    $backupDirectory = Resolve-RepoPath "" ".local"
  }
  if (!(Test-Path -LiteralPath $backupDirectory -PathType Container)) {
    throw "Latest backup directory does not exist or is not a directory: $backupDirectory"
  }
  $latestPattern = '\Aremoteassist-backup-(\d{8}T\d{9}Z)-[0-9a-f]{32}\.dump\z'
  try {
    $latestBackup = Get-ChildItem -LiteralPath $backupDirectory -File -ErrorAction Stop |
      Where-Object { $_.Name -cmatch $latestPattern } |
      Sort-Object -Property Name -Descending |
      Select-Object -First 1
  } catch {
    throw "Could not list timestamped PostgreSQL backups in the selected directory."
  }
  if ($null -eq $latestBackup) {
    throw "No timestamped PostgreSQL backup was found in the selected directory: $backupDirectory"
  }
  $InputFile = $latestBackup.FullName
  $inputPath = (Resolve-Path -LiteralPath $InputFile -ErrorAction Stop).Path
}

$envFile = Resolve-RepoPath $EnvFile "deploy\.env"
$composeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }

if (!(Test-Path -LiteralPath $envFile -PathType Leaf)) { throw "Deployment env file not found: $envFile" }
if (!(Test-Path -LiteralPath $composeFile -PathType Leaf)) { throw "Docker Compose file not found: $composeFile" }
if (!$docker) { throw "Docker CLI (docker.exe or docker) was not found." }

$databaseTarget = Get-ComposePostgresTarget $envFile
if ([string]::IsNullOrWhiteSpace($DatabaseName)) { $DatabaseName = $databaseTarget.DatabaseName }
if ([string]::IsNullOrWhiteSpace($DatabaseName) -or [System.Text.Encoding]::UTF8.GetByteCount($DatabaseName) -gt 63 -or
    $DatabaseName -match '[\x00-\x1F\x7F]' -or $DatabaseName.Contains('=') -or $DatabaseName -match '^(postgres|postgresql)://') {
	throw "DatabaseName must be a PostgreSQL database name, not a libpq connection string, and at most 63 UTF-8 bytes."
}

$composeArguments = @("compose", "--env-file", $envFile, "-f", $composeFile)
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$compose = Read-ComposeConfiguration $docker.Source $composeArguments
Assert-ComposeDatabaseSettings $compose (Read-DeploymentSettings $envFile)
$runtimeTargets = Assert-ComposeRuntimeDatabaseSettings $docker.Source $composeArguments $compose
$containerId = $runtimeTargets.PostgresContainerId

if (!$inputPath) { $inputPath = (Resolve-Path -LiteralPath $InputFile -ErrorAction Stop).Path }

if (!$ValidateOnly -and $DatabaseName -ceq $databaseTarget.DatabaseName) {
  if ($runtimeTargets.HasRunningSignaling) {
    throw "Refusing to restore the active DATABASE_URL database while the Compose signaling service is running. Stop signaling before restoring this database."
  }
}

$restoreInputLock = Get-RestoreInputLock $inputPath
$containerArchivePath = $null
try {
  try {
    if ($Latest -or $RequireChecksum) {
      if ($expectedSha256Specified) { Assert-BackupInput $inputPath -RequireChecksum -ExpectedSha256 $ExpectedSha256 }
      else { Assert-BackupInput $inputPath -RequireChecksum }
    } elseif ($expectedSha256Specified) {
      Assert-BackupInput $inputPath -ExpectedSha256 $ExpectedSha256
    } else {
      Assert-BackupInput $inputPath
    }

    $containerArchivePath = "/tmp/remoteassist-restore-$PID-$([Guid]::NewGuid().ToString('N')).dump"
    & $docker.Source cp $inputPath "${containerId}:$containerArchivePath"
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "Could not copy the PostgreSQL archive into its container (exit code $exitCode)." }

    $archiveValidationArguments = @(
      "exec", "-e", "RESTORE_FILE=$containerArchivePath", $containerId, "sh", "-c",
      'exec pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null "$RESTORE_FILE"'
    )
    & $docker.Source @archiveValidationArguments
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "PostgreSQL custom archive validation failed before database changes (exit code $exitCode)." }
  } finally {
    if ($null -ne $restoreInputLock) {
      $restoreInputLock.Dispose()
      $restoreInputLock = $null
    }
  }

  if ($ValidateOnly) {
    Write-Host "PostgreSQL custom archive is readable; no database changes were made: $inputPath"
    return
  }

  $emptyDatabaseQuery = "SELECT (SELECT count(*) FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass AND refobjid = 'public'::regnamespace AND deptype = 'n') + (SELECT count(*) FROM pg_largeobject_metadata) + (SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$')"
  $preflightArguments = @(
    "exec", "-e", "RESTORE_DATABASE=$DatabaseName", "-e", "RESTORE_EMPTY_QUERY=$emptyDatabaseQuery", $containerId, "sh", "-c",
    'export PGPASSWORD="$POSTGRES_PASSWORD"; export PGDATABASE="$RESTORE_DATABASE"; exec psql --no-psqlrc --tuples-only --no-align --username="$POSTGRES_USER" --command="$RESTORE_EMPTY_QUERY"'
  )
  $emptyObjects = (& $docker.Source @preflightArguments | Out-String).Trim()
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "Restore target database is missing or could not be checked (exit code $exitCode)." }
  if ($emptyObjects -cne "0") { throw "Restore target must be an empty, dedicated RemoteAssist database; no data was changed." }

  & $docker.Source exec -e "REMOTEASSIST_TARGET_DATABASE=$DatabaseName" -e "REMOTEASSIST_REQUIRE_EMPTY=1" $containerId sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "Could not prepare restricted restore roles and schema (exit code $exitCode)." }

  $restoreArguments = @(
    "exec", "-e", "RESTORE_DATABASE=$DatabaseName", "-e", "RESTORE_USERNAME=$($databaseTarget.MigrationUserName)", "-e", "RESTORE_FILE=$containerArchivePath", $containerId, "sh", "-c",
    'export PGPASSWORD="$MIGRATION_DB_PASSWORD"; exec pg_restore --no-password --exit-on-error --single-transaction --no-owner --no-acl --username="$RESTORE_USERNAME" --dbname="$RESTORE_DATABASE" "$RESTORE_FILE"'
  )
  & $docker.Source @restoreArguments
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "PostgreSQL archive restore failed and its transaction was rolled back (exit code $exitCode)." }

  & $docker.Source exec -e "REMOTEASSIST_TARGET_DATABASE=$DatabaseName" $containerId sh /docker-entrypoint-initdb.d/10-remoteassist-roles.sh
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "PostgreSQL data was restored, but role ownership and grants were not reconciled (exit code $exitCode). Rerun the role provisioning step for this database." }
  Write-Host "PostgreSQL custom archive restored from $inputPath"
} finally {
  if ($null -ne $restoreInputLock) { $restoreInputLock.Dispose() }
  if ($containerId -and $containerArchivePath) {
    & $docker.Source exec -e "RESTORE_FILE=$containerArchivePath" $containerId sh -c 'rm -f "$RESTORE_FILE"' *> $null
  }
}
