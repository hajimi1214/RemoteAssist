param(
  [Parameter(Mandatory = $true)]
  [string]$CertificatePath,
  [Parameter(Mandatory = $true)]
  [string]$ExpectedSha256,
  [switch]$Apply
)

$ErrorActionPreference = "Stop"

function New-LanCurrentUserRootStore {
  return [System.Security.Cryptography.X509Certificates.X509Store]::new(
    [System.Security.Cryptography.X509Certificates.StoreName]::Root,
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
  )
}

function Get-LanCurrentUserRootCertificates {
  $store = New-LanCurrentUserRootStore
  $certificates = @()
  $opened = $false
  try {
    $readFlags = [System.Security.Cryptography.X509Certificates.OpenFlags]([int][System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly -bor [int][System.Security.Cryptography.X509Certificates.OpenFlags]::OpenExistingOnly)
    $store.Open($readFlags)
    $opened = $true
    $certificates = @($store.Certificates)
    return ,$certificates
  } catch {
    Close-LanRootCertificates $certificates
    throw "Could not read the current user's trusted-root certificate store."
  } finally {
    if ($opened) { $store.Close() }
    $store.Dispose()
  }
}

function Get-LanCaMatches([object[]]$Certificates, [string]$Fingerprint, [byte[]]$RawData) {
  $rawDataBase64 = [System.Convert]::ToBase64String($RawData)
  foreach ($storedCertificate in $Certificates) {
    if ([System.Convert]::ToBase64String([byte[]]$storedCertificate.RawData) -cne $rawDataBase64) { continue }
    $storedSha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
      $storedFingerprint = [System.BitConverter]::ToString($storedSha256.ComputeHash([byte[]]$storedCertificate.RawData)).Replace('-', '').ToLowerInvariant()
    } finally {
      $storedSha256.Dispose()
    }
    if ($storedFingerprint -ceq $Fingerprint) { $storedCertificate }
  }
}

function Close-LanRootCertificates([object[]]$Certificates) {
  foreach ($storedCertificate in $Certificates) {
    if ($storedCertificate -is [System.Security.Cryptography.X509Certificates.X509Certificate2]) {
      $storedCertificate.Dispose()
    }
  }
}

if ([string]::IsNullOrWhiteSpace($CertificatePath)) {
  throw "CertificatePath must name a public LAN CA certificate file."
}
if ([string]::IsNullOrWhiteSpace($ExpectedSha256) -or $ExpectedSha256 -notmatch '^[0-9a-fA-F: \t\r\n]+$') {
  throw "ExpectedSha256 must contain only a 64-character SHA-256 fingerprint (spaces and colons are allowed)."
}
$expectedFingerprint = $ExpectedSha256 -replace '[:\s]', ''
if ($expectedFingerprint.Length -ne 64 -or $expectedFingerprint -notmatch '\A[0-9a-fA-F]{64}\z') {
  throw "ExpectedSha256 must contain exactly 64 hexadecimal characters after separators are removed."
}
$expectedFingerprint = $expectedFingerprint.ToLowerInvariant()

if (!(Test-Path -LiteralPath $CertificatePath -PathType Leaf)) {
  throw "LAN CA certificate file was not found."
}

$certificate = $null
try {
  $encodedCertificate = [System.IO.File]::ReadAllBytes($CertificatePath)
  $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($encodedCertificate)
} catch {
  throw "The LAN CA certificate file could not be parsed as a public DER certificate."
}

