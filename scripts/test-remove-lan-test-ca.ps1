$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "remove-lan-test-ca.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "LAN test CA removal script is missing." }
$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-remove-lan-ca-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScript = Join-Path $fixtureRoot "remove-lan-test-ca.ps1"
$global:lanRemovalMock = $null

function Assert-LanRemovalFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function New-LanFixtureStore {
  param([string]$StoreName, [string]$StoreLocation)
  if ($StoreName -cne "Root" -or $StoreLocation -cne "CurrentUser") { throw "Fixture blocked out-of-scope store access." }
  $store = [pscustomobject]@{}
  Add-Member -InputObject $store -MemberType ScriptMethod -Name Open -Value {
    param($Flags)
    if (([int]$Flags -band [int][System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite) -ne 0) {
      [void]$global:lanRemovalMock.Calls.Add("OpenWrite")
      $global:lanRemovalMock.WriteOpenCount++
      if ($global:lanRemovalMock.FailWriteOpen) { throw "synthetic store write failure" }
    } else {
      [void]$global:lanRemovalMock.Calls.Add("OpenRead")
      $global:lanRemovalMock.ReadOpenCount++
      if ($global:lanRemovalMock.FailRead) { throw "synthetic store read failure" }
    }
  }
  Add-Member -InputObject $store -MemberType ScriptProperty -Name Certificates -Value {
    $copies = @()
    foreach ($certificate in $global:lanRemovalMock.Certificates) {
      $copies += [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]]$certificate.RawData)
    }
    return ,$copies
  }
  Add-Member -InputObject $store -MemberType ScriptMethod -Name Remove -Value {
    param([System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate)
    [void]$global:lanRemovalMock.Calls.Add("Remove")
    $global:lanRemovalMock.RemoveCount++
    if ($global:lanRemovalMock.FailRemove) { throw "synthetic store remove failure" }
    $target = [Convert]::ToBase64String($Certificate.RawData)
    $remaining = @()
    $removed = $false
    foreach ($stored in $global:lanRemovalMock.Certificates) {
      if (!$removed -and [Convert]::ToBase64String($stored.RawData) -ceq $target) { $removed = $true }
      else { $remaining += $stored }
    }
    if (!$removed) { throw "synthetic exact certificate was absent" }
    $global:lanRemovalMock.Certificates = $remaining
  }
  foreach ($method in @("Close", "Dispose")) { Add-Member -InputObject $store -MemberType ScriptMethod -Name $method -Value { } -Force }
  return $store
}

function New-LanRemovalMock([switch]$DuplicateTarget, [switch]$NoTarget, [switch]$FailRead, [switch]$FailWriteOpen, [switch]$FailRemove) {
  $rsa = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=RemoteAssist synthetic LAN CA", $rsa,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
  $request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign, $true
  ))
  $certificateWithKey = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddDays(30))
  $target = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($certificateWithKey.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  $certificateWithKey.Dispose(); $request = $null; $rsa.Dispose()

  $otherRsa = [System.Security.Cryptography.RSA]::Create(2048)
  $otherRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=RemoteAssist unrelated synthetic CA", $otherRsa,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $otherRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
  $otherWithKey = $otherRequest.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddDays(30))
  $other = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($otherWithKey.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  $otherWithKey.Dispose(); $otherRequest = $null; $otherRsa.Dispose()

  $certificates = if ($NoTarget) { @($other) } elseif ($DuplicateTarget) { @($target, [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]]$target.RawData), $other) } else { @($target, $other) }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $fingerprint = [System.BitConverter]::ToString($sha.ComputeHash($target.RawData)).Replace("-", "").ToLowerInvariant() } finally { $sha.Dispose() }
  return @{
    Target = $target; Other = $other; Certificates = $certificates; Fingerprint = $fingerprint
    Calls = [System.Collections.Generic.List[string]]::new(); ReadOpenCount = 0; WriteOpenCount = 0; RemoveCount = 0
    FailRead = [bool]$FailRead; FailWriteOpen = [bool]$FailWriteOpen; FailRemove = [bool]$FailRemove
  }
}

function Invoke-LanRemovalFixture([hashtable]$Mock, [string]$Fingerprint, [switch]$Apply) {
  $global:lanRemovalMock = $Mock
  $parameters = @{ ExpectedSha256 = $Fingerprint }
  if ($Apply) { $parameters.Apply = $true }
  $output = @(); $failure = $null
  try { $output = @(& $fixtureScript @parameters 2>&1) } catch { $failure = $_.Exception.Message }
  [pscustomobject]@{ Output = (($output | ForEach-Object { [string]$_ }) -join "`n"); Failure = $failure; Calls = @($Mock.Calls) }
}

function Assert-NoSensitiveFixtureOutput([string]$Text) {
  Assert-LanRemovalFixture (!$Text.Contains("RemoteAssist synthetic LAN CA")) "Certificate subject was leaked in operator output."
  Assert-LanRemovalFixture (!$Text.Contains("synthetic store")) "Raw store error details were leaked."
}

