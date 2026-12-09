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
    [bool]$Installed = $true
  )
  $thumbprint = "1234567890ABCDEF1234567890ABCDEF12345678"
  $basicConstraints = [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($IsCa, $false, 0, $true)
  $certificate = [pscustomobject]@{
    Thumbprint = $thumbprint
    Extensions = @($basicConstraints)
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
  Assert-LanTrustFixture ($installed.Output -match "Current-user trusted-root store: ALREADY INSTALLED") "An installed CA was not reported."
  Assert-LanTrustFixture ($installed.Output -match "does not prove another device trusts the CA or that the LAN is reachable") "Output overclaimed peer trust or LAN reachability."
  Assert-Calls $installed.Calls @("Get-FileHash", "Get-PfxCertificate", "Get-ChildItem") "matching installed CA"
  Assert-NoTrustWrites $installed.Calls
  Write-Host "PASS matching CA fingerprint is reported installed using read-only store inspection"

  $notInstalledMock = New-LanTrustMock -Installed $false
  $notInstalled = Invoke-LanTrustCheck $notInstalledMock $temporaryCertificatePath $fingerprint.ToLowerInvariant()
  Assert-LanTrustFixture ($null -eq $notInstalled.Failure) "Matching uninstalled CA was rejected: $($notInstalled.Failure)"
  Assert-LanTrustFixture ($notInstalled.Output -match "Current-user trusted-root store: NOT INSTALLED") "An uninstalled CA was not reported."
  Assert-LanTrustFixture ($notInstalled.Output -match "Import the public CA manually") "An uninstalled CA did not direct the user to manual import."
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
