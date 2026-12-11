[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Archive,
  [switch]$ThrowOnFailure,
  [switch]$Json
)

$ErrorActionPreference = "Stop"

function Stop-BackupVerification([string]$Category, [string]$Message) {
  if ($Json) {
    [ordered]@{
      status = "ERROR"
      valid = $false
      sha256 = $null
      error = $Category
    } | ConvertTo-Json -Depth 3 -Compress | Write-Output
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

if ([string]::IsNullOrWhiteSpace($Archive)) {
  Stop-BackupVerification "invalid_path" "Archive must name a PostgreSQL backup file."
}

try {
  $archivePath = [System.IO.Path]::GetFullPath($Archive)
} catch {
  Stop-BackupVerification "invalid_path" "Archive path is invalid."
}
$sidecarPath = "$archivePath.sha256"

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

if ($Json) {
  [ordered]@{
    status = "VERIFIED"
    valid = $true
    sha256 = $actualChecksum
    error = $null
  } | ConvertTo-Json -Depth 3 -Compress | Write-Output
  return
}

Write-Output "PASS: PostgreSQL custom-archive signature and SHA-256 sidecar match. This checks file integrity only; it does not authenticate the backup source or prove that a full restore will succeed."
