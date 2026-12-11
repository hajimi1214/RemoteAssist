$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$trustScript = Join-Path $PSScriptRoot "check-lan-client-trust.ps1"
if (!(Test-Path -LiteralPath $trustScript -PathType Leaf)) {
  throw "LAN client trust checker is missing: $trustScript"
}

$previousGlobalTrustMock = Get-Variable -Name lanTrustMock -Scope Global -ErrorAction SilentlyContinue
$global:lanTrustMock = $null

function Add-LanTrustMockCall([string]$Name) {
  [void]$global:lanTrustMock.Calls.Add($Name)
}

function Get-FileHash {
  [CmdletBinding()]
  param([string]$LiteralPath, [string]$Algorithm)
  Add-LanTrustMockCall "Get-FileHash"
  if ($global:lanTrustMock.FailCommand -ceq "Get-FileHash") { throw "synthetic file hash failure" }
  [pscustomobject]@{ Algorithm = $Algorithm; Hash = $global:lanTrustMock.FileHash }
}

function Get-PfxCertificate {
  [CmdletBinding()]
  param([string]$FilePath)
  Add-LanTrustMockCall "Get-PfxCertificate"
  if ($global:lanTrustMock.FailCommand -ceq "Get-PfxCertificate") { throw "synthetic certificate parse failure" }
  $global:lanTrustMock.Certificate
}

function Get-ChildItem {
  [CmdletBinding()]
  param([string]$LiteralPath, [string]$Path)
  Add-LanTrustMockCall "Get-ChildItem"
  $storePath = if ($LiteralPath) { $LiteralPath } else { $Path }
  $global:lanTrustMock.StorePath = $storePath
  if ($global:lanTrustMock.FailCommand -ceq "Get-ChildItem") { throw "synthetic certificate store query failure" }
  $global:lanTrustMock.TrustedRoots
}

function Invoke-LanTrustMutation([string]$Name) {
  Add-LanTrustMockCall $Name
  throw "Unexpected certificate trust write command '$Name' was called."
}
function Import-Certificate { Invoke-LanTrustMutation "Import-Certificate" }
function Import-PfxCertificate { Invoke-LanTrustMutation "Import-PfxCertificate" }
function Remove-Item { Invoke-LanTrustMutation "Remove-Item" }
function New-Item { Invoke-LanTrustMutation "New-Item" }
function Set-Item { Invoke-LanTrustMutation "Set-Item" }
function Set-ItemProperty { Invoke-LanTrustMutation "Set-ItemProperty" }
function Remove-ItemProperty { Invoke-LanTrustMutation "Remove-ItemProperty" }
function New-ItemProperty { Invoke-LanTrustMutation "New-ItemProperty" }

