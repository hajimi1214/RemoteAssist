param(
  [Parameter(Mandatory = $true)]
  [string]$CertificatePath,
  [Parameter(Mandatory = $true)]
  [string]$ExpectedSha256,
  [switch]$Json
)

$ErrorActionPreference = "Stop"

$trustResult = [ordered]@{
  status = "ERROR"
  healthy = $false
  fingerprintMatched = $null
  isCa = $null
  notBeforeUtc = $null
  notAfterUtc = $null
  remainingSeconds = $null
  expiringSoon = $null
  trustedInCurrentUserRoot = $null
  warning = $null
  error = $null
}

function Stop-TrustPreflight([string]$TextMessage, [string]$JsonMessage) {
  if ($Json) {
    $trustResult.status = "ERROR"
    $trustResult.healthy = $false
    $trustResult.error = $JsonMessage
    Write-Output (ConvertTo-Json -InputObject $trustResult -Depth 4 -Compress)
    throw $JsonMessage
  }
  throw $TextMessage
}

if ([string]::IsNullOrWhiteSpace($CertificatePath)) {
  Stop-TrustPreflight "CertificatePath must name a public LAN CA certificate file." "CertificatePath must name a certificate file."
}

if ([string]::IsNullOrWhiteSpace($ExpectedSha256) -or $ExpectedSha256 -notmatch '^[0-9a-fA-F: \t\r\n]+$') {
  Stop-TrustPreflight "ExpectedSha256 must contain only a 64-character SHA-256 fingerprint (spaces and colons are allowed)." "ExpectedSha256 must contain a SHA-256 fingerprint."
}
$expectedFingerprint = $ExpectedSha256 -replace '[:\s]', ''
if ($expectedFingerprint.Length -ne 64) {
  Stop-TrustPreflight "ExpectedSha256 must contain exactly 64 hexadecimal characters after separators are removed." "ExpectedSha256 must contain exactly 64 hexadecimal characters after separators are removed."
}
$expectedFingerprint = $expectedFingerprint.ToLowerInvariant()

if (!(Test-Path -LiteralPath $CertificatePath -PathType Leaf)) {
  Stop-TrustPreflight "LAN CA certificate file was not found: $CertificatePath" "LAN CA certificate file was not found."
}

try {
  $actualFingerprint = (Get-FileHash -LiteralPath $CertificatePath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
} catch {
  Stop-TrustPreflight "Could not read the LAN CA certificate file for SHA-256 verification." "Could not read the LAN CA certificate file for SHA-256 verification."
}

if ($actualFingerprint -cne $expectedFingerprint) {
  $trustResult.fingerprintMatched = $false
  Stop-TrustPreflight "LAN CA SHA-256 fingerprint mismatch; the certificate was not checked against the trusted-root store." "LAN CA SHA-256 fingerprint mismatch; trusted-root status was not checked."
}
$trustResult.fingerprintMatched = $true

try {
  $certificate = Get-PfxCertificate -FilePath $CertificatePath -ErrorAction Stop
} catch {
  Stop-TrustPreflight "The LAN CA certificate file could not be parsed." "The LAN CA certificate file could not be parsed."
}
if ($null -eq $certificate) {
  Stop-TrustPreflight "The LAN CA certificate file could not be parsed." "The LAN CA certificate file could not be parsed."
}

$basicConstraints = @($certificate.Extensions | Where-Object {
  $_ -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]
} | Select-Object -First 1)
if (!$basicConstraints.Count -or !$basicConstraints[0].CertificateAuthority) {
  $trustResult.isCa = $false
  Stop-TrustPreflight "The certificate does not contain a CA Basic Constraints extension." "The certificate is not a CA."
}
$trustResult.isCa = $true

