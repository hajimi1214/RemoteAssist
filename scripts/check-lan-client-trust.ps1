param(
  [Parameter(Mandatory = $true)]
  [string]$CertificatePath,
  [Parameter(Mandatory = $true)]
  [string]$ExpectedSha256
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($CertificatePath)) {
  throw "CertificatePath must name a public LAN CA certificate file."
}

if ([string]::IsNullOrWhiteSpace($ExpectedSha256) -or $ExpectedSha256 -notmatch '^[0-9a-fA-F: \t\r\n]+$') {
  throw "ExpectedSha256 must contain only a 64-character SHA-256 fingerprint (spaces and colons are allowed)."
}
$expectedFingerprint = $ExpectedSha256 -replace '[:\s]', ''
if ($expectedFingerprint.Length -ne 64) {
  throw "ExpectedSha256 must contain exactly 64 hexadecimal characters after separators are removed."
}
$expectedFingerprint = $expectedFingerprint.ToLowerInvariant()

if (!(Test-Path -LiteralPath $CertificatePath -PathType Leaf)) {
  throw "LAN CA certificate file was not found: $CertificatePath"
}

try {
  $actualFingerprint = (Get-FileHash -LiteralPath $CertificatePath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
} catch {
  throw "Could not read the LAN CA certificate file for SHA-256 verification."
}

if ($actualFingerprint -cne $expectedFingerprint) {
  throw "LAN CA SHA-256 fingerprint mismatch; the certificate was not checked against the trusted-root store."
}

try {
  $certificate = Get-PfxCertificate -FilePath $CertificatePath -ErrorAction Stop
} catch {
  throw "The LAN CA certificate file could not be parsed."
}
if ($null -eq $certificate) {
  throw "The LAN CA certificate file could not be parsed."
}

$basicConstraints = @($certificate.Extensions | Where-Object {
  $_ -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]
} | Select-Object -First 1)
if (!$basicConstraints.Count -or !$basicConstraints[0].CertificateAuthority) {
  throw "The certificate does not contain a CA Basic Constraints extension."
}

$now = Get-Date
$notBefore = [datetime]$certificate.NotBefore
$notAfter = [datetime]$certificate.NotAfter
if ($notBefore -gt $now) {
  throw "The LAN CA certificate is not yet valid (NotBefore: $($notBefore.ToString('o')))."
}
if ($notAfter -lt $now) {
  throw "The LAN CA certificate has expired (NotAfter: $($notAfter.ToString('o')))."
}

try {
  $trustedRoots = @(Get-ChildItem -LiteralPath "Cert:\CurrentUser\Root" -ErrorAction Stop)
} catch {
  throw "Could not read the current user's trusted-root certificate store."
}
$certificateThumbprint = [string]$certificate.Thumbprint
$isInstalled = @($trustedRoots | Where-Object {
  [string]::Equals([string]$_.Thumbprint, $certificateThumbprint, [System.StringComparison]::OrdinalIgnoreCase)
}).Count -gt 0

Write-Output "LAN client CA trust preflight (read-only)"
Write-Output "Expected SHA-256 fingerprint: MATCH"
Write-Output "Certificate is a CA: YES"
$notAfterText = $notAfter.ToString('yyyy-MM-dd HH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
Write-Output "Certificate NotAfter (local): $notAfterText"
$remaining = $notAfter - $now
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
