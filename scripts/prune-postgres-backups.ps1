[CmdletBinding()]
param(
  [string]$BackupDirectory = "",
  [ValidateRange(1, 2147483647)]
  [int]$Keep = 10,
  [switch]$Apply
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$usesDefaultBackupDirectory = !$PSBoundParameters.ContainsKey("BackupDirectory")
if ($usesDefaultBackupDirectory) {
  $backupDirectory = Join-Path $root ".local"
} else {
  if ([string]::IsNullOrWhiteSpace($BackupDirectory)) { throw "BackupDirectory must name an existing directory." }
  if (![System.IO.Path]::IsPathRooted($BackupDirectory)) { $BackupDirectory = Join-Path $root $BackupDirectory }
  $backupDirectory = [System.IO.Path]::GetFullPath($BackupDirectory)
}
$backupPattern = '\Aremoteassist-backup-(\d{8}T\d{9}Z)-[0-9a-f]{32}\.dump\z'

function Assert-BackupDirectory {
  if (!(Test-Path -LiteralPath $backupDirectory -PathType Container)) { return $false }
  $attributes = [System.IO.File]::GetAttributes($backupDirectory)
  if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    if ($usesDefaultBackupDirectory) {
      throw "The repository .local backup directory must not be a reparse point."
    }
    throw "The selected PostgreSQL backup directory must not be a reparse point."
  }
  return $true
}

