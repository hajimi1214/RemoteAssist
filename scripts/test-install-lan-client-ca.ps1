$ErrorActionPreference = "Stop"

$sourceScript = Join-Path $PSScriptRoot "install-lan-client-ca.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The LAN CA installer entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-install-lan-client-ca-test-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
$script:passCount = 0
$global:LanCaMockState = $null

function Assert-LanCaFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Assert-LanCaFixturePass([string]$Message) {
  $script:passCount++
  Write-Host "PASS $Message"
}

function New-LanCaFixtureCertificate(
  [string]$Name,
  [bool]$IsCa,
  [DateTimeOffset]$NotBefore,
  [DateTimeOffset]$NotAfter,
  [switch]$WithKeyUsage,
  [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]$KeyUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature
) {
  $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new(2048)
  $certificate = $null
  try {
    $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      [System.Security.Cryptography.X509Certificates.X500DistinguishedName]::new("CN=$Name"),
      $rsa,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($IsCa, $false, 0, $true)
    )
    if ($WithKeyUsage) {
      $request.CertificateExtensions.Add(
        [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($KeyUsage, $true)
      )
    }
    $certificate = $request.CreateSelfSigned($NotBefore, $NotAfter)
    $der = $certificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
  } finally {
    if ($certificate) { $certificate.Dispose() }
    $rsa.Dispose()
  }

  $path = Join-Path $fixtureRoot "$Name.cer"
  [System.IO.File]::WriteAllBytes($path, $der)
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $fingerprint = [System.BitConverter]::ToString($sha256.ComputeHash($der)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
  }
  return @{ Path = $path; Fingerprint = $fingerprint }
}

function Reset-LanCaMockStore([byte[][]]$InitialCertificates = @()) {
  $entries = New-Object System.Collections.ArrayList
  foreach ($rawData in $InitialCertificates) { [void]$entries.Add([byte[]]$rawData) }
  $global:LanCaMockState = @{
    Entries = $entries
    AddCount = 0
    StoreArguments = New-Object System.Collections.ArrayList
    OpenFlags = New-Object System.Collections.ArrayList
  }
}

function New-LanCaMockStore(
  [System.Security.Cryptography.X509Certificates.StoreName]$StoreName,
  [System.Security.Cryptography.X509Certificates.StoreLocation]$StoreLocation
) {
  [void]$global:LanCaMockState.StoreArguments.Add("$StoreName|$StoreLocation")
  $store = [pscustomobject]@{ State = $global:LanCaMockState; OpenForWrite = $false }
  Add-Member -InputObject $store -MemberType ScriptMethod -Name Open -Value {
    param($Flags)
    $this.State.OpenFlags.Add([int]$Flags) | Out-Null
    $this.OpenForWrite = ((([int]$Flags -band [int][System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite) -ne 0))
  }
  Add-Member -InputObject $store -MemberType ScriptProperty -Name Certificates -Value {
    $copies = New-Object System.Collections.ArrayList
    foreach ($rawData in $this.State.Entries) {
      [void]$copies.Add([System.Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]]$rawData))
    }
    return $copies.ToArray()
  }
  Add-Member -InputObject $store -MemberType ScriptMethod -Name Add -Value {
    param($Certificate)
    if (!$this.OpenForWrite) { throw "The mock store rejected Add outside ReadWrite mode." }
    [void]$this.State.Entries.Add([byte[]]$Certificate.RawData.Clone())
    $this.State.AddCount++
  }
  Add-Member -InputObject $store -MemberType ScriptMethod -Name Close -Value { }
  Add-Member -InputObject $store -MemberType ScriptMethod -Name Dispose -Value { }
  return $store
}

