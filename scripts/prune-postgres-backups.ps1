[CmdletBinding()]
param(
  [string]$BackupDirectory = "",
  [ValidateRange(1, 2147483647)]
  [int]$Keep = 10,
  [switch]$Apply,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$usesDefaultBackupDirectory = !$PSBoundParameters.ContainsKey("BackupDirectory")

function Write-PruneJsonError([string]$Message, [string]$Directory) {
  $result = [ordered]@{
    status = "ERROR"
    healthy = $false
    summary = [ordered]@{ directory = $Directory; keep = $Keep; apply = [bool]$Apply; valid = 0; retained = 0; candidates = 0; candidateBytes = 0; estimatedReclaimBytes = if ($Apply) { $null } else { [long]0 }; deleted = 0; skipped = 0 }
    entries = @()
    error = $Message
    integrityNotice = "SHA-256 sidecar matching checks archive integrity only; it does not authenticate the backup source."
  }
  Write-Output (ConvertTo-Json -InputObject $result -Depth 6 -Compress)
  throw $Message
}

if ($usesDefaultBackupDirectory) {
  $backupDirectory = Join-Path $root ".local"
} else {
  if ([string]::IsNullOrWhiteSpace($BackupDirectory)) {
    if ($Json) { Write-PruneJsonError "BackupDirectory must name an existing directory." $BackupDirectory; return }
    throw "BackupDirectory must name an existing directory."
  }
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
    SizeBytes = $null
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
    $result.SizeBytes = [long]$archiveInfo.Length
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
        $skipped += [pscustomobject]@{ Name = $entry.Name; Reason = $validated.Reason }
      }
    } elseif ($entry.Name -cmatch '\Aremoteassist-backup-.*\.dump\.sha256\z') {
      $archiveName = $entry.Name.Substring(0, $entry.Name.Length - ".sha256".Length)
      $archivePath = Join-Path $backupDirectory $archiveName
      if (!(Test-Path -LiteralPath $archivePath)) {
        $skipped += [pscustomobject]@{ Name = $entry.Name; Reason = "orphan checksum sidecar" }
      }
    }
  }
  return [pscustomobject]@{
    Backups = @($backups | Sort-Object -Property Name -Descending)
    Skipped = $skipped
  }
}

$backupDirectoryExists = $false
try {
  $backupDirectoryExists = Assert-BackupDirectory
} catch {
  if ($Json) { Write-PruneJsonError "The selected backup directory cannot be safely inspected." $backupDirectory; return }
  throw
}
if (!$backupDirectoryExists) {
  if ($usesDefaultBackupDirectory) {
    if ($Json) {
      $emptyResult = [ordered]@{
        status = "HEALTHY"
        healthy = $true
        summary = [ordered]@{ directory = $backupDirectory; keep = $Keep; apply = [bool]$Apply; valid = 0; retained = 0; candidates = 0; candidateBytes = 0; estimatedReclaimBytes = if ($Apply) { $null } else { [long]0 }; deleted = 0; skipped = 0 }
        entries = @()
        integrityNotice = "SHA-256 sidecar matching checks archive integrity only; it does not authenticate the backup source."
      }
      Write-Output (ConvertTo-Json -InputObject $emptyResult -Depth 6 -Compress)
    } else {
      Write-Output "No default PostgreSQL backup directory exists; nothing to prune."
    }
    return
  }
  if ($Json) { Write-PruneJsonError "Selected PostgreSQL backup directory does not exist." $backupDirectory; return }
  throw "Selected PostgreSQL backup directory does not exist: $backupDirectory"
}

try {
  $inventory = Get-BackupInventory
} catch {
  if ($Json) { Write-PruneJsonError "The selected backup directory could not be inventoried." $backupDirectory; return }
  throw
}
$backups = @($inventory.Backups)
$candidateBytes = [long]0
for ($index = $Keep; $index -lt $backups.Count; $index++) {
  $sizeBytes = [long]$backups[$index].SizeBytes
  if ($sizeBytes -lt 0 -or $sizeBytes -gt ([long]::MaxValue - $candidateBytes)) {
    if ($Json) { Write-PruneJsonError "Candidate archive size total exceeds the supported range." $backupDirectory; return }
    throw "Candidate archive size total exceeds the supported range."
  }
  $candidateBytes += $sizeBytes
}
$pruneEntries = [System.Collections.Generic.List[object]]::new()
$entryByName = @{}
foreach ($skipped in $inventory.Skipped) {
  if ($Json) {
    $pruneEntries.Add([pscustomobject][ordered]@{
      filename = $skipped.Name
      sizeBytes = $null
      sha256Verified = $false
      decision = "SKIP"
      reason = $skipped.Reason
      removed = $false
      valid = $false
    })
  } else {
    Write-Output ("SKIP {0} ({1})" -f $skipped.Name, $skipped.Reason)
  }
}
$deleteCandidates = @()
for ($index = 0; $index -lt $backups.Count; $index++) {
  $backup = $backups[$index]
  $entry = [pscustomobject][ordered]@{
    filename = $backup.Name
    sizeBytes = [long]$backup.SizeBytes
    sha256Verified = $true
    decision = if ($index -lt $Keep) { "KEEP" } elseif ($Apply) { "PENDING" } else { "WOULD_DELETE" }
    reason = $null
    removed = $false
    valid = $true
  }
  $entryByName[$backup.Name] = $entry
  if ($Json) { $pruneEntries.Add($entry) }
  if ($index -lt $Keep) {
    if (!$Json) { Write-Output ("KEEP {0}" -f $backup.Name) }
  } else {
    $deleteCandidates += $backup
    if (!$Json -and $Apply) {
      Write-Output ("CANDIDATE DELETE {0}" -f $backup.Name)
    } elseif (!$Json) {
      Write-Output ("WOULD DELETE {0}" -f $backup.Name)
    }
  }
}

