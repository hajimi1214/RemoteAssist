$ErrorActionPreference = "Stop"

$sourceScript = Join-Path $PSScriptRoot "check-lan-endpoint.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The LAN endpoint check entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-lan-endpoint-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureScript = Join-Path $fixtureScripts "check-lan-endpoint.ps1"
$logPath = Join-Path $fixtureRoot "requests.jsonl"
$scenarioName = "REMOTEASSIST_LAN_ENDPOINT_SCENARIO"
$oldInvokeWebRequest = Get-Item Function:\Invoke-WebRequest -ErrorAction SilentlyContinue
$previousScenario = [Environment]::GetEnvironmentVariable($scenarioName, "Process")
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-LanEndpointFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-LanEndpointRequests([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-LanEndpointFixture([string]$Scenario, [string]$ServerUrl = "https://lan.example:8443", [string]$MethodName = "Check") {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  [Environment]::SetEnvironmentVariable($scenarioName, $Scenario, "Process")
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureScript -ServerUrl $ServerUrl *>&1)
  } catch {
    $failure = $_
  }
  $requests = @(Read-LanEndpointRequests $logPath)
  $transcript = [string]::Join("`n", [string[]]$output)
  if ($failure) { $transcript += "`n" + [string]$failure.Exception.Message }
  return @{ Failure = $failure; Output = $output; Requests = $requests; Transcript = $transcript }
}

function Assert-LanEndpointRequest($Result, [string]$ExpectedUri, [string]$CaseName) {
  Assert-LanEndpointFixture ($Result.Requests.Count -eq 1) "$CaseName must make exactly one anonymous health request."
  $request = $Result.Requests[0]
  Assert-LanEndpointFixture ($request.Uri -ceq $ExpectedUri) "$CaseName requested an unexpected URI: $($request.Uri)"
  Assert-LanEndpointFixture ($request.Method -ceq "Get") "$CaseName must issue GET only."
  Assert-LanEndpointFixture ($request.TimeoutSec -eq 10) "$CaseName must cap the request timeout at 10 seconds."
  Assert-LanEndpointFixture ($request.MaximumRedirection -eq 0) "$CaseName must not follow redirects."
  Assert-LanEndpointFixture ([string]::IsNullOrEmpty([string]$request.HeadersAuthorization)) "$CaseName must not send an Authorization header."
  Assert-LanEndpointFixture (!$request.ContainsSkipCertificateCheck) "$CaseName attempted to bypass TLS certificate validation."
}