$productionSource = Get-Content -LiteralPath $sourceScript -Raw
$storeFactory = @'
function New-LanCurrentUserRootStore {
  return [System.Security.Cryptography.X509Certificates.X509Store]::new(
    [System.Security.Cryptography.X509Certificates.StoreName]::Root,
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
  )
}
'@
$mockStoreFactory = @'
function New-LanCurrentUserRootStore {
  return New-LanCaMockStore `
    -StoreName ([System.Security.Cryptography.X509Certificates.StoreName]::Root) `
    -StoreLocation ([System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
}
'@
if (!$productionSource.Contains($storeFactory)) {
  throw "The production CurrentUser\Root store factory changed; update the mock seam without invoking a real certificate store."
}
$mockSource = $productionSource.Replace($storeFactory, $mockStoreFactory)
$installer = [scriptblock]::Create($mockSource)

function Invoke-LanCaFixture([string]$CertificatePath, [string]$ExpectedSha256, [switch]$Apply) {
  $parameters = @{ CertificatePath = $CertificatePath; ExpectedSha256 = $ExpectedSha256 }
  if ($Apply) { $parameters.Apply = $true }
  $failure = $null
  $output = @()
  try {
    $output = @(& $installer @parameters 2>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Transcript = [string]::Join("`n", [string[]]$output) + $(if ($failure) { "`n$($failure.Exception.Message)" } else { "" })
  }
}

try {
  $now = [DateTimeOffset]::UtcNow
  $validCa = New-LanCaFixtureCertificate "valid-ca" $true $now.AddDays(-1) $now.AddDays(30)
  $nonSigningCa = New-LanCaFixtureCertificate "non-signing-ca" $true $now.AddDays(-1) $now.AddDays(30) -WithKeyUsage
  $leaf = New-LanCaFixtureCertificate "not-ca" $false $now.AddDays(-1) $now.AddDays(30)
  $expiredCa = New-LanCaFixtureCertificate "expired-ca" $true $now.AddDays(-30) $now.AddDays(-10)
  $futureCa = New-LanCaFixtureCertificate "future-ca" $true $now.AddDays(10) $now.AddDays(30)

  Reset-LanCaMockStore
  $preview = Invoke-LanCaFixture $validCa.Path $validCa.Fingerprint
  Assert-LanCaFixture ($null -eq $preview.Failure) "Default preview failed: $($preview.Failure.Exception.Message)"
  Assert-LanCaFixture ($preview.Transcript.Contains("Mode: PREVIEW ONLY") -and $preview.Transcript.Contains("NOT INSTALLED")) "Default invocation did not clearly report a preview of an absent CA."
  Assert-LanCaFixture ($global:LanCaMockState.AddCount -eq 0 -and $global:LanCaMockState.Entries.Count -eq 0) "Default preview wrote a certificate to the mock store."
  Assert-LanCaFixture (($global:LanCaMockState.StoreArguments -join ',') -ceq 'Root|CurrentUser') "Preview did not target only CurrentUser\Root."
  Assert-LanCaFixturePass "default preview reads CurrentUser\Root and makes no trust change"

  Reset-LanCaMockStore
  $applied = Invoke-LanCaFixture $validCa.Path $validCa.Fingerprint -Apply
  Assert-LanCaFixture ($null -eq $applied.Failure) "Explicit Apply failed: $($applied.Failure.Exception.Message)"
  Assert-LanCaFixture ($applied.Transcript.Contains("Mode: APPLY") -and $applied.Transcript.Contains("was added to CurrentUser\Root and verified")) "Apply did not confirm the exact certificate after import."
  Assert-LanCaFixture ($global:LanCaMockState.AddCount -eq 1 -and $global:LanCaMockState.Entries.Count -eq 1) "Explicit Apply did not add exactly one certificate."
  Assert-LanCaFixture ((($global:LanCaMockState.StoreArguments | Select-Object -Unique) -join ',') -ceq 'Root|CurrentUser') "Apply escaped CurrentUser\Root."
  $reapply = Invoke-LanCaFixture $validCa.Path $validCa.Fingerprint -Apply
  Assert-LanCaFixture ($null -eq $reapply.Failure -and $reapply.Transcript.Contains("was already present in CurrentUser\Root and verified")) "Applying an already installed CA was not reported as a successful no-op."
  Assert-LanCaFixture ($global:LanCaMockState.AddCount -eq 1 -and $global:LanCaMockState.Entries.Count -eq 1) "Reapplying the same certificate duplicated it."
  Assert-LanCaFixturePass "explicit Apply adds once, verifies, and treats an existing exact CA as an idempotent success"

  $installedPreview = Invoke-LanCaFixture $validCa.Path $validCa.Fingerprint
  Assert-LanCaFixture ($null -eq $installedPreview.Failure -and $installedPreview.Transcript.Contains("ALREADY INSTALLED")) "Preview did not clearly report an already installed CA."
  Assert-LanCaFixture ($global:LanCaMockState.AddCount -eq 1) "Preview of an installed CA attempted a write."
  Assert-LanCaFixturePass "preview clearly reports an already installed CA without adding it again"

  Reset-LanCaMockStore
  $wrongFingerprint = $validCa.Fingerprint.Substring(0, 63) + $(if ($validCa.Fingerprint.Substring(63, 1) -ceq '0') { '1' } else { '0' })
  $mismatch = Invoke-LanCaFixture $validCa.Path $wrongFingerprint -Apply
  Assert-LanCaFixture ($null -ne $mismatch.Failure -and $mismatch.Transcript.Contains("fingerprint mismatch")) "A mismatched expected fingerprint was not rejected."
  Assert-LanCaFixture ($global:LanCaMockState.StoreArguments.Count -eq 0 -and $global:LanCaMockState.AddCount -eq 0) "Fingerprint mismatch accessed or changed the trust store."
  Assert-LanCaFixturePass "fingerprint mismatch is rejected before opening the trust store"

  Reset-LanCaMockStore
  $nonCa = Invoke-LanCaFixture $leaf.Path $leaf.Fingerprint -Apply
  Assert-LanCaFixture ($null -ne $nonCa.Failure -and $nonCa.Transcript.Contains("certificate is not a CA")) "A non-CA certificate was not rejected."
  Assert-LanCaFixture ($global:LanCaMockState.StoreArguments.Count -eq 0 -and $global:LanCaMockState.AddCount -eq 0) "Non-CA input accessed or changed the trust store."
  Assert-LanCaFixturePass "non-CA certificate is rejected before opening the trust store"

  Reset-LanCaMockStore
  $invalidKeyUsage = Invoke-LanCaFixture $nonSigningCa.Path $nonSigningCa.Fingerprint -Apply
  Assert-LanCaFixture ($null -ne $invalidKeyUsage.Failure -and $invalidKeyUsage.Transcript.Contains("Key Usage does not permit certificate signing")) "A CA without KeyCertSign was not rejected."
  Assert-LanCaFixture ($global:LanCaMockState.StoreArguments.Count -eq 0 -and $global:LanCaMockState.AddCount -eq 0) "A CA without KeyCertSign accessed or changed the trust store."
  Assert-LanCaFixturePass "CA with Key Usage but without KeyCertSign is rejected before opening the trust store"

  foreach ($case in @(
    @{ Name = "expired"; Certificate = $expiredCa; Diagnostic = "has expired" },
    @{ Name = "not-yet-valid"; Certificate = $futureCa; Diagnostic = "not yet valid" }
  )) {
    Reset-LanCaMockStore
    $invalidTime = Invoke-LanCaFixture $case.Certificate.Path $case.Certificate.Fingerprint -Apply
    Assert-LanCaFixture ($null -ne $invalidTime.Failure -and $invalidTime.Transcript.Contains($case.Diagnostic)) "The $($case.Name) certificate was not rejected with its expected validity diagnostic."
    Assert-LanCaFixture ($global:LanCaMockState.StoreArguments.Count -eq 0 -and $global:LanCaMockState.AddCount -eq 0) "The $($case.Name) certificate accessed or changed the trust store."
    Assert-LanCaFixturePass "$($case.Name) CA certificate is rejected before opening the trust store"
  }

  Write-Host "PASS total: $script:passCount LAN CA installer mock checks"
} finally {
  $global:LanCaMockState = $null
  if (Test-Path -LiteralPath $fixtureRoot) { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force }
}