try {
  $sourceText = [System.IO.File]::ReadAllText($sourceScript)
  $tokens = $null; $errors = $null
  $null = [System.Management.Automation.Language.Parser]::ParseInput($sourceText, [ref]$tokens, [ref]$errors)
  Assert-LanRemovalFixture ($errors.Count -eq 0) "Production CA removal script has PowerShell parse errors."
  Assert-LanRemovalFixture (([regex]::Matches($sourceText, '\[System\.Security\.Cryptography\.X509Certificates\.X509Store\]::new\(')).Count -eq 2) "Expected two X509Store boundaries for the isolated fixture."
  Assert-LanRemovalFixture ($sourceText.Contains("StoreName]::Root") -and $sourceText.Contains("StoreLocation]::CurrentUser")) "Production store scope must remain CurrentUser\Root."
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  $storeConstructorPattern = '\[System\.Security\.Cryptography\.X509Certificates\.X509Store\]::new\(\s*\[System\.Security\.Cryptography\.X509Certificates\.StoreName\]::Root,\s*\[System\.Security\.Cryptography\.X509Certificates\.StoreLocation\]::CurrentUser\s*\)'
  $isolatedText = [regex]::Replace($sourceText, $storeConstructorPattern, 'New-LanFixtureStore -StoreName Root -StoreLocation CurrentUser')
  [System.IO.File]::WriteAllText($fixtureScript, $isolatedText, [System.Text.UTF8Encoding]::new($false))
  $fixtureTokens = $null; $fixtureErrors = $null
  $null = [System.Management.Automation.Language.Parser]::ParseFile($fixtureScript, [ref]$fixtureTokens, [ref]$fixtureErrors)
  Assert-LanRemovalFixture ($fixtureErrors.Count -eq 0) "Isolated test copy has PowerShell parse errors."

  $previewMock = New-LanRemovalMock
  $preview = Invoke-LanRemovalFixture $previewMock (($previewMock.Fingerprint -replace '(.{2})', '$1:'))
  Assert-LanRemovalFixture ($null -eq $preview.Failure) "Preview failed: $($preview.Failure)"
  Assert-LanRemovalFixture ($preview.Output -match "PREVIEW ONLY" -and $preview.Output.Contains($previewMock.Fingerprint)) "Preview omitted its mode or exact SHA-256 target."
  Assert-LanRemovalFixture ($previewMock.WriteOpenCount -eq 0 -and $previewMock.RemoveCount -eq 0 -and $previewMock.Certificates.Count -eq 2) "Preview touched the mock store for writing."
  Assert-NoSensitiveFixtureOutput $preview.Output
  Write-Host "PASS preview is read-only and identifies only the exact fingerprint"

  $applyMock = New-LanRemovalMock
  $apply = Invoke-LanRemovalFixture $applyMock $applyMock.Fingerprint -Apply
  Assert-LanRemovalFixture ($null -eq $apply.Failure) "Apply failed: $($apply.Failure)"
  Assert-LanRemovalFixture ($applyMock.RemoveCount -eq 1 -and $applyMock.Certificates.Count -eq 1) "Apply did not remove exactly one certificate."
  $remaining = [System.BitConverter]::ToString(([System.Security.Cryptography.SHA256]::Create()).ComputeHash($applyMock.Certificates[0].RawData)).Replace("-", "").ToLowerInvariant()
  Assert-LanRemovalFixture ($remaining -cne $applyMock.Fingerprint) "Apply removed the wrong certificate or retained the target."
  Assert-LanRemovalFixture ($apply.Output -match "verified absent") "Apply did not verify removal."
  Assert-NoSensitiveFixtureOutput $apply.Output
  Write-Host "PASS Apply removes the exact SHA-256 match and preserves unrelated trust"

  foreach ($case in @(
    @{ Name = "malformed fingerprint"; Mock = (New-LanRemovalMock); Fingerprint = (("A" * 63) + "Z"); Apply = $true; Error = "ExpectedSha256" },
    @{ Name = "no match"; Mock = (New-LanRemovalMock -NoTarget); Fingerprint = $null; Apply = $true; Error = "No current-user trusted-root certificate matches" },
    @{ Name = "duplicate match"; Mock = (New-LanRemovalMock -DuplicateTarget); Fingerprint = $null; Apply = $true; Error = "More than one current-user trusted-root certificate matches" },
    @{ Name = "store read failure"; Mock = (New-LanRemovalMock -FailRead); Fingerprint = $null; Apply = $true; Error = "Could not read the current user's trusted-root certificate store" },
    @{ Name = "store write failure"; Mock = (New-LanRemovalMock -FailWriteOpen); Fingerprint = $null; Apply = $true; Error = "Could not remove the exact matching certificate" },
    @{ Name = "remove failure"; Mock = (New-LanRemovalMock -FailRemove); Fingerprint = $null; Apply = $true; Error = "Could not remove the exact matching certificate" }
  )) {
    if (!$case.Fingerprint) { $case.Fingerprint = $case.Mock.Fingerprint }
    $result = Invoke-LanRemovalFixture $case.Mock $case.Fingerprint -Apply:$case.Apply
    Assert-LanRemovalFixture ($result.Failure -match [regex]::Escape($case.Error)) "$($case.Name) did not fail with the expected fixed message: $($result.Failure)"
    Assert-LanRemovalFixture ($case.Mock.Certificates.Count -eq $(if ($case.Name -eq "remove failure") { 2 } elseif ($case.Name -eq "no match") { 1 } else { $case.Mock.Certificates.Count })) "$($case.Name) unexpectedly changed the mock store."
    if ($case.Name -in @("malformed fingerprint", "no match", "duplicate match", "store read failure", "store write failure")) {
      Assert-LanRemovalFixture ($case.Mock.RemoveCount -eq 0) "$($case.Name) attempted certificate removal."
    }
    Assert-NoSensitiveFixtureOutput ([string]$result.Failure)
    Write-Host "PASS $($case.Name) fails closed"
  }
  Write-Host "PASS CA removal test fixture never opens the real CurrentUser\Root store"
} finally {
  if ($global:lanRemovalMock) {
    foreach ($certificate in @($global:lanRemovalMock.Certificates) + @($global:lanRemovalMock.Target, $global:lanRemovalMock.Other)) { try { $certificate.Dispose() } catch { } }
    $global:lanRemovalMock = $null
  }
  Remove-Item Function:\global:New-LanFixtureStore -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $fixtureRoot -PathType Container) { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
