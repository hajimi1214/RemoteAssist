[CmdletBinding()]
param(
  [string]$BackupDirectory = "",
  [int]$MaxAgeHours = 24,
  [switch]$CheckArchiveContents
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$usesDefaultBackupDirectory = !$PSBoundParameters.ContainsKey("BackupDirectory")

function Write-FreshnessResult(
  [string]$Status,
  [bool]$Healthy,
  [object]$LastBackupUtc,
  [object]$BackupAgeHours,
  [int]$ValidBackupCount,
  [object]$ErrorCode,
  [object]$RejectedBackupCount = 0,
  [object]$Warning = $null,
  [object]$ContentsChecked = $null
) {
  $result = [ordered]@{
    status = $Status
    healthy = $Healthy
    lastBackupUtc = $LastBackupUtc
    backupAgeHours = $BackupAgeHours
    maxAgeHours = $MaxAgeHours
    validBackupCount = $ValidBackupCount
    rejectedBackupCount = $RejectedBackupCount
    warning = $Warning
    error = $ErrorCode
  }
  if ($CheckArchiveContents) { $result.contentsChecked = $ContentsChecked }
  $result | ConvertTo-Json -Depth 3 -Compress | Write-Output
}

function Test-BackupLockSharingViolation([object]$ErrorRecord) {
  $exception = $ErrorRecord.Exception
  while ($null -ne $exception) {
    if ($exception -is [System.IO.IOException]) {
      $nativeErrorCode = $exception.HResult -band 0xffff
      if ([Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
        return $nativeErrorCode -in @(32, 33)
      }
      return $nativeErrorCode -eq 11
    }
    $exception = $exception.InnerException
  }
  return $false
}

if ($MaxAgeHours -lt 1 -or $MaxAgeHours -gt 8760) {
  Write-FreshnessResult "ERROR" $false $null $null 0 "invalid_max_age_hours"
  exit 1
}

if ($usesDefaultBackupDirectory) {
  $backupDirectory = Join-Path $root ".local"
} elseif ([string]::IsNullOrWhiteSpace($BackupDirectory)) {
  Write-FreshnessResult "ERROR" $false $null $null 0 "invalid_backup_directory"
  exit 1
} else {
  if (![System.IO.Path]::IsPathRooted($BackupDirectory)) { $BackupDirectory = Join-Path $root $BackupDirectory }
  try {
    $backupDirectory = [System.IO.Path]::GetFullPath($BackupDirectory)
  } catch {
    Write-FreshnessResult "ERROR" $false $null $null 0 "invalid_backup_directory"
    exit 1
  }
}

$backupPattern = '\Aremoteassist-backup-(\d{8}T\d{9}Z)-[0-9a-f]{32}\.dump\z'
$backupTimestampFormat = "yyyyMMdd'T'HHmmssfff'Z'"
$validBackups = [System.Collections.Generic.List[object]]::new()
$candidateBackupCount = 0
$rejectedBackupCount = $null
$rejectionWarning = $null
$utcNow = [DateTime]::UtcNow

try {
  if (!(Test-Path -LiteralPath $backupDirectory -PathType Container)) {
    Write-FreshnessResult "ERROR" $false $null $null 0 "backup_directory_not_found"
    exit 1
  }
  $directoryAttributes = [System.IO.File]::GetAttributes($backupDirectory)
  if (($directoryAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Write-FreshnessResult "ERROR" $false $null $null 0 "backup_directory_unsafe"
    exit 1
  }

  foreach ($entry in @(Get-ChildItem -LiteralPath $backupDirectory -Force -ErrorAction Stop)) {
    $nameMatch = [regex]::Match($entry.Name, $backupPattern, [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)
    if (!$nameMatch.Success) { continue }
    $candidateBackupCount++

    $timestamp = [DateTime]::MinValue
    try {
      $timestamp = [DateTime]::ParseExact(
        $nameMatch.Groups[1].Value,
        $backupTimestampFormat,
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
      )
    } catch {
      continue
    }

    $archivePath = Join-Path $backupDirectory $entry.Name
    $sidecarPath = "$archivePath.sha256"
    $backupLockPath = Join-Path $backupDirectory ".$($entry.Name).lock"
    $backupLockStream = $null
    try {
      $backupLockAttributes = $null
      try {
        $backupLockAttributes = [System.IO.File]::GetAttributes($backupLockPath)
      } catch [System.IO.FileNotFoundException] {
      } catch [System.IO.DirectoryNotFoundException] {
      } catch {
        continue
      }
      if ($null -ne $backupLockAttributes) {
        if (($backupLockAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
            ($backupLockAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
        try {
          $backupLockStream = [System.IO.File]::Open(
            $backupLockPath,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::None
          )
        } catch [System.IO.FileNotFoundException] {
        } catch [System.IO.DirectoryNotFoundException] {
        } catch {
          # A backup being published is not a rejected or corrupt candidate.
          if (Test-BackupLockSharingViolation $_) { $candidateBackupCount-- }
          continue
        }
      }

    $archiveStream = $null
    $hasher = $null
    try {
      $archiveAttributes = [System.IO.File]::GetAttributes($archivePath)
      if (($archiveAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
          ($archiveAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
      $archiveStream = [System.IO.File]::Open(
        $archivePath,
        [System.IO.FileMode]::Open,
        [System.IO.FileAccess]::Read,
        [System.IO.FileShare]::Read
      )
      if ($archiveStream.Length -lt 5) { continue }
      $magic = [byte[]]::new(5)
      if ($archiveStream.Read($magic, 0, $magic.Length) -ne $magic.Length -or
          [System.Text.Encoding]::ASCII.GetString($magic) -cne "PGDMP") { continue }
      $archiveStream.Position = 0
      $hasher = [System.Security.Cryptography.SHA256]::Create()
      $actualChecksum = [System.BitConverter]::ToString($hasher.ComputeHash($archiveStream)).Replace("-", "")
    } catch {
      continue
    } finally {
      if ($null -ne $hasher) { $hasher.Dispose() }
      if ($null -ne $archiveStream) { $archiveStream.Dispose() }
    }

    $checksumStream = $null
    try {
      $sidecarAttributes = [System.IO.File]::GetAttributes($sidecarPath)
      if (($sidecarAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
          ($sidecarAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
      $checksumStream = [System.IO.File]::OpenRead($sidecarPath)
      if ($checksumStream.Length -notin @(65, 66)) { continue }
      $checksumBytes = [byte[]]::new([int]$checksumStream.Length)
      $bytesRead = 0
      while ($bytesRead -lt $checksumBytes.Length) {
        $read = $checksumStream.Read($checksumBytes, $bytesRead, $checksumBytes.Length - $bytesRead)
        if ($read -eq 0) { break }
        $bytesRead += $read
      }
      if ($bytesRead -ne $checksumBytes.Length -or $checksumStream.ReadByte() -ne -1) { continue }
      $expectedChecksum = [System.Text.Encoding]::ASCII.GetString($checksumBytes)
      if ($expectedChecksum -cnotmatch '\A[0-9a-fA-F]{64}\r?\n\z' -or
          $actualChecksum -ine $expectedChecksum.Substring(0, 64)) { continue }
    } catch {
      continue
    } finally {
      if ($null -ne $checksumStream) { $checksumStream.Dispose() }
    }

    $validBackups.Add([pscustomobject]@{ Timestamp = $timestamp; ArchivePath = $archivePath })
    } finally {
      if ($null -ne $backupLockStream) { $backupLockStream.Dispose() }
    }
  }
  $rejectedBackupCount = $candidateBackupCount - $validBackups.Count
  if ($rejectedBackupCount -gt 0) { $rejectionWarning = "backup_candidates_rejected" }
} catch {
  Write-FreshnessResult "ERROR" $false $null $null $validBackups.Count "backup_directory_unreadable" $null $null
  exit 1
}

if ($validBackups.Count -eq 0) {
  Write-FreshnessResult "ERROR" $false $null $null 0 "no_valid_backups" $rejectedBackupCount $rejectionWarning
  exit 1
}

# A future filename timestamp is never allowed to make an otherwise old backup look fresh.
$eligibleBackups = @($validBackups | Where-Object { $_.Timestamp -le $utcNow } | Sort-Object -Property Timestamp -Descending)
if ($eligibleBackups.Count -eq 0) {
  Write-FreshnessResult "ERROR" $false $null $null $validBackups.Count "future_backup_timestamp" $rejectedBackupCount $rejectionWarning
  exit 1
}

$latestBackup = $eligibleBackups[0]
$latest = $latestBackup.Timestamp
$age = $utcNow - $latest
$ageHours = [Math]::Round($age.TotalHours, 2)
$lastBackupUtc = $latest.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)

$contentsChecked = $null
if ($CheckArchiveContents) {
  $pgRestore = Get-Command -Name "pg_restore" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$pgRestore) {
    Write-FreshnessResult "ERROR" $false $lastBackupUtc $ageHours $validBackups.Count "pg_restore_not_found" $rejectedBackupCount $rejectionWarning $false
    exit 1
  }

  $previousErrorActionPreference = $ErrorActionPreference
  $previousLastExitCode = Get-Variable -Name LASTEXITCODE -Scope 0 -ErrorAction SilentlyContinue
  $errorCountBeforePgRestore = $Error.Count
  $pgRestoreInvocationFailed = $false
  $pgRestoreErrorIds = @()
  try {
    # Windows PowerShell 5.1 turns native stderr into an error record. Suppress
    # it locally so the process exit code controls archive parsing status.
    $ErrorActionPreference = "SilentlyContinue"
    $LASTEXITCODE = 0
    & $pgRestore.Source --list $latestBackup.ArchivePath *> $null
    $pgRestoreExitCode = $LASTEXITCODE
  } catch {
    $pgRestoreInvocationFailed = $true
  } finally {
    $newPgRestoreErrorCount = [Math]::Max(0, $Error.Count - $errorCountBeforePgRestore)
    for ($errorIndex = 0; $errorIndex -lt $newPgRestoreErrorCount; $errorIndex++) {
      $pgRestoreErrorIds += [string]$Error[$errorIndex].FullyQualifiedErrorId
    }
    while ($Error.Count -gt $errorCountBeforePgRestore) { $Error.RemoveAt(0) }
    $ErrorActionPreference = $previousErrorActionPreference
    if ($null -ne $previousLastExitCode) {
      $LASTEXITCODE = $previousLastExitCode.Value
    } else {
      Remove-Variable -Name LASTEXITCODE -Scope 0 -ErrorAction SilentlyContinue
    }
  }
  if ($pgRestoreInvocationFailed -or $pgRestoreErrorIds -contains "NativeCommandFailed" -or
      $pgRestoreErrorIds -contains "CommandNotFoundException") {
    Write-FreshnessResult "ERROR" $false $lastBackupUtc $ageHours $validBackups.Count "pg_restore_failed" $rejectedBackupCount $rejectionWarning $false
    exit 1
  }
  if ($pgRestoreExitCode -ne 0) {
    Write-FreshnessResult "ERROR" $false $lastBackupUtc $ageHours $validBackups.Count "latest_backup_contents_invalid" $rejectedBackupCount $rejectionWarning $false
    exit 1
  }
  $contentsChecked = $true
}

if ($age.TotalHours -gt $MaxAgeHours) {
  Write-FreshnessResult "STALE" $false $lastBackupUtc $ageHours $validBackups.Count "latest_backup_stale" $rejectedBackupCount $rejectionWarning $contentsChecked
  exit 1
}

Write-FreshnessResult "HEALTHY" $true $lastBackupUtc $ageHours $validBackups.Count $null $rejectedBackupCount $rejectionWarning $contentsChecked