$keyUsage = @($certificate.Extensions | Where-Object {
  $_ -is [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]
} | Select-Object -First 1)
if ($keyUsage.Count -and
    (([int]$keyUsage[0].KeyUsages -band [int][System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign) -eq 0)) {
  Stop-TrustPreflight "The CA certificate Key Usage does not permit certificate signing." "The CA certificate Key Usage does not permit certificate signing."
}

$now = Get-Date
$notBefore = [datetime]$certificate.NotBefore
$notAfter = [datetime]$certificate.NotAfter
$invariantCulture = [System.Globalization.CultureInfo]::InvariantCulture
$trustResult.notBeforeUtc = $notBefore.ToUniversalTime().ToString("o", $invariantCulture)
$trustResult.notAfterUtc = $notAfter.ToUniversalTime().ToString("o", $invariantCulture)
$remaining = $notAfter - $now
if ($remaining.TotalSeconds -ge 0) {
  $trustResult.remainingSeconds = [long][math]::Floor($remaining.TotalSeconds)
  $trustResult.expiringSoon = $remaining.TotalHours -le 48
}
if ($notBefore -gt $now) {
  Stop-TrustPreflight "The LAN CA certificate is not yet valid (NotBefore: $($notBefore.ToString('o')))." "The LAN CA certificate is not yet valid."
}
if ($notAfter -lt $now) {
  $trustResult.remainingSeconds = 0
  $trustResult.expiringSoon = $null
  Stop-TrustPreflight "The LAN CA certificate has expired (NotAfter: $($notAfter.ToString('o')))." "The LAN CA certificate has expired."
}

try {
  $trustedRoots = @(Get-ChildItem -LiteralPath "Cert:\CurrentUser\Root" -ErrorAction Stop)
} catch {
  Stop-TrustPreflight "Could not read the current user's trusted-root certificate store." "Could not read the current user's trusted-root certificate store."
}
$certificateDer = [System.Convert]::ToBase64String([byte[]]$certificate.RawData)
$isInstalled = @($trustedRoots | Where-Object {
  $null -ne $_.RawData -and
    [string]::Equals([System.Convert]::ToBase64String([byte[]]$_.RawData), $certificateDer, [System.StringComparison]::Ordinal)
}).Count -gt 0
$trustResult.trustedInCurrentUserRoot = $isInstalled

if ($Json) {
  $trustResult.status = if ($trustResult.expiringSoon -or !$isInstalled) { "WARNING" } else { "OK" }
  $trustResult.healthy = $true
  $warnings = @()
  if ($trustResult.expiringSoon) {
    $warnings += "The LAN CA expires within 48 hours. Regenerate it and redistribute the public CA to clients."
  }
  if (!$isInstalled) { $warnings += "The CA is not installed for this user; follow the runbook to import it manually if appropriate." }
  if ($warnings.Count -gt 0) { $trustResult.warning = [string]::Join(" ", [string[]]$warnings) }
  Write-Output (ConvertTo-Json -InputObject $trustResult -Depth 4 -Compress)
  return
}

Write-Output "LAN client CA trust preflight (read-only)"
Write-Output "Expected SHA-256 fingerprint: MATCH"
Write-Output "Certificate is a CA: YES"
$notAfterText = $notAfter.ToString('yyyy-MM-dd HH:mm:ss', $invariantCulture)
Write-Output "Certificate NotAfter (local): $notAfterText"
$remainingDays = [math]::Floor($remaining.TotalDays)
$remainingRemainderHours = [math]::Floor($remaining.TotalHours % 24)
Write-Output ("Certificate time remaining: {0} days {1} hours" -f $remainingDays, $remainingRemainderHours)
if ($remaining.TotalHours -le 48) {
  Write-Output "WARNING: The LAN CA expires within 48 hours. Regenerate the certificate and redistribute the public CA to clients."
}
if ($isInstalled) {
  Write-Output "Current-user trusted-root store: ALREADY INSTALLED"
} else {
  Write-Output "Current-user trusted-root store: NOT INSTALLED"
  Write-Output "Import the public CA manually by following the LAN two-PC runbook before connecting."
}
Write-Output "This local check does not prove another device trusts the CA or that the LAN is reachable."