try {
  $rawCertificate = [byte[]]$certificate.RawData
  if ($certificate.HasPrivateKey -or $encodedCertificate.Length -ne $rawCertificate.Length -or
      [System.Convert]::ToBase64String($encodedCertificate) -cne [System.Convert]::ToBase64String($rawCertificate)) {
    throw "LAN CA input must be a single public DER certificate without private-key material."
  }

  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $actualFingerprint = [System.BitConverter]::ToString($sha256.ComputeHash($rawCertificate)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
  }
  if ($actualFingerprint -cne $expectedFingerprint) {
    throw "LAN CA SHA-256 fingerprint mismatch; no certificate trust was changed."
  }

  $basicConstraints = @($certificate.Extensions | Where-Object {
    $_ -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]
  } | Select-Object -First 1)
  if (!$basicConstraints.Count -or !$basicConstraints[0].CertificateAuthority) {
    throw "The certificate is not a CA; no certificate trust was changed."
  }

  $keyUsage = @($certificate.Extensions | Where-Object {
    $_ -is [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]
  } | Select-Object -First 1)
  if ($keyUsage.Count -and
      (([int]$keyUsage[0].KeyUsages -band [int][System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign) -eq 0)) {
    throw "The CA certificate Key Usage does not permit certificate signing; no certificate trust was changed."
  }

  $nowUtc = [DateTime]::UtcNow
  $notBeforeUtc = $certificate.NotBefore.ToUniversalTime()
  $notAfterUtc = $certificate.NotAfter.ToUniversalTime()
  if ($notBeforeUtc -gt $nowUtc) {
    throw "The LAN CA certificate is not yet valid; no certificate trust was changed."
  }
  if ($notAfterUtc -lt $nowUtc) {
    throw "The LAN CA certificate has expired; no certificate trust was changed."
  }

  Write-Output "LAN client CA trust (CurrentUser\Root only)"
  Write-Output "Certificate SHA-256: $actualFingerprint"
  Write-Output ("Valid from UTC: {0}" -f $notBeforeUtc.ToString('o', [System.Globalization.CultureInfo]::InvariantCulture))
  Write-Output ("Valid until UTC: {0}" -f $notAfterUtc.ToString('o', [System.Globalization.CultureInfo]::InvariantCulture))

  if (!$Apply) {
    $previewCertificates = @()
    try {
      $previewCertificates = Get-LanCurrentUserRootCertificates
      $previewMatches = @(Get-LanCaMatches $previewCertificates $actualFingerprint $rawCertificate)
    } finally {
      Close-LanRootCertificates $previewCertificates
    }
    if ($previewMatches.Count -gt 1) {
      throw "More than one matching certificate is present in the current user's trusted-root store."
    }
    Write-Output "Mode: PREVIEW ONLY"
    Write-Output ("Current-user trusted-root store: {0}" -f $(if ($previewMatches.Count -eq 1) { "ALREADY INSTALLED" } else { "NOT INSTALLED" }))
    Write-Output "No certificate trust changes were made. Re-run with -Apply to add this exact SHA-256 match."
    return
  }

  $writeStore = New-LanCurrentUserRootStore
  $writeCertificates = @()
  $writeOpened = $false
  $wasAlreadyInstalled = $false
  try {
    $writeFlags = [System.Security.Cryptography.X509Certificates.OpenFlags]([int][System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite -bor [int][System.Security.Cryptography.X509Certificates.OpenFlags]::OpenExistingOnly)
    $writeStore.Open($writeFlags)
    $writeOpened = $true
    $writeCertificates = @($writeStore.Certificates)
    $writeMatches = @(Get-LanCaMatches $writeCertificates $actualFingerprint $rawCertificate)
    if ($writeMatches.Count -gt 1) {
      throw "More than one matching certificate is present in the current user's trusted-root store."
    }
    if ($writeMatches.Count -eq 1) {
      $wasAlreadyInstalled = $true
    } else {
      $writeStore.Add($certificate)
    }
  } catch {
    if ($_.Exception.Message -match '^More than one matching certificate is present in the current user''s trusted-root store\.$') { throw }
    throw "Could not add the exact LAN CA to the current user's trusted-root store."
  } finally {
    Close-LanRootCertificates $writeCertificates
    if ($writeOpened) { $writeStore.Close() }
    $writeStore.Dispose()
  }

  $verifyCertificates = @()
  try {
    $verifyCertificates = Get-LanCurrentUserRootCertificates
    $verifiedMatches = @(Get-LanCaMatches $verifyCertificates $actualFingerprint $rawCertificate)
  } catch {
    Close-LanRootCertificates $verifyCertificates
    throw "The import was attempted, but the current user's trusted-root store could not be checked afterward."
  }
  Close-LanRootCertificates $verifyCertificates
  if ($verifiedMatches.Count -ne 1) {
    throw "The import was attempted, but the exact LAN CA was not present exactly once afterward."
  }

  Write-Output "Mode: APPLY"
  if ($wasAlreadyInstalled) {
    Write-Output "The exact matching LAN CA was already present in CurrentUser\Root and verified."
  } else {
    Write-Output "The exact matching LAN CA was added to CurrentUser\Root and verified."
  }
} finally {
  if ($certificate) { $certificate.Dispose() }
}
