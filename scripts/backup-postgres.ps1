param(
  [string]$Output = "",
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName
)

$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ($ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, or underscores, starting with a lowercase letter or digit."
}

$sharedHelpers = Join-Path $PSScriptRoot "postgres-maintenance.ps1"
. $sharedHelpers
$ErrorActionPreference = "Stop"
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

$envFile = Resolve-RepoPath $EnvFile "deploy\.env"
$composeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }

if (!(Test-Path -LiteralPath $envFile -PathType Leaf)) { throw "Deployment env file not found: $envFile" }
if (!(Test-Path -LiteralPath $composeFile -PathType Leaf)) { throw "Docker Compose file not found: $composeFile" }
if (!$docker) { throw "Docker CLI (docker.exe or docker) was not found." }

$databaseTarget = Get-ComposePostgresTarget $envFile
if ($databaseTarget.DatabaseName -cne $databaseTarget.PostgresDatabase) {
  throw "Backup only targets the configured POSTGRES_DB. DATABASE_URL points elsewhere."
}
$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"), "--env-file", $envFile, "-f", $composeFile)
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$compose = Read-ComposeConfiguration $docker.Source $composeArguments
Assert-ComposeDatabaseSettings $compose (Read-DeploymentSettings $envFile)
$runtimeTargets = Assert-ComposeRuntimeDatabaseSettings $docker.Source $composeArguments $compose
$containerId = $runtimeTargets.PostgresContainerId

if ([string]::IsNullOrWhiteSpace($Output)) {
  $backupName = "remoteassist-backup-{0}-{1}.dump" -f `
    ([DateTime]::UtcNow.ToString("yyyyMMddTHHmmssfffZ")),
    ([Guid]::NewGuid().ToString("N"))
  $Output = Join-Path (Join-Path $root ".local") $backupName
}
$outputPath = [System.IO.Path]::GetFullPath($Output)
$checksumPath = "$outputPath.sha256"
$outputDirectory = Split-Path -Parent $outputPath
if ([string]::IsNullOrWhiteSpace($outputDirectory)) { $outputDirectory = (Get-Location).Path }
New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
if (Test-Path -LiteralPath $outputPath -PathType Container) { throw "Backup output path is a directory: $outputPath" }
if (Test-Path -LiteralPath $checksumPath -PathType Container) { throw "Backup checksum path is a directory: $checksumPath" }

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
  $temporaryChecksumPath = "$temporaryPath.sha256"
  $previousOutputPath = "$temporaryPath.previous"
  $previousChecksumPath = "$previousOutputPath.sha256"
  $ownsTemporaryPaths = $false
  $preserveRecoveryFiles = $false
  if ((Test-Path -LiteralPath $temporaryPath) -or
      (Test-Path -LiteralPath $temporaryChecksumPath) -or
      (Test-Path -LiteralPath $previousOutputPath) -or
      (Test-Path -LiteralPath $previousChecksumPath)) {
    throw "Temporary backup path already exists for output: $outputPath"
  }
  $ownsTemporaryPaths = $true

  $containerDumpPath = "/tmp/remoteassist-backup-$PID-$([Guid]::NewGuid().ToString('N')).dump"
  $arguments = @(
    "exec", "-e", "BACKUP_DATABASE=$($databaseTarget.DatabaseName)", "-e", "BACKUP_FILE=$containerDumpPath", $containerId, "sh", "-c",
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
      "exec", "-e", "BACKUP_FILE=$containerDumpPath", $containerId, "sh", "-c",
      'exec pg_restore --list "$BACKUP_FILE" >/dev/null'
    )
    & $docker.Source @listArguments
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "PostgreSQL custom archive validation failed (exit code $exitCode)." }

    $checksum = (Get-FileHash -LiteralPath $temporaryPath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText($temporaryChecksumPath, "$checksum`n", [System.Text.UTF8Encoding]::new($false))

    $hadPreviousOutput = Test-Path -LiteralPath $outputPath -PathType Leaf
    $archivePublished = $false
    $hadPreviousChecksum = Test-Path -LiteralPath $checksumPath -PathType Leaf
    $checksumPublished = $false
    try {
      if ($hadPreviousChecksum) {
        [System.IO.File]::Copy($checksumPath, $previousChecksumPath)
      }
      if ($hadPreviousOutput) {
        [System.IO.File]::Replace($temporaryPath, $outputPath, $previousOutputPath)
      } else {
        [System.IO.File]::Move($temporaryPath, $outputPath)
      }
      $archivePublished = $true
      [System.IO.File]::Move($temporaryChecksumPath, $checksumPath, $true)
      $checksumPublished = $true

      $publishedChecksum = (Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
      $publishedSidecarChecksum = [System.IO.File]::ReadAllText($checksumPath).Trim()
      if ($publishedChecksum -cne $checksum -or $publishedSidecarChecksum -cne $publishedChecksum) {
        throw "Published PostgreSQL backup did not match its SHA-256 sidecar."
      }
    } catch {
      $publishError = $_
      $previousOutputExists = $hadPreviousOutput -and (Test-Path -LiteralPath $previousOutputPath -PathType Leaf)
      $rollbackErrors = @()
      if ($previousOutputExists) {
        try {
          [System.IO.File]::Move($previousOutputPath, $outputPath, $true)
        } catch {
          $rollbackErrors += "previous archive at $previousOutputPath"
        }
      } elseif ($archivePublished -and !$hadPreviousOutput) {
        try {
          [System.IO.File]::Delete($outputPath)
        } catch {
          $rollbackErrors += "new archive at $outputPath"
        }
      }

      if ($hadPreviousChecksum) {
        if (Test-Path -LiteralPath $previousChecksumPath -PathType Leaf) {
          try {
            [System.IO.File]::Move($previousChecksumPath, $checksumPath, $true)
          } catch {
            $rollbackErrors += "previous checksum at $previousChecksumPath"
          }
        } else {
          $rollbackErrors += "previous checksum at $previousChecksumPath"
        }
      } elseif ($checksumPublished) {
        try {
          [System.IO.File]::Delete($checksumPath)
        } catch {
          $rollbackErrors += "new checksum at $checksumPath"
        }
      }

      if ($rollbackErrors.Count -gt 0) {
        $preserveRecoveryFiles = $true
        $recoveryFiles = @($previousOutputPath, $previousChecksumPath) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
        $recoveryPaths = if ($recoveryFiles.Count) { $recoveryFiles -join ", " } else { "the current archive and checksum paths" }
        throw "Backup publication failed and rollback was incomplete. Preserve recovery data at $recoveryPaths."
      }
      throw $publishError
    }

    Write-Host "PostgreSQL backup written to $outputPath"
    Write-Host "SHA-256: $publishedChecksum (integrity check only; this does not prove the backup's source is trusted)."
  } finally {
    if ($containerId -and $containerDumpPath) {
      & $docker.Source exec -e "BACKUP_FILE=$containerDumpPath" $containerId sh -c 'rm -f "$BACKUP_FILE"' *> $null
    }
    if ($ownsTemporaryPaths) {
      Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $temporaryChecksumPath -Force -ErrorAction SilentlyContinue
      if (!$preserveRecoveryFiles) {
        Remove-Item -LiteralPath $previousOutputPath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $previousChecksumPath -Force -ErrorAction SilentlyContinue
      }
    }
  }
} finally {
  $outputLock.Dispose()
}