function New-LanTrustMock {
  param(
    [bool]$IsCa = $true,
    [bool]$Installed = $true,
    [switch]$SameThumbprintDifferentDer,
    [switch]$WithKeyUsage,
    [datetime]$NotBefore,
    [datetime]$NotAfter
  )
  if (!$PSBoundParameters.ContainsKey("NotBefore")) { $NotBefore = (Get-Date).AddDays(-1) }
  if (!$PSBoundParameters.ContainsKey("NotAfter")) { $NotAfter = (Get-Date).AddDays(1) }
  $thumbprint = "1234567890ABCDEF1234567890ABCDEF12345678"
  $certificateRawData = [byte[]](0x30, 0x03, 0x02, 0x01, 0x01)
  $trustedRootRawData = $certificateRawData
  if ($SameThumbprintDifferentDer) { $trustedRootRawData = [byte[]](0x30, 0x03, 0x02, 0x01, 0x02) }
  $basicConstraints = [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($IsCa, $false, 0, $true)
  $extensions = @($basicConstraints)
  if ($WithKeyUsage) {
    $extensions += [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
      [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature,
      $true
    )
  }
  $certificate = [pscustomobject]@{
    Thumbprint = $thumbprint
    RawData = $certificateRawData
    Extensions = $extensions
    NotBefore = $NotBefore
    NotAfter = $NotAfter
  }
  $trustedRoots = if ($Installed) { @([pscustomobject]@{ Thumbprint = $thumbprint.ToLowerInvariant(); RawData = $trustedRootRawData }) } else { @() }
  return @{
    Calls = [System.Collections.Generic.List[string]]::new()
    FileHash = ("AB" * 32)
    Certificate = $certificate
    TrustedRoots = $trustedRoots
    StorePath = ""
    FailCommand = ""
  }
}

function Invoke-LanTrustCheck {
  param(
    [hashtable]$Mock,
    [string]$Path,
    [string]$ExpectedFingerprint,
    [switch]$Json
  )
  $global:lanTrustMock = $Mock
  $captured = [System.Collections.Generic.List[object]]::new()
  $failure = $null
  $arguments = @{ CertificatePath = $Path; ExpectedSha256 = $ExpectedFingerprint }
  if ($Json) { $arguments.Json = $true }
  try {
    & $trustScript @arguments 2>&1 | ForEach-Object { [void]$captured.Add($_) }
  } catch {
    $failure = $_.Exception.Message
  }
  $output = (($captured | ForEach-Object { [string]$_ }) -join "`n")
  $jsonDocument = $null
  if ($Json -and $output) {
    try { $jsonDocument = $output | ConvertFrom-Json -ErrorAction Stop } catch { }
  }
  [pscustomobject]@{
    Output = $output
    Failure = $failure
    Calls = @($Mock.Calls)
    StorePath = $Mock.StorePath
    JsonDocument = $jsonDocument
  }
}

function Assert-LanTrustFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Assert-NoTrustWrites([string[]]$Calls) {
  $writes = @($Calls | Where-Object { $_ -match '^(Import|Remove|New|Set)-' })
  if ($writes.Count) { throw "Read-only CA trust check called a certificate/store write command: $($writes -join ', ')." }
}

function Assert-Calls([string[]]$Actual, [string[]]$Expected, [string]$CaseName) {
  if (($Actual -join ",") -cne ($Expected -join ",")) {
    throw "Unexpected mocked command sequence for $CaseName. Expected '$($Expected -join ', ')'; got '$($Actual -join ', ')' ."
  }
}

$temporaryCertificatePath = [System.IO.Path]::GetTempFileName()
$fingerprint = "AB" * 32
$chunks = @()
for ($index = 0; $index -lt $fingerprint.Length; $index += 2) {
  $chunks += $fingerprint.Substring($index, 2)
}
$separatedFingerprint = $chunks -join " : "

try {
  $tokens = $null
  $parseErrors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($trustScript, [ref]$tokens, [ref]$parseErrors)
  Assert-LanTrustFixture ($parseErrors.Count -eq 0) "The LAN client trust checker has PowerShell parse errors."
  $forbidden = '^(Import-Certificate|Import-PfxCertificate|Remove-Item|New-Item|Set-Item|Set-ItemProperty|Remove-ItemProperty|New-ItemProperty|certutil(\.exe)?)$'
  $writeCommands = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true) |
    ForEach-Object { $_.GetCommandName() } | Where-Object { $_ -match $forbidden })
  Assert-LanTrustFixture ($writeCommands.Count -eq 0) "The LAN client trust checker contains a certificate-store mutation command: $($writeCommands -join ', ')."
  Write-Host "PASS trust checker parses and contains no certificate-store mutation commands"

  $installedMock = New-LanTrustMock -Installed $true
  $installed = Invoke-LanTrustCheck $installedMock $temporaryCertificatePath $separatedFingerprint
  Assert-LanTrustFixture ($null -eq $installed.Failure) "Matching trusted CA was rejected: $($installed.Failure)"
  Assert-LanTrustFixture ($installedMock.StorePath -ceq "Cert:\CurrentUser\Root") "Trust check queried a store other than CurrentUser\Root."
  Assert-LanTrustFixture ($installed.Output -match "Expected SHA-256 fingerprint: MATCH") "A matching fingerprint was not reported."
  Assert-LanTrustFixture ($installed.Output -match "Certificate is a CA: YES") "CA Basic Constraints was not reported."
  $expectedNotAfter = $installedMock.Certificate.NotAfter.ToString("yyyy-MM-dd HH:mm:ss", [System.Globalization.CultureInfo]::InvariantCulture)
  Assert-LanTrustFixture ($installed.Output -match "NotAfter" -and $installed.Output.Contains($expectedNotAfter)) "A valid CA's NotAfter date was not reported in invariant format."
  Assert-LanTrustFixture ($installed.Output -match "Certificate time remaining: \d+ days \d+ hours") "A valid CA's remaining lifetime was not reported."
  Assert-LanTrustFixture ($installed.Output -match "WARNING: The LAN CA expires within 48 hours.*Regenerate the certificate and redistribute the public CA") "A CA expiring within 48 hours did not warn the user to regenerate and redistribute it."
  Assert-LanTrustFixture ($installed.Output -match "Current-user trusted-root store: ALREADY INSTALLED") "An installed CA was not reported."
  Assert-LanTrustFixture ($installed.Output -match "does not prove another device trusts the CA or that the LAN is reachable") "Output overclaimed peer trust or LAN reachability."
  Assert-Calls $installed.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "matching installed CA"
  Assert-NoTrustWrites $installed.Calls
  Write-Host "PASS valid matching CA reports NotAfter and continues read-only store inspection"

  $nearExpiryMock = New-LanTrustMock -NotAfter (Get-Date).AddHours(47)
  $nearExpiry = Invoke-LanTrustCheck $nearExpiryMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($null -eq $nearExpiry.Failure) "A valid CA within the 48-hour warning window was rejected: $($nearExpiry.Failure)"
  Assert-LanTrustFixture ($nearExpiry.Output -match "Certificate time remaining: \d+ days \d+ hours" -and $nearExpiry.Output -match "WARNING: The LAN CA expires within 48 hours") "A valid CA with less than 48 hours remaining did not report the countdown and warning."
  Assert-Calls $nearExpiry.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "valid CA within warning window"
  Assert-NoTrustWrites $nearExpiry.Calls
  Write-Host "PASS valid CA under 48 hours reports remaining time and renewal warning"

  $over48HoursMock = New-LanTrustMock -NotAfter (Get-Date).AddHours(49)
  $over48Hours = Invoke-LanTrustCheck $over48HoursMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($null -eq $over48Hours.Failure) "A valid CA with more than 48 hours remaining was rejected: $($over48Hours.Failure)"
  Assert-LanTrustFixture ($over48Hours.Output -match "Certificate time remaining: \d+ days \d+ hours") "A valid CA with more than 48 hours remaining did not report its lifetime."
  Assert-LanTrustFixture ($over48Hours.Output -notmatch "WARNING: The LAN CA expires within 48 hours") "A CA with more than 48 hours remaining received an incorrect imminent-expiry warning."
  Assert-Calls $over48Hours.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "valid CA over warning window"
  Assert-NoTrustWrites $over48Hours.Calls
  Write-Host "PASS valid CA over 48 hours reports remaining time without renewal warning"

  $now = Get-Date
  $expiredMock = New-LanTrustMock -NotBefore $now.AddDays(-10) -NotAfter $now.AddDays(-1)
  $expired = Invoke-LanTrustCheck $expiredMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($expired.Failure -match "(?i)expir") "An expired matching CA was not rejected clearly."
  Assert-Calls $expired.Calls @("Get-FileHash", "Get-PfxCertificate") "expired matching CA"
  Assert-LanTrustFixture ([string]::IsNullOrEmpty($expired.StorePath)) "An expired CA reached the current-user trust store."
  Assert-NoTrustWrites $expired.Calls
  Write-Host "PASS expired matching CA fails before trust-store access"

  $notYetValidMock = New-LanTrustMock -NotBefore $now.AddDays(1) -NotAfter $now.AddDays(10)
  $notYetValid = Invoke-LanTrustCheck $notYetValidMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($notYetValid.Failure -match "(?i)(not yet valid|not valid yet|before it is valid)") "A not-yet-valid matching CA was not rejected clearly."
  Assert-Calls $notYetValid.Calls @("Get-FileHash", "Get-PfxCertificate") "not-yet-valid matching CA"
  Assert-LanTrustFixture ([string]::IsNullOrEmpty($notYetValid.StorePath)) "A not-yet-valid CA reached the current-user trust store."
  Assert-NoTrustWrites $notYetValid.Calls
  Write-Host "PASS not-yet-valid matching CA fails before trust-store access"

  $notInstalledMock = New-LanTrustMock -Installed $false
  $notInstalled = Invoke-LanTrustCheck $notInstalledMock $temporaryCertificatePath $fingerprint.ToLowerInvariant()
  Assert-LanTrustFixture ($null -eq $notInstalled.Failure) "Matching uninstalled CA was rejected: $($notInstalled.Failure)"
  Assert-LanTrustFixture ($notInstalled.Output -match "Current-user trusted-root store: NOT INSTALLED") "An uninstalled CA was not reported."
  Assert-LanTrustFixture ($notInstalled.Output -match "Import the public CA manually") "An uninstalled CA did not direct the user to manual import."
  Assert-LanTrustFixture ($notInstalled.Output -match "WARNING: The LAN CA expires within 48 hours") "A valid uninstalled CA near expiry did not preserve the renewal warning."
  Assert-Calls $notInstalled.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "matching uninstalled CA"
  Assert-NoTrustWrites $notInstalled.Calls
  Write-Host "PASS matching uninstalled CA is reported with manual-import guidance and no import attempt"

  $mismatchMock = New-LanTrustMock
  $mismatch = Invoke-LanTrustCheck $mismatchMock $temporaryCertificatePath (("CD" * 32))
  Assert-LanTrustFixture ($mismatch.Failure -match "fingerprint mismatch") "A SHA-256 mismatch was not rejected."
  Assert-Calls $mismatch.Calls @("Get-FileHash") "fingerprint mismatch"
  Assert-NoTrustWrites $mismatch.Calls
  Write-Host "PASS fingerprint mismatch fails before certificate parsing or trust-store access"

  $invalidFingerprintMock = New-LanTrustMock
  $invalidFingerprint = Invoke-LanTrustCheck $invalidFingerprintMock $temporaryCertificatePath (("A" * 63) + "Z")
  Assert-LanTrustFixture ($invalidFingerprint.Failure -match "ExpectedSha256") "Malformed expected fingerprint was not rejected explicitly."
  Assert-LanTrustFixture ($invalidFingerprint.Calls.Count -eq 0) "Malformed expected fingerprint reached certificate or store reads."
  Write-Host "PASS malformed expected fingerprint fails before any certificate/store reads"

  $parseFailureMock = New-LanTrustMock
  $parseFailureMock.FailCommand = "Get-PfxCertificate"
  $parseFailure = Invoke-LanTrustCheck $parseFailureMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($parseFailure.Failure -match "could not be parsed") "Certificate parsing failure was not classified."
  Assert-Calls $parseFailure.Calls @("Get-FileHash", "Get-PfxCertificate") "certificate parse failure"
  Assert-NoTrustWrites $parseFailure.Calls
  Write-Host "PASS certificate parse failure stops before trust-store access"

  $nonCaMock = New-LanTrustMock -IsCa $false
  $nonCa = Invoke-LanTrustCheck $nonCaMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($nonCa.Failure -match "does not contain a CA Basic Constraints") "A non-CA certificate was accepted."
  Assert-Calls $nonCa.Calls @("Get-FileHash", "Get-PfxCertificate") "non-CA certificate"
  Assert-NoTrustWrites $nonCa.Calls
  Write-Host "PASS certificate without CA Basic Constraints fails before trust-store access"

  $storeFailureMock = New-LanTrustMock
  $storeFailureMock.FailCommand = "Get-ChildItem"
  $storeFailure = Invoke-LanTrustCheck $storeFailureMock $temporaryCertificatePath $fingerprint
  Assert-LanTrustFixture ($storeFailure.Failure -match "Could not read the current user's trusted-root certificate store") "Certificate store read failure was not classified."
  Assert-Calls $storeFailure.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "certificate store read failure"
  Assert-NoTrustWrites $storeFailure.Calls
  Write-Host "PASS certificate store query failure is reported without trust changes"

  $missingPathMock = New-LanTrustMock
  $missingPath = Invoke-LanTrustCheck $missingPathMock ($temporaryCertificatePath + ".missing") $fingerprint
  Assert-LanTrustFixture ($missingPath.Failure -match "certificate file was not found") "A missing CA file was not rejected before hashing."
  Assert-LanTrustFixture ($missingPath.Calls.Count -eq 0) "Missing certificate file reached mocked certificate/store operations."
  Write-Host "PASS missing certificate file is reported before fingerprint or store checks"

  $jsonHealthyMock = New-LanTrustMock -Installed $true -NotAfter (Get-Date).AddHours(72)
  $jsonHealthy = Invoke-LanTrustCheck $jsonHealthyMock $temporaryCertificatePath $fingerprint -Json
  $jsonHealthyDocument = $jsonHealthy.JsonDocument
  Assert-LanTrustFixture ($null -eq $jsonHealthy.Failure -and $null -ne $jsonHealthyDocument) "A matching valid CA did not return one parseable JSON document: $($jsonHealthy.Output); failure=$($jsonHealthy.Failure)"
  Assert-LanTrustFixture ($jsonHealthyDocument.status -ceq "OK" -and $jsonHealthyDocument.healthy -eq $true -and $jsonHealthyDocument.fingerprintMatched -eq $true -and $jsonHealthyDocument.isCa -eq $true) "Healthy JSON omitted or misreported status, fingerprint, or CA identity. Output=$($jsonHealthy.Output)"
  $validUtcTimes = $jsonHealthyDocument.notBeforeUtc -is [datetime] -and $jsonHealthyDocument.notAfterUtc -is [datetime] -and $jsonHealthyDocument.notBeforeUtc.Kind -eq [DateTimeKind]::Utc -and $jsonHealthyDocument.notAfterUtc.Kind -eq [DateTimeKind]::Utc
  $validRemaining = [long]$jsonHealthyDocument.remainingSeconds -ge (71 * 3600) -and [long]$jsonHealthyDocument.remainingSeconds -le (73 * 3600)
  Assert-LanTrustFixture ($validUtcTimes -and $validRemaining -and $jsonHealthyDocument.expiringSoon -eq $false) "Healthy JSON omitted UTC validity/remaining-time fields or reported the wrong expiry boundary. UTC=$validUtcTimes; seconds=$($jsonHealthyDocument.remainingSeconds); remaining=$validRemaining; soon=$($jsonHealthyDocument.expiringSoon). Output=$($jsonHealthy.Output)"
  Assert-LanTrustFixture ($jsonHealthyDocument.trustedInCurrentUserRoot -eq $true -and $null -eq $jsonHealthyDocument.warning -and $null -eq $jsonHealthyDocument.error) "Healthy JSON misreported current-user trust or warning/error fields. Output=$($jsonHealthy.Output)"
  Assert-Calls $jsonHealthy.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "healthy JSON CA"
  Assert-NoTrustWrites $jsonHealthy.Calls
  Write-Host "PASS -Json reports matching CA fingerprint, UTC validity, remaining time and trusted-root state"

  $jsonNonSigningCaMock = New-LanTrustMock -Installed $true -WithKeyUsage
  $jsonNonSigningCa = Invoke-LanTrustCheck $jsonNonSigningCaMock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ($null -ne $jsonNonSigningCa.Failure -and $null -ne $jsonNonSigningCa.JsonDocument -and
    $jsonNonSigningCa.JsonDocument.status -ceq "ERROR" -and $jsonNonSigningCa.JsonDocument.healthy -eq $false -and
    $jsonNonSigningCa.JsonDocument.error -ceq "The CA certificate Key Usage does not permit certificate signing.") "A CA without KeyCertSign did not return the fixed ERROR JSON result. Output=$($jsonNonSigningCa.Output); failure=$($jsonNonSigningCa.Failure)"
  Assert-LanTrustFixture ([string]::IsNullOrEmpty($jsonNonSigningCa.StorePath)) "A CA without KeyCertSign reached the current-user trust store."
  Assert-Calls $jsonNonSigningCa.Calls @("Get-FileHash", "Get-PfxCertificate") "JSON CA without KeyCertSign"
  Assert-NoTrustWrites $jsonNonSigningCa.Calls
  Write-Host "PASS -Json rejects a CA without KeyCertSign before trust-store access"

  $sameThumbprintDifferentDerMock = New-LanTrustMock -Installed $true -SameThumbprintDifferentDer
  $sameThumbprintDifferentDer = Invoke-LanTrustCheck $sameThumbprintDifferentDerMock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ([string]::Equals($sameThumbprintDifferentDerMock.Certificate.Thumbprint, $sameThumbprintDifferentDerMock.TrustedRoots[0].Thumbprint, [System.StringComparison]::OrdinalIgnoreCase)) "The DER mismatch fixture must retain the same thumbprint on both certificates."
  Assert-LanTrustFixture ($null -eq $sameThumbprintDifferentDer.Failure -and $null -ne $sameThumbprintDifferentDer.JsonDocument -and $sameThumbprintDifferentDer.JsonDocument.status -ceq "WARNING" -and $sameThumbprintDifferentDer.JsonDocument.trustedInCurrentUserRoot -eq $false) "A different DER certificate with the same thumbprint was incorrectly reported as trusted. Output=$($sameThumbprintDifferentDer.Output)"
  Assert-Calls $sameThumbprintDifferentDer.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "same-thumbprint different DER JSON CA"
  Assert-NoTrustWrites $sameThumbprintDifferentDer.Calls
  Write-Host "PASS -Json rejects same-thumbprint certificate with different DER while remaining read-only"

  $jsonNearExpiryMock = New-LanTrustMock -Installed $true -NotAfter (Get-Date).AddHours(47)
  $jsonNearExpiry = Invoke-LanTrustCheck $jsonNearExpiryMock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ($null -eq $jsonNearExpiry.Failure -and $null -ne $jsonNearExpiry.JsonDocument -and $jsonNearExpiry.JsonDocument.status -ceq "WARNING" -and $jsonNearExpiry.JsonDocument.healthy -eq $true -and $jsonNearExpiry.JsonDocument.expiringSoon -eq $true -and $jsonNearExpiry.JsonDocument.warning -match "48 hours") "A valid CA within 48 hours did not return a healthy expiry warning JSON result. Output=$($jsonNearExpiry.Output)"
  Assert-NoTrustWrites $jsonNearExpiry.Calls
  Write-Host "PASS -Json reports a healthy warning for a valid CA with 47 hours remaining"

  $jsonOver48Mock = New-LanTrustMock -Installed $true -NotAfter (Get-Date).AddHours(49)
  $jsonOver48 = Invoke-LanTrustCheck $jsonOver48Mock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ($null -eq $jsonOver48.Failure -and $null -ne $jsonOver48.JsonDocument -and $jsonOver48.JsonDocument.status -ceq "OK" -and $jsonOver48.JsonDocument.expiringSoon -eq $false -and $null -eq $jsonOver48.JsonDocument.warning) "A CA with more than 48 hours remaining received an incorrect JSON warning. Output=$($jsonOver48.Output)"
  Assert-NoTrustWrites $jsonOver48.Calls
  Write-Host "PASS -Json does not warn when a valid CA has more than 48 hours remaining"

  $jsonNotInstalledMock = New-LanTrustMock -Installed $false -NotAfter (Get-Date).AddDays(3)
  $jsonNotInstalled = Invoke-LanTrustCheck $jsonNotInstalledMock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ($null -eq $jsonNotInstalled.Failure -and $null -ne $jsonNotInstalled.JsonDocument -and $jsonNotInstalled.JsonDocument.status -ceq "WARNING" -and $jsonNotInstalled.JsonDocument.healthy -eq $true -and $jsonNotInstalled.JsonDocument.trustedInCurrentUserRoot -eq $false -and $jsonNotInstalled.JsonDocument.warning -match "not installed") "A valid uninstalled CA must remain healthy but return WARNING with actionable manual-import guidance. Output=$($jsonNotInstalled.Output)"
  Assert-Calls $jsonNotInstalled.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "uninstalled JSON CA"
  Assert-NoTrustWrites $jsonNotInstalled.Calls
  Write-Host "PASS -Json keeps an uninstalled but valid CA healthy and directs manual import"

  $jsonNonCaMock = New-LanTrustMock -IsCa $false
  $jsonNonCa = Invoke-LanTrustCheck $jsonNonCaMock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ($null -ne $jsonNonCa.Failure -and $null -ne $jsonNonCa.JsonDocument -and $jsonNonCa.JsonDocument.status -ceq "ERROR" -and $jsonNonCa.JsonDocument.healthy -eq $false -and $jsonNonCa.JsonDocument.fingerprintMatched -eq $true -and $jsonNonCa.JsonDocument.isCa -eq $false) "Non-CA input did not report its known failing state in JSON. Output=$($jsonNonCa.Output)"
  Assert-LanTrustFixture ($null -eq $jsonNonCa.JsonDocument.notBeforeUtc -and $null -eq $jsonNonCa.JsonDocument.notAfterUtc -and $null -eq $jsonNonCa.JsonDocument.remainingSeconds -and $null -eq $jsonNonCa.JsonDocument.trustedInCurrentUserRoot) "Non-CA JSON fabricated validity, remaining-time, or trust fields that were never checked. Output=$($jsonNonCa.Output)"
  Assert-Calls $jsonNonCa.Calls @("Get-FileHash", "Get-PfxCertificate") "JSON non-CA input"
  Assert-NoTrustWrites $jsonNonCa.Calls
  Write-Host "PASS non-CA ERROR JSON keeps validity and trust fields unknown and skips store access"

  $jsonMismatchMock = New-LanTrustMock
  $jsonMismatch = Invoke-LanTrustCheck $jsonMismatchMock $temporaryCertificatePath ("CD" * 32) -Json
  Assert-LanTrustFixture ($null -ne $jsonMismatch.Failure -and $null -ne $jsonMismatch.JsonDocument -and $jsonMismatch.JsonDocument.status -ceq "ERROR" -and $jsonMismatch.JsonDocument.healthy -eq $false -and $jsonMismatch.JsonDocument.fingerprintMatched -eq $false -and $null -eq $jsonMismatch.JsonDocument.trustedInCurrentUserRoot) "Fingerprint mismatch did not return a failing ERROR JSON document with unknown store state. Output=$($jsonMismatch.Output); failure=$($jsonMismatch.Failure)"
  Assert-Calls $jsonMismatch.Calls @("Get-FileHash") "JSON fingerprint mismatch"
  Assert-NoTrustWrites $jsonMismatch.Calls
  Write-Host "PASS fingerprint mismatch emits ERROR JSON before any certificate/store trust inspection"

  $jsonExpiredMock = New-LanTrustMock -NotBefore (Get-Date).AddDays(-10) -NotAfter (Get-Date).AddDays(-1)
  $jsonExpired = Invoke-LanTrustCheck $jsonExpiredMock $temporaryCertificatePath $fingerprint -Json
  Assert-LanTrustFixture ($null -ne $jsonExpired.Failure -and $null -ne $jsonExpired.JsonDocument -and $jsonExpired.JsonDocument.status -ceq "ERROR" -and $jsonExpired.JsonDocument.healthy -eq $false -and $jsonExpired.JsonDocument.fingerprintMatched -eq $true -and $jsonExpired.JsonDocument.isCa -eq $true -and $jsonExpired.JsonDocument.remainingSeconds -eq 0 -and $null -eq $jsonExpired.JsonDocument.trustedInCurrentUserRoot) "Expired CA did not return a failing ERROR JSON document with known certificate state and unknown store state. Output=$($jsonExpired.Output); failure=$($jsonExpired.Failure)"
  Assert-Calls $jsonExpired.Calls @("Get-FileHash", "Get-PfxCertificate") "JSON expired CA"
  Assert-NoTrustWrites $jsonExpired.Calls
  Write-Host "PASS expired CA emits ERROR JSON before trust-store access"
} finally {
  if (Test-Path -LiteralPath $temporaryCertificatePath -PathType Leaf) {
    [System.IO.File]::Delete($temporaryCertificatePath)
  }
  if ($null -ne $previousGlobalTrustMock) {
    $global:lanTrustMock = $previousGlobalTrustMock.Value
  } else {
    Remove-Variable -Name lanTrustMock -Scope Global -Force -ErrorAction SilentlyContinue
  }
}
