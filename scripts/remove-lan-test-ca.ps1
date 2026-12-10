param(
  [Parameter(Mandatory = $true)]
  [string]$ExpectedSha256,
  [switch]$Apply
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($ExpectedSha256) -or $ExpectedSha256 -notmatch '^[0-9a-fA-F: \t\r\n]+$') {
  throw "ExpectedSha256 must contain only a 64-character SHA-256 fingerprint (spaces and colons are allowed)."
}
$expectedFingerprint = $ExpectedSha256 -replace '[:\s]', ''
if ($expectedFingerprint.Length -ne 64 -or $expectedFingerprint -notmatch '\A[0-9a-fA-F]{64}\z') {
  throw "ExpectedSha256 must contain exactly 64 hexadecimal characters after separators are removed."
}
$expectedFingerprint = $expectedFingerprint.ToLowerInvariant()

function Get-LanCaSha256([System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate) {
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    return [System.BitConverter]::ToString($sha256.ComputeHash($Certificate.RawData)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
  }
}

function Get-LanCaMatches([object[]]$Certificates, [string]$Fingerprint) {
  foreach ($certificate in $Certificates) {
    if ((Get-LanCaSha256 $certificate) -ceq $Fingerprint) { $certificate }
  }
}

function Get-LanRootCertificates {
  $store = [System.Security.Cryptography.X509Certificates.X509Store]::new(
    [System.Security.Cryptography.X509Certificates.StoreName]::Root,
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
  )
  $certificates = @()
  $opened = $false
  try {
    $flags = [System.Security.Cryptography.X509Certificates.OpenFlags]([int][System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly -bor [int][System.Security.Cryptography.X509Certificates.OpenFlags]::OpenExistingOnly)
    $store.Open($flags)
    $opened = $true
    $certificates = @($store.Certificates)
    return ,$certificates
  } catch {
    foreach ($certificate in $certificates) { $certificate.Dispose() }
    throw "Could not read the current user's trusted-root certificate store."
  } finally {
    if ($opened) { $store.Close() }
    $store.Dispose()
  }
}

function Close-LanRootCertificates([object[]]$Certificates) {
  foreach ($certificate in $Certificates) {
    if ($certificate -is [System.Security.Cryptography.X509Certificates.X509Certificate2]) { $certificate.Dispose() }
  }
}

$certificates = @()
try {
  $certificates = Get-LanRootCertificates
  $matchingCertificates = @(Get-LanCaMatches $certificates $expectedFingerprint)
} catch {
  Close-LanRootCertificates $certificates
  if ($_.Exception.Message -match "^Could not read the current user's trusted-root certificate store\.") { throw }
  throw "Could not inspect the current user's trusted-root certificate store."
}

if ($matchingCertificates.Count -eq 0) {
  Close-LanRootCertificates $certificates
  throw "No current-user trusted-root certificate matches the supplied SHA-256 fingerprint."
}
if ($matchingCertificates.Count -ne 1) {
  Close-LanRootCertificates $certificates
  throw "More than one current-user trusted-root certificate matches the supplied SHA-256 fingerprint; no certificate was changed."
}

$basicConstraints = @($matchingCertificates[0].Extensions | Where-Object {
  $_ -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]
} | Select-Object -First 1)
if (!$basicConstraints.Count -or !$basicConstraints[0].CertificateAuthority) {
  Close-LanRootCertificates $certificates
  throw "The matching certificate is not a CA; no certificate was changed."
}

$targetRawData = [byte[]]$matchingCertificates[0].RawData.Clone()
$targetNotAfter = [datetime]$matchingCertificates[0].NotAfter
Close-LanRootCertificates $certificates

Write-Output "LAN test CA removal (CurrentUser\Root only)"
Write-Output "Matching certificate SHA-256: $expectedFingerprint"
Write-Output ("Matching certificate expires (local): {0}" -f $targetNotAfter.ToString('yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture))

if (!$Apply) {
  Write-Output "Mode: PREVIEW ONLY"
  Write-Output "No certificate trust changes were made. Re-run with -Apply to remove this exact SHA-256 match."
  return
}

$writeStore = [System.Security.Cryptography.X509Certificates.X509Store]::new(
  [System.Security.Cryptography.X509Certificates.StoreName]::Root,
  [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
)
$writeCertificates = @()
$writeOpened = $false
try {
  $writeFlags = [System.Security.Cryptography.X509Certificates.OpenFlags]([int][System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite -bor [int][System.Security.Cryptography.X509Certificates.OpenFlags]::OpenExistingOnly)
  $writeStore.Open($writeFlags)
  $writeOpened = $true
  $writeCertificates = @($writeStore.Certificates)
  $writeMatches = @(Get-LanCaMatches $writeCertificates $expectedFingerprint)
  if ($writeMatches.Count -eq 0) {
    throw "The matching certificate changed before removal; no certificate was removed."
  }
  if ($writeMatches.Count -ne 1) {
    throw "More than one matching certificate is now present; no certificate was removed."
  }
  $currentRawData = [byte[]]$writeMatches[0].RawData
  if ([System.Convert]::ToBase64String($currentRawData) -cne [System.Convert]::ToBase64String($targetRawData)) {
    throw "The matching certificate changed before removal; no certificate was removed."
  }
  $writeStore.Remove($writeMatches[0])
} catch {
  if ($_.Exception.Message -match '^The matching certificate changed before removal; no certificate was removed\.$' -or
      $_.Exception.Message -match '^More than one matching certificate is now present; no certificate was removed\.$') {
    throw
  }
  throw "Could not remove the exact matching certificate from the current user's trusted-root store."
} finally {
  Close-LanRootCertificates $writeCertificates
  if ($writeOpened) { $writeStore.Close() }
  $writeStore.Dispose()
}

$verifyCertificates = @()
try {
  $verifyCertificates = Get-LanRootCertificates
  $remainingMatches = @(Get-LanCaMatches $verifyCertificates $expectedFingerprint)
} catch {
  Close-LanRootCertificates $verifyCertificates
  throw "The removal was attempted, but the current user's trusted-root store could not be checked afterward."
}
Close-LanRootCertificates $verifyCertificates
if ($remainingMatches.Count -ne 0) {
  throw "The removal was attempted, but a matching certificate remains in the current user's trusted-root store."
}

Write-Output "Mode: APPLY"
Write-Output "The exact matching LAN CA was removed from CurrentUser\Root and verified absent."
