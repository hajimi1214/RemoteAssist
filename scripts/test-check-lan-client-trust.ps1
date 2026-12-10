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
    [datetime]$NotBefore,
    [datetime]$NotAfter
  )
  if (!$PSBoundParameters.ContainsKey("NotBefore")) { $NotBefore = (Get-Date).AddDays(-1) }
  if (!$PSBoundParameters.ContainsKey("NotAfter")) { $NotAfter = (Get-Date).AddDays(1) }
  $thumbprint = "1234567890ABCDEF1234567890ABCDEF12345678"
  $basicConstraints = [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($IsCa, $false, 0, $true)
  $certificate = [pscustomobject]@{
    Thumbprint = $thumbprint
    Extensions = @($basicConstraints)
    NotBefore = $NotBefore
    NotAfter = $NotAfter
  }
  $trustedRoots = if ($Installed) { @([pscustomobject]@{ Thumbprint = $thumbprint.ToLowerInvariant() }) } else { @() }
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
    [string]$ExpectedFingerprint
  )
  $global:lanTrustMock = $Mock
  $output = @()
  $failure = $null
  try {
    $output = @(& $trustScript -CertificatePath $Path -ExpectedSha256 $ExpectedFingerprint 2>&1)
  } catch {
    $failure = $_.Exception.Message
  }
  [pscustomobject]@{
    Output = (($output | ForEach-Object { [string]$_ }) -join "`n")
    Failure = $failure
    Calls = @($Mock.Calls)
    StorePath = $Mock.StorePath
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
