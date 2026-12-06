param(
  [string]$Output = "remoteassist-backup.dump"
)

$sharedHelpers = Join-Path $PSScriptRoot "postgres-maintenance.ps1"
. $sharedHelpers
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$deployRoot = Join-Path $root "deploy"
$envFile = Join-Path $deployRoot ".env"
$composeFile = Join-Path $deployRoot "docker-compose.yml"
$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }

if (!(Test-Path -LiteralPath $envFile -PathType Leaf)) { throw "Deployment env file not found: $envFile" }
if (!$docker) { throw "Docker CLI (docker.exe or docker) was not found." }

$databaseTarget = Get-ComposePostgresTarget $envFile
if ($databaseTarget.DatabaseName -cne $databaseTarget.PostgresDatabase) {
  throw "Backup only targets the configured POSTGRES_DB. DATABASE_URL points elsewhere."
}
$composeArguments = @("compose", "--env-file", $envFile, "-f", $composeFile)
$compose = Read-ComposeConfiguration $docker.Source $composeArguments
Assert-ComposeDatabaseSettings $compose (Read-DeploymentSettings $envFile)

$outputPath = [System.IO.Path]::GetFullPath($Output)
$outputDirectory = Split-Path -Parent $outputPath
if ([string]::IsNullOrWhiteSpace($outputDirectory)) { $outputDirectory = (Get-Location).Path }
New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
if (Test-Path -LiteralPath $outputPath -PathType Container) { throw "Backup output path is a directory: $outputPath" }

# Keep a lock file beside the target. The open FileShare.None handle locks the
# path across processes and Windows sessions. The zero-byte marker stays in place
# so removing it cannot create a race with another process opening the same lock.
$lockPath = Join-Path $outputDirectory ".$((Split-Path -Leaf $outputPath)).lock"
try {
  $outputLock = [System.IO.File]::Open(
    $lockPath,
    [System.IO.FileMode]::OpenOrCreate,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None
  )
} catch [System.IO.IOException] {
  if (($_.Exception.HResult -band 0xffff) -eq 32) {
    throw "Another PostgreSQL backup is already running for output path: $outputPath"
  }
  throw
}

try {
  $temporaryPath = Join-Path $outputDirectory ".$((Split-Path -Leaf $outputPath)).$PID.partial"
  if (Test-Path -LiteralPath $temporaryPath) { throw "Temporary backup path already exists: $temporaryPath" }

  $containerDumpPath = "/tmp/remoteassist-backup-$PID-$([Guid]::NewGuid().ToString('N')).dump"
  $containerId = (& $docker.Source @composeArguments ps --quiet postgres | Out-String).Trim()
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0 -or [string]::IsNullOrWhiteSpace($containerId)) {
    throw "Could not locate the Compose PostgreSQL container for the backup archive."
  }
  $arguments = @(
    "compose", "--env-file", $envFile, "-f", $composeFile,
    "exec", "-T", "-e", "BACKUP_DATABASE=$($databaseTarget.DatabaseName)", "-e", "BACKUP_FILE=$containerDumpPath", "postgres", "sh", "-c",
    'export PGPASSWORD="$POSTGRES_PASSWORD"; export PGDATABASE="$BACKUP_DATABASE"; exec pg_dump --no-password --format=custom --no-owner --no-acl --username="$POSTGRES_USER" --file="$BACKUP_FILE"'
  )

  try {
    & $docker.Source @arguments
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "PostgreSQL backup failed with exit code $exitCode." }
    & $docker.Source cp "${containerId}:$containerDumpPath" $temporaryPath
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "Could not copy the PostgreSQL archive from its container (exit code $exitCode)." }
    if (!(Test-Path -LiteralPath $temporaryPath -PathType Leaf)) {
      throw "PostgreSQL custom archive copy did not create a local file: $temporaryPath"
    }
    $temporaryFile = Get-Item -LiteralPath $temporaryPath -Force
    if ($temporaryFile.Length -lt 5) {
      throw "PostgreSQL backup produced an empty or truncated custom archive."
    }
    if (-not (Test-PostgreSqlCustomArchive $temporaryPath)) {
      throw "PostgreSQL backup output did not contain the expected custom-archive signature."
    }
    $listArguments = @(
      "compose", "--env-file", $envFile, "-f", $composeFile,
      "exec", "-T", "-e", "BACKUP_FILE=$containerDumpPath", "postgres", "sh", "-c",
      'exec pg_restore --list "$BACKUP_FILE" >/dev/null'
    )
    & $docker.Source @listArguments
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "PostgreSQL custom archive validation failed (exit code $exitCode)." }

    [System.IO.File]::Move($temporaryPath, $outputPath, $true)
    Write-Host "PostgreSQL backup written to $outputPath"
  } finally {
    if ($containerId -and $containerDumpPath) {
      & $docker.Source exec -e "BACKUP_FILE=$containerDumpPath" $containerId sh -c 'rm -f "$BACKUP_FILE"' *> $null
    }
    Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
  }
} finally {
  $outputLock.Dispose()
}
