[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Archive,
  [string]$ExpectedSha256,
  [switch]$CheckArchiveContents,
  [switch]$ThrowOnFailure,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$script:expectedSha256Provided = $PSBoundParameters.ContainsKey("ExpectedSha256")
$script:expectedSha256Checked = $false

function Stop-BackupVerification([string]$Category, [string]$Message) {
  if ($Json) {
    $result = [ordered]@{
      status = "ERROR"
      valid = $false
      sha256 = $null
      error = $Category
    }
    if ($script:expectedSha256Provided) { $result.expectedSha256Checked = $script:expectedSha256Checked }
    $result | ConvertTo-Json -Depth 3 -Compress | Write-Output
    exit 1
  }
  if ($ThrowOnFailure) {
    $failure = [System.InvalidOperationException]::new("$Category`: $Message")
    $failure.Data["BackupVerificationFailure"] = $true
    throw $failure
  }
  Write-Output ("ERROR [{0}]: {1}" -f $Category, $Message)
  exit 1
}

function Test-BackupVerificationFailure([object]$ErrorRecord) {
  $exception = $ErrorRecord.Exception
  while ($null -ne $exception) {
    if ($exception.Data.Contains("BackupVerificationFailure")) { return $true }
    $exception = $exception.InnerException
  }
  return $false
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

if ($script:expectedSha256Provided -and $ExpectedSha256 -notmatch '\A[0-9A-Fa-f]{64}\z') {
  Stop-BackupVerification "invalid_expected_sha256" "Expected SHA-256 fingerprint must contain exactly 64 hexadecimal characters."
}

if ([string]::IsNullOrWhiteSpace($Archive)) {
  Stop-BackupVerification "invalid_path" "Archive must name a PostgreSQL backup file."
}

try {
  $archivePath = [System.IO.Path]::GetFullPath($Archive)
} catch {
  Stop-BackupVerification "invalid_path" "Archive path is invalid."
}
$sidecarPath = "$archivePath.sha256"
$archiveDirectory = [System.IO.Path]::GetDirectoryName($archivePath)
$archiveName = [System.IO.Path]::GetFileName($archivePath)
$backupLockPath = Join-Path $archiveDirectory ".$archiveName.lock"
$backupLockStream = $null
$backupLockAttributes = $null

try {
  $backupLockAttributes = [System.IO.File]::GetAttributes($backupLockPath)
} catch [System.IO.FileNotFoundException] {
} catch [System.IO.DirectoryNotFoundException] {
} catch {
  Stop-BackupVerification "backup_lock_unavailable" "PostgreSQL backup lock marker could not be checked."
}

if ($null -ne $backupLockAttributes) {
  if (($backupLockAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
      ($backupLockAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Stop-BackupVerification "backup_lock_invalid" "PostgreSQL backup lock marker must be a regular file."
  }

  try {
    $backupLockStream = [System.IO.File]::Open(
      $backupLockPath,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      [System.IO.FileShare]::None
    )
  } catch [System.IO.FileNotFoundException] {
    # The marker disappeared after the attributes check; preserve old-backup compatibility.
  } catch [System.IO.DirectoryNotFoundException] {
    # The parent disappeared after the attributes check; the archive check below reports it.
  } catch {
    if (Test-BackupLockSharingViolation $_) {
      Stop-BackupVerification "backup_locked" "PostgreSQL backup is being modified by a maintenance operation."
    }
    Stop-BackupVerification "backup_lock_unavailable" "PostgreSQL backup lock marker could not be opened."
  }
}

try {
try {
  $archiveAttributes = [System.IO.File]::GetAttributes($archivePath)
} catch {
  Stop-BackupVerification "archive_missing" "PostgreSQL backup archive is missing or unreadable."
}
if (($archiveAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
    ($archiveAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
  Stop-BackupVerification "archive_not_regular" "PostgreSQL backup archive must be a regular file."
}

$archiveStream = $null
$hasher = $null
try {
  $archiveStream = [System.IO.File]::Open(
    $archivePath,
    [System.IO.FileMode]::Open,
    [System.IO.FileAccess]::Read,
    [System.IO.FileShare]::Read
  )
  if ($archiveStream.Length -lt 5) {
    Stop-BackupVerification "archive_invalid_format" "PostgreSQL backup archive has an invalid custom-format signature."
  }
  $magic = [byte[]]::new(5)
  if ($archiveStream.Read($magic, 0, $magic.Length) -ne $magic.Length -or
      [System.Text.Encoding]::ASCII.GetString($magic) -cne "PGDMP") {
    Stop-BackupVerification "archive_invalid_format" "PostgreSQL backup archive has an invalid custom-format signature."
  }

  $archiveStream.Position = 0
  $hasher = [System.Security.Cryptography.SHA256]::Create()
  $actualChecksum = [System.BitConverter]::ToString($hasher.ComputeHash($archiveStream)).Replace("-", "").ToLowerInvariant()
} catch {
  if (Test-BackupVerificationFailure $_) { throw }
  Stop-BackupVerification "archive_unreadable" "PostgreSQL backup archive could not be read."
} finally {
  if ($null -ne $hasher) { $hasher.Dispose() }
  if ($null -ne $archiveStream) { $archiveStream.Dispose() }
}

try {
  $sidecarAttributes = [System.IO.File]::GetAttributes($sidecarPath)
} catch {
  Stop-BackupVerification "sidecar_missing" "SHA-256 sidecar is missing or unreadable."
}
if (($sidecarAttributes -band [System.IO.FileAttributes]::Directory) -ne 0 -or
    ($sidecarAttributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
  Stop-BackupVerification "sidecar_not_regular" "SHA-256 sidecar must be a regular file."
}

$sidecarStream = $null
try {
  $sidecarStream = [System.IO.File]::Open(
    $sidecarPath,
    [System.IO.FileMode]::Open,
    [System.IO.FileAccess]::Read,
    [System.IO.FileShare]::Read
  )
  if ($sidecarStream.Length -lt 64 -or $sidecarStream.Length -gt 256) {
    Stop-BackupVerification "sidecar_invalid_format" "SHA-256 sidecar must contain exactly 64 hexadecimal characters with optional surrounding whitespace."
  }
  $sidecarBytes = [byte[]]::new([int]$sidecarStream.Length)
  $bytesRead = 0
  while ($bytesRead -lt $sidecarBytes.Length) {
    $count = $sidecarStream.Read($sidecarBytes, $bytesRead, $sidecarBytes.Length - $bytesRead)
    if ($count -eq 0) { break }
    $bytesRead += $count
  }
  if ($bytesRead -ne $sidecarBytes.Length -or $sidecarStream.ReadByte() -ne -1) {
    Stop-BackupVerification "sidecar_invalid_format" "SHA-256 sidecar could not be read as a bounded checksum."
  }
} catch {
  if (Test-BackupVerificationFailure $_) { throw }
  Stop-BackupVerification "sidecar_unreadable" "SHA-256 sidecar could not be read."
} finally {
  if ($null -ne $sidecarStream) { $sidecarStream.Dispose() }
}

$expectedChecksumText = [System.Text.Encoding]::ASCII.GetString($sidecarBytes)
$checksumMatch = [System.Text.RegularExpressions.Regex]::Match(
  $expectedChecksumText,
  '\A[ \t\r\n]*([0-9A-Fa-f]{64})[ \t\r\n]*\z',
  [System.Text.RegularExpressions.RegexOptions]::CultureInvariant
)
if (!$checksumMatch.Success) {
  Stop-BackupVerification "sidecar_invalid_format" "SHA-256 sidecar must contain exactly 64 hexadecimal characters with optional surrounding whitespace."
}

if (![string]::Equals($actualChecksum, $checksumMatch.Groups[1].Value, [System.StringComparison]::OrdinalIgnoreCase)) {
  Stop-BackupVerification "checksum_mismatch" "PostgreSQL backup archive does not match its SHA-256 sidecar."
}

if ($script:expectedSha256Provided) {
  if (![string]::Equals($actualChecksum, $ExpectedSha256, [System.StringComparison]::OrdinalIgnoreCase)) {
    Stop-BackupVerification "expected_sha256_mismatch" "PostgreSQL backup archive does not match the supplied SHA-256 fingerprint."
  }
  $script:expectedSha256Checked = $true
}

if ($CheckArchiveContents) {
  $pgRestore = Get-Command -Name "pg_restore" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$pgRestore) {
    Stop-BackupVerification "pg_restore_not_found" "pg_restore is required to check the backup archive contents."
  }

  $previousErrorActionPreference = $ErrorActionPreference
  $previousLastExitCode = Get-Variable -Name LASTEXITCODE -Scope 0 -ErrorAction SilentlyContinue
  $errorCountBeforePgRestore = $Error.Count
  $pgRestoreInvocationFailed = $false
  try {
    # Windows PowerShell 5.1 converts native stderr into NativeCommandError;
    # suppress it locally so stderr does not override the process exit code.
    $ErrorActionPreference = "SilentlyContinue"
    $LASTEXITCODE = 0
    & $pgRestore.Source --list $archivePath *> $null
    $pgRestoreExitCode = $LASTEXITCODE
  } catch {
    $pgRestoreInvocationFailed = $true
  } finally {
    $newPgRestoreErrorCount = [Math]::Max(0, $Error.Count - $errorCountBeforePgRestore)
    while ($newPgRestoreErrorCount -gt 0) {
      $Error.RemoveAt(0)
      $newPgRestoreErrorCount--
    }
    $ErrorActionPreference = $previousErrorActionPreference
    if ($null -ne $previousLastExitCode) {
      $LASTEXITCODE = $previousLastExitCode.Value
    } else {
      Remove-Variable -Name LASTEXITCODE -Scope 0 -ErrorAction SilentlyContinue
    }
  }
  if ($pgRestoreInvocationFailed) {
    Stop-BackupVerification "pg_restore_failed" "pg_restore could not check the backup archive contents."
  }
  if ($pgRestoreExitCode -ne 0) {
    Stop-BackupVerification "archive_contents_invalid" "pg_restore could not parse the backup archive table of contents."
  }
}

if ($Json) {
  $result = [ordered]@{
    status = "VERIFIED"
    valid = $true
    sha256 = $actualChecksum
    error = $null
  }
  if ($script:expectedSha256Provided) { $result.expectedSha256Checked = $true }
  if ($CheckArchiveContents) { $result.contentsChecked = $true }
  $result | ConvertTo-Json -Depth 3 -Compress | Write-Output
  return
}

if ($CheckArchiveContents) {
  if ($script:expectedSha256Provided) {
    Write-Output "PASS: PostgreSQL custom-archive signature and SHA-256 sidecar match, the supplied SHA-256 fingerprint matches, and pg_restore parsed the archive table of contents. This does not prove that a complete restore will succeed."
  } else {
    Write-Output "PASS: PostgreSQL custom-archive signature and SHA-256 sidecar match, and pg_restore parsed the archive table of contents. This does not prove that a complete restore will succeed."
  }
  return
}

if ($script:expectedSha256Provided) {
  Write-Output "PASS: PostgreSQL custom-archive signature and SHA-256 sidecar match, and the supplied SHA-256 fingerprint matches. This confirms the archive matches that fingerprint but does not prove that a full restore will succeed."
} else {
  Write-Output "PASS: PostgreSQL custom-archive signature and SHA-256 sidecar match. This checks file integrity only; it does not authenticate the backup source or prove that a full restore will succeed."
}
} finally {
  if ($null -ne $backupLockStream) { $backupLockStream.Dispose() }
}