function Get-BackupValidation([string]$Name) {
  $path = Join-Path $backupDirectory $Name
  $checksumPath = "$path.sha256"
  $result = [pscustomobject]@{
    Name = $Name
    Path = $path
    ChecksumPath = $checksumPath
    Valid = $false
    Reason = ""
  }

  $match = [regex]::Match($Name, $backupPattern, [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)
  if (!$match.Success) { $result.Reason = "non-default name"; return $result }
  try {
    [void][datetime]::ParseExact(
      $match.Groups[1].Value,
      "yyyyMMdd'T'HHmmssfff'Z'",
      [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    )
  } catch {
    $result.Reason = "invalid UTC timestamp"
    return $result
  }

  try {
    $attributes = [System.IO.File]::GetAttributes($path)
  } catch {
    $result.Reason = "archive is missing or unreadable"
    return $result
  }
  if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
      ($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    $result.Reason = "archive is not a regular file"
    return $result
  }
  try {
    $archiveInfo = [System.IO.FileInfo]::new($path)
    $null = $archiveInfo.Length
  } catch {
    $result.Reason = "archive is unreadable"
    return $result
  }

  try {
    $checksumAttributes = [System.IO.File]::GetAttributes($checksumPath)
  } catch {
    $result.Reason = "checksum sidecar is missing or unreadable"
    return $result
  }
  if (($checksumAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
      ($checksumAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    $result.Reason = "checksum sidecar is not a regular file"
    return $result
  }

  $checksumStream = $null
  try {
    $checksumStream = [System.IO.File]::OpenRead($checksumPath)
    if ($checksumStream.Length -notin @(65, 66)) {
      $result.Reason = "checksum sidecar has an invalid format"
      return $result
    }
    $checksumBytes = [byte[]]::new([int]$checksumStream.Length)
    $bytesRead = 0
    while ($bytesRead -lt $checksumBytes.Length) {
      $read = $checksumStream.Read($checksumBytes, $bytesRead, $checksumBytes.Length - $bytesRead)
      if ($read -eq 0) { break }
      $bytesRead += $read
    }
    if ($bytesRead -ne $checksumBytes.Length -or $checksumStream.ReadByte() -ne -1) {
      $result.Reason = "checksum sidecar changed while being read"
      return $result
    }
  } catch {
    $result.Reason = "checksum sidecar could not be read"
    return $result
  } finally {
    if ($null -ne $checksumStream) { $checksumStream.Dispose() }
  }

  $expectedChecksum = [System.Text.Encoding]::ASCII.GetString($checksumBytes)
  if ($expectedChecksum -cnotmatch '\A[0-9a-fA-F]{64}\r?\n\z') {
    $result.Reason = "checksum sidecar has an invalid format"
    return $result
  }
  try {
    $actualChecksum = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  } catch {
    $result.Reason = "archive could not be hashed"
    return $result
  }
  if ($actualChecksum -ine $expectedChecksum.Substring(0, 64)) {
    $result.Reason = "archive checksum does not match"
    return $result
  }

  $result.Valid = $true
  return $result
}

function Get-BackupInventory {
  $backups = @()
  $skipped = @()
  if (!(Assert-BackupDirectory)) {
    return [pscustomobject]@{ Backups = $backups; Skipped = $skipped }
  }
  foreach ($entry in @(Get-ChildItem -LiteralPath $backupDirectory -Force)) {
    if ($entry.Name -cmatch '\Aremoteassist-backup-.*\.dump\z') {
      $validated = Get-BackupValidation $entry.Name
      if ($validated.Valid) {
        $backups += $validated
      } else {
        $skipped += ("SKIP {0} ({1})" -f $entry.Name, $validated.Reason)
      }
    } elseif ($entry.Name -cmatch '\Aremoteassist-backup-.*\.dump\.sha256\z') {
      $archiveName = $entry.Name.Substring(0, $entry.Name.Length - ".sha256".Length)
      $archivePath = Join-Path $backupDirectory $archiveName
      if (!(Test-Path -LiteralPath $archivePath)) {
        $skipped += ("SKIP {0} (orphan checksum sidecar)" -f $entry.Name)
      }
    }
  }
  return [pscustomobject]@{
    Backups = @($backups | Sort-Object -Property Name -Descending)
    Skipped = $skipped
  }
}

if (!(Assert-BackupDirectory)) {
  if ($usesDefaultBackupDirectory) {
    Write-Output "No default PostgreSQL backup directory exists; nothing to prune."
    return
  }
  throw "Selected PostgreSQL backup directory does not exist: $backupDirectory"
}

$inventory = Get-BackupInventory
$backups = @($inventory.Backups)
foreach ($skipped in $inventory.Skipped) { Write-Output $skipped }
$deleteCandidates = @()
for ($index = 0; $index -lt $backups.Count; $index++) {
  $backup = $backups[$index]
  if ($index -lt $Keep) {
    Write-Output ("KEEP {0}" -f $backup.Name)
  } else {
    $deleteCandidates += $backup
    if ($Apply) {
      Write-Output ("CANDIDATE DELETE {0}" -f $backup.Name)
    } else {
      Write-Output ("WOULD DELETE {0}" -f $backup.Name)
    }
  }
}

if (!$Apply -or $deleteCandidates.Count -eq 0) { return }

foreach ($candidate in $deleteCandidates) {
  if (!(Assert-BackupDirectory)) {
    Write-Output ("SKIP {0} (selected backup directory is unavailable)" -f $candidate.Name)
    continue
  }

  $lockPath = Join-Path $backupDirectory (".{0}.lock" -f $candidate.Name)
  $backupLock = $null
  try {
    $backupLockAttributes = $null
    try { $backupLockAttributes = [System.IO.File]::GetAttributes($lockPath) } catch [System.IO.FileNotFoundException] {} catch [System.IO.DirectoryNotFoundException] {}
    if ($null -ne $backupLockAttributes -and (($backupLockAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
        ($backupLockAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      Write-Output ("SKIP {0} (backup lock marker is not a regular file)" -f $candidate.Name)
      continue
    }
    $backupLock = [System.IO.File]::Open(
      $lockPath,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
  } catch {
    Write-Output ("SKIP {0} (backup is locked or its lock marker is unavailable)" -f $candidate.Name)
    continue
  }

  try {
    $currentTarget = Get-BackupValidation $candidate.Name
    if (!$currentTarget.Valid) {
      Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $currentTarget.Reason)
      continue
    }
    $currentBackups = @((Get-BackupInventory).Backups)
    $currentIndex = -1
    for ($index = 0; $index -lt $currentBackups.Count; $index++) {
      if ($currentBackups[$index].Name -ceq $candidate.Name) { $currentIndex = $index; break }
    }
    if ($currentIndex -lt $Keep) {
      Write-Output ("KEEP {0} (retention status changed)" -f $candidate.Name)
      continue
    }

    # Remove the archive before its sidecar so an archive-delete failure leaves a valid pair.
    [System.IO.File]::Delete($currentTarget.Path)
    [System.IO.File]::Delete($currentTarget.ChecksumPath)
    Write-Output ("DELETED {0}" -f $candidate.Name)
  } catch {
    Write-Output ("SKIP {0} (could not safely complete deletion)" -f $candidate.Name)
  } finally {
    $backupLock.Dispose()
  }
}