if (!$Json -and !$Apply) {
  Write-Output ("Estimated space that may be reclaimed: {0} bytes (archive files only; excludes sidecars and filesystem overhead)." -f $candidateBytes)
}

if ($Apply) {
  foreach ($candidate in $deleteCandidates) {
    $entry = $entryByName[$candidate.Name]
    $directoryAvailable = $false
    try {
      $directoryAvailable = Assert-BackupDirectory
    } catch {
      if (!$Json) { throw }
      $entry.decision = "SKIP"
      $entry.reason = "selected backup directory cannot be safely inspected"
      continue
    }
    if (!$directoryAvailable) {
      $entry.decision = "SKIP"
      $entry.reason = "selected backup directory is unavailable"
      if (!$Json) { Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $entry.reason) }
      continue
    }

    $lockPath = Join-Path $backupDirectory (".{0}.lock" -f $candidate.Name)
    $backupLock = $null
    try {
      $backupLockAttributes = $null
      try { $backupLockAttributes = [System.IO.File]::GetAttributes($lockPath) } catch [System.IO.FileNotFoundException] {} catch [System.IO.DirectoryNotFoundException] {}
      if ($null -ne $backupLockAttributes -and (($backupLockAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
          ($backupLockAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
        $entry.decision = "SKIP"
        $entry.reason = "backup lock marker is not a regular file"
        if (!$Json) { Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $entry.reason) }
        continue
      }
      $backupLock = [System.IO.File]::Open(
        $lockPath,
        [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite,
        [System.IO.FileShare]::None
      )
    } catch {
      $entry.decision = "SKIP"
      $entry.reason = "backup is locked or its lock marker is unavailable"
      if (!$Json) { Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $entry.reason) }
      continue
    }

    try {
      $currentTarget = Get-BackupValidation $candidate.Name
      if (!$currentTarget.Valid) {
        $entry.decision = "SKIP"
        $entry.reason = $currentTarget.Reason
        if (!$Json) { Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $entry.reason) }
        continue
      }
      $currentBackups = @((Get-BackupInventory).Backups)
      $currentIndex = -1
      for ($index = 0; $index -lt $currentBackups.Count; $index++) {
        if ($currentBackups[$index].Name -ceq $candidate.Name) { $currentIndex = $index; break }
      }
      if ($currentIndex -lt $Keep) {
        $entry.decision = "KEEP"
        $entry.reason = "retention status changed"
        if (!$Json) { Write-Output ("KEEP {0} (retention status changed)" -f $candidate.Name) }
        continue
      }

      # Remove the archive before its sidecar so an archive-delete failure leaves a valid pair.
      [System.IO.File]::Delete($currentTarget.Path)
      $entry.removed = !(Test-Path -LiteralPath $currentTarget.Path -PathType Leaf)
      [System.IO.File]::Delete($currentTarget.ChecksumPath)
      if ($entry.removed -and !(Test-Path -LiteralPath $currentTarget.ChecksumPath -PathType Leaf)) {
        $entry.decision = "DELETE"
        if (!$Json) { Write-Output ("DELETED {0}" -f $candidate.Name) }
      } else {
        $entry.decision = "SKIP"
        $entry.reason = "could not safely complete deletion"
        if (!$Json) { Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $entry.reason) }
      }
    } catch {
      $entry.removed = !(Test-Path -LiteralPath $candidate.Path -PathType Leaf)
      $entry.decision = "SKIP"
      $entry.reason = "could not safely complete deletion"
      if (!$Json) { Write-Output ("SKIP {0} ({1})" -f $candidate.Name, $entry.reason) }
    } finally {
      $backupLock.Dispose()
    }
  }
}

if ($Json) {
  foreach ($entry in $pruneEntries) {
    if ($entry.decision -ceq "PENDING") { $entry.decision = "SKIP"; $entry.reason = "deletion was not completed" }
  }
  $deletedCount = @($pruneEntries | Where-Object { $_.decision -ceq "DELETE" }).Count
  $retainedCount = @($pruneEntries | Where-Object {
    $_.valid -and ($_.decision -ceq "KEEP" -or ($_.decision -ceq "SKIP" -and !$_.removed -and (Test-Path -LiteralPath (Join-Path $backupDirectory $_.filename) -PathType Leaf)))
  }).Count
  $skippedCount = @($pruneEntries | Where-Object { $_.decision -ceq "SKIP" }).Count
  $result = [ordered]@{
    status = if ($skippedCount -eq 0) { "HEALTHY" } else { "DEGRADED" }
    healthy = $skippedCount -eq 0
    summary = [ordered]@{
      directory = $backupDirectory
      keep = $Keep
      apply = [bool]$Apply
      valid = $backups.Count
      retained = $retainedCount
      candidates = $deleteCandidates.Count
      candidateBytes = $candidateBytes
      estimatedReclaimBytes = if ($Apply) { $null } else { $candidateBytes }
      deleted = $deletedCount
      skipped = $skippedCount
    }
    entries = @($pruneEntries.ToArray())
    integrityNotice = "SHA-256 sidecar matching checks archive integrity only; it does not authenticate the backup source."
  }
  Write-Output (ConvertTo-Json -InputObject $result -Depth 8 -Compress)
}