function global:Invoke-WebRequest {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][int]$TimeoutSec,
    [Parameter(Mandatory = $true)][int]$MaximumRedirection,
    [hashtable]$Headers,
    [System.Management.Automation.PSCredential]$Credential,
    [switch]$UseDefaultCredentials,
    [switch]$SkipCertificateCheck,
    [string]$CertificateThumbprint,
    [string]$Certificate,
    [string]$SessionVariable,
    [string]$UserAgent,
    [switch]$UseBasicParsing
  )
  $record = [ordered]@{
    Uri = $Uri
    Method = $Method
    TimeoutSec = $TimeoutSec
    MaximumRedirection = $MaximumRedirection
    HeadersAuthorization = if ($Headers) { [string]$Headers["Authorization"] } else { "" }
    CredentialSupplied = $null -ne $Credential
    UseDefaultCredentials = [bool]$UseDefaultCredentials
    ContainsSkipCertificateCheck = [bool]$SkipCertificateCheck
    CertificateThumbprintSupplied = ![string]::IsNullOrEmpty($CertificateThumbprint)
    CertificateSupplied = ![string]::IsNullOrEmpty($Certificate)
    SessionVariableSupplied = ![string]::IsNullOrEmpty($SessionVariable)
    UserAgentSupplied = ![string]::IsNullOrEmpty($UserAgent)
    UseBasicParsing = [bool]$UseBasicParsing
  }
  [System.IO.File]::AppendAllText($logPath, (ConvertTo-Json -InputObject $record -Compress -Depth 4) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))

  switch ([Environment]::GetEnvironmentVariable($scenarioName, "Process")) {
    "success" { return [pscustomobject]@{ StatusCode = 200; Content = '{"status":"ok"}'; Headers = @{}; BaseResponse = $null } }
    "degraded" { return [pscustomobject]@{ StatusCode = 200; Content = '{"status":"degraded"}'; Headers = @{}; BaseResponse = $null } }
    "malformed" { return [pscustomobject]@{ StatusCode = 200; Content = "synthetic-untrusted-response-body"; Headers = @{}; BaseResponse = $null } }
    "unavailable" { return [pscustomobject]@{ StatusCode = 503; Content = "unavailable"; Headers = @{}; BaseResponse = $null } }
    "redirect" {
      $response = [pscustomobject]@{ StatusCode = 302; Content = "redirect"; Headers = @{ Location = "https://elsewhere.invalid/" }; BaseResponse = $null }
      $exception = [System.Net.WebException]::new("Synthetic redirect")
      $exception.Data["Response"] = $response
      throw $exception
    }
    "tls" { throw [System.Security.Authentication.AuthenticationException]::new("Synthetic TLS trust failure") }
    "timeout" { throw [System.TimeoutException]::new("Synthetic request timeout") }
    "connect" { throw [System.Net.WebException]::new("Synthetic connection failure") }
    default { throw "Unknown synthetic LAN endpoint scenario." }
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript

  $success = Invoke-LanEndpointFixture -Scenario "success"
  Assert-LanEndpointFixture ($null -eq $success.Failure) "An HTTP 200 response should pass. Output: $($success.Transcript)"
  Assert-LanEndpointFixture ($success.Transcript -match "PASS|reachable|healthy|200") "The success result did not explain the health check outcome."
  Assert-LanEndpointRequest $success "https://lan.example:8443/healthz" "HTTP 200"
  Assert-LanEndpointFixture (!$success.Requests[0].CredentialSupplied -and !$success.Requests[0].UseDefaultCredentials) "The health request must not use credentials."
  Write-Host "PASS HTTP 200 with JSON status ok is accepted with one anonymous bounded HTTPS GET"

  foreach ($case in @(
    @{ Name = "degraded JSON status"; Scenario = "degraded" },
    @{ Name = "malformed JSON body"; Scenario = "malformed" }
  )) {
    $invalidHealthBody = Invoke-LanEndpointFixture -Scenario $case.Scenario
    Assert-LanEndpointFixture ($null -ne $invalidHealthBody.Failure) "HTTP 200 with $($case.Name) must not count as healthy."
    Assert-LanEndpointFixture ($invalidHealthBody.Transcript -notmatch 'synthetic-untrusted-response-body|\{"status":"degraded"\}') "The $($case.Name) response body was exposed in diagnostics."
    Assert-LanEndpointRequest $invalidHealthBody "https://lan.example:8443/healthz" $case.Name
    Write-Host "PASS HTTP 200 with $($case.Name) fails without exposing response content"
  }

  foreach ($case in @(
    @{ Name = "HTTP URL"; Url = "http://lan.example:8443" },
    @{ Name = "URL credentials"; Url = "https://synthetic-user@lan.example:8443" },
    @{ Name = "URL path"; Url = "https://lan.example:8443/service" },
    @{ Name = "URL query"; Url = "https://lan.example:8443?token=synthetic" },
    @{ Name = "URL fragment"; Url = "https://lan.example:8443/#fragment" }
  )) {
    $invalid = Invoke-LanEndpointFixture -Scenario "success" -ServerUrl $case.Url
    Assert-LanEndpointFixture ($null -ne $invalid.Failure) "$($case.Name) must be rejected before a request."
    Assert-LanEndpointFixture ($invalid.Requests.Count -eq 0) "$($case.Name) reached Invoke-WebRequest before validation."
    Write-Host "PASS $($case.Name) is rejected before network access"
  }

  $unavailable = Invoke-LanEndpointFixture -Scenario "unavailable"
  Assert-LanEndpointFixture ($null -ne $unavailable.Failure) "An HTTP 503 health response must fail."
  Assert-LanEndpointFixture ($unavailable.Transcript -match "503|HTTP|health") "HTTP 503 was not clearly classified."
  Assert-LanEndpointRequest $unavailable "https://lan.example:8443/healthz" "HTTP 503"
  Write-Host "PASS non-200 health responses fail without a second request"

  $redirect = Invoke-LanEndpointFixture -Scenario "redirect"
  Assert-LanEndpointFixture ($null -ne $redirect.Failure) "An HTTP redirect must not be treated as health success."
  Assert-LanEndpointFixture ($redirect.Transcript -match "redirect|302|HTTP") "The redirect result was not clearly classified."
  Assert-LanEndpointRequest $redirect "https://lan.example:8443/healthz" "HTTP redirect"
  Write-Host "PASS redirects are rejected and never followed"

  $tlsFailure = Invoke-LanEndpointFixture -Scenario "tls"
  Assert-LanEndpointFixture ($null -ne $tlsFailure.Failure) "A TLS trust failure must fail the check."
  Assert-LanEndpointFixture ($tlsFailure.Transcript -match "TLS|certificate|trust|CA") "The TLS trust failure was not identified."
  Assert-LanEndpointRequest $tlsFailure "https://lan.example:8443/healthz" "TLS trust failure"
  Write-Host "PASS TLS trust failures remain visible and are not bypassed"

  foreach ($case in @(
    @{ Name = "connection failure"; Scenario = "connect" },
    @{ Name = "timeout"; Scenario = "timeout" }
  )) {
    $failed = Invoke-LanEndpointFixture -Scenario $case.Scenario
    Assert-LanEndpointFixture ($null -ne $failed.Failure) "$($case.Name) must fail the check."
    Assert-LanEndpointFixture ($failed.Transcript -match "connect|network|unavailable|timeout|timed out|reach") "$($case.Name) was not clearly classified."
    Assert-LanEndpointRequest $failed "https://lan.example:8443/healthz" $case.Name
    Write-Host "PASS $($case.Name) fails with a bounded request"
  }
} finally {
  [Environment]::SetEnvironmentVariable($scenarioName, $previousScenario, "Process")
  $global:LASTEXITCODE = $previousLastExitCode
  if ($oldInvokeWebRequest) {
    Set-Item -LiteralPath Function:\Invoke-WebRequest -Value $oldInvokeWebRequest.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\Invoke-WebRequest -ErrorAction SilentlyContinue
  }
  $resolvedTemp = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixture = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixture.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase) -and $resolvedFixture.Contains("remoteassist-lan-endpoint-test-")) {
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force -ErrorAction SilentlyContinue
  }
}
