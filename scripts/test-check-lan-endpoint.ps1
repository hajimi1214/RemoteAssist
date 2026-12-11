[CmdletBinding()]
param([switch]$TimeoutOnly)

$ErrorActionPreference = "Stop"

$sourceScript = Join-Path $PSScriptRoot "check-lan-endpoint.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The LAN endpoint check entry point is missing: $sourceScript"
}
$sourceText = [System.IO.File]::ReadAllText($sourceScript)

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-lan-endpoint-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureScript = Join-Path $fixtureScripts "check-lan-endpoint.ps1"
$jsonFixtureScript = Join-Path $fixtureScripts "invoke-json-check.ps1"
$logPath = Join-Path $fixtureRoot "requests.jsonl"
$scenarioName = "REMOTEASSIST_LAN_ENDPOINT_SCENARIO"
$jsonEnvironmentNames = @(
  "REMOTEASSIST_LAN_ENDPOINT_JSON_LOG",
  "REMOTEASSIST_LAN_ENDPOINT_JSON_URL"
)
$previousJsonEnvironment = @{}
foreach ($name in $jsonEnvironmentNames) {
  $previousJsonEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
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

function Invoke-LanEndpointFixture([string]$Scenario, [string]$ServerUrl = "https://lan.example:8443", [string]$MethodName = "Check", [switch]$Json, [int]$TimeoutSeconds = 10) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  [Environment]::SetEnvironmentVariable($scenarioName, $Scenario, "Process")
  if ($Json) {
    $mockBody = (Get-Item Function:\Invoke-WebRequest).ScriptBlock.ToString()
    $workerPreamble = @'
$ServerUrl = [Environment]::GetEnvironmentVariable("REMOTEASSIST_LAN_ENDPOINT_JSON_URL", "Process")
$Json = $true
$TimeoutSeconds = 10
$logPath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_LAN_ENDPOINT_JSON_LOG", "Process")
$scenarioName = "REMOTEASSIST_LAN_ENDPOINT_SCENARIO"
function global:Invoke-WebRequest {
'@
    $productionBodyMarker = '$ErrorActionPreference = "Stop"'
    $productionBodyOffset = $sourceText.IndexOf($productionBodyMarker, [StringComparison]::Ordinal)
    Assert-LanEndpointFixture ($productionBodyOffset -ge 0) "The LAN endpoint checker no longer has its expected script body marker."
    $productionBody = $sourceText.Substring($productionBodyOffset)
    $workerSource = $workerPreamble + "`r`n" + $mockBody + "`r`n}`r`n" + $productionBody
    [System.IO.File]::WriteAllText($jsonFixtureScript, $workerSource, [System.Text.UTF8Encoding]::new($false))
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_LAN_ENDPOINT_JSON_SCENARIO", $Scenario, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_LAN_ENDPOINT_JSON_LOG", $logPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_LAN_ENDPOINT_JSON_URL", $ServerUrl, "Process")

    $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
    $shellPath = Join-Path $PSHOME $shellName
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $shellPath
    $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$jsonFixtureScript`""
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $startInfo
    try {
      if (!$process.Start()) { throw "Could not start the offline JSON fixture process." }
      $stdoutTask = $process.StandardOutput.ReadToEndAsync()
      $stderrTask = $process.StandardError.ReadToEndAsync()
      $finished = $process.WaitForExit(15000)
      if (!$finished) { try { $process.Kill() } catch { } }
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
      return @{
        ExitCode = if ($finished) { $process.ExitCode } else { $null }
        TimedOut = !$finished
        Stdout = $stdout
        Stderr = $stderr
        Requests = @(Read-LanEndpointRequests $logPath)
      }
    } finally {
      $process.Dispose()
    }
  }

  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureScript -ServerUrl $ServerUrl -TimeoutSeconds $TimeoutSeconds *>&1)
  } catch {
    $failure = $_
  }
  $requests = @(Read-LanEndpointRequests $logPath)
  $transcript = [string]::Join("`n", [string[]]$output)
  if ($failure) { $transcript += "`n" + [string]$failure.Exception.Message }
  return @{ Failure = $failure; Output = $output; Requests = $requests; Transcript = $transcript }
}

function Assert-LanEndpointJsonResult($Result, [string]$Status, [bool]$Healthy, [int]$ExitCode, [string]$ErrorCategory = $null) {
  Assert-LanEndpointFixture (!$Result.TimedOut) "The JSON fixture process exceeded its 15-second local bound."
  Assert-LanEndpointFixture ($Result.ExitCode -eq $ExitCode) "Expected JSON checker exit $ExitCode, got $($Result.ExitCode). stderr=$($Result.Stderr)"
  Assert-LanEndpointFixture ([string]::IsNullOrWhiteSpace($Result.Stderr)) "JSON checker wrote unexpected stderr: $($Result.Stderr)"
  $text = ([string]$Result.Stdout).Trim()
  Assert-LanEndpointFixture (![string]::IsNullOrWhiteSpace($text) -and $text -notmatch '[\r\n]') "JSON mode must write exactly one JSON line. stdout=$($Result.Stdout)"
  try { $document = ConvertFrom-Json -InputObject $text -ErrorAction Stop } catch { throw "JSON mode did not produce one parseable document: $text" }
  Assert-LanEndpointFixture ($document.status -ceq $Status) "Expected JSON status '$Status', got '$($document.status)'."
  Assert-LanEndpointFixture ($document.healthy -eq $Healthy) "Expected JSON healthy=$Healthy, got '$($document.healthy)'."
  if ($Healthy) {
    Assert-LanEndpointFixture ($null -eq $document.error) "Healthy JSON must have error=null."
  } elseif ($ErrorCategory) {
    Assert-LanEndpointFixture ($document.error -ceq $ErrorCategory) "Expected fixed error '$ErrorCategory', got '$($document.error)'."
  }
  foreach ($sensitiveValue in @("https://lan.example:8443", "https://elsewhere.invalid/", "synthetic-untrusted-response-body", "synthetic-sensitive-health-response-31ef", "Synthetic TLS trust failure", "Synthetic request timeout", "synthetic-private-exception-31ef", "synthetic-user")) {
    Assert-LanEndpointFixture (!$text.Contains($sensitiveValue)) "JSON output leaked '$sensitiveValue'."
  }
  return $document
}

function Assert-LanEndpointRequest($Result, [string]$ExpectedUri, [string]$CaseName, [int]$ExpectedTimeoutSeconds = 10) {
  Assert-LanEndpointFixture ($Result.Requests.Count -eq 1) "$CaseName must make exactly one anonymous health request."
  $request = $Result.Requests[0]
  Assert-LanEndpointFixture ($request.Uri -ceq $ExpectedUri) "$CaseName requested an unexpected URI: $($request.Uri)"
  Assert-LanEndpointFixture ($request.Method -ceq "Get") "$CaseName must issue GET only."
  Assert-LanEndpointFixture ($request.TimeoutSec -eq $ExpectedTimeoutSeconds) "$CaseName must use the selected $ExpectedTimeoutSeconds-second timeout."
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
    "unavailable" { return [pscustomobject]@{ StatusCode = 503; Content = "synthetic-sensitive-health-response-31ef"; Headers = @{}; BaseResponse = $null } }
    "redirect" {
      $response = [pscustomobject]@{ StatusCode = 302; Content = "synthetic-sensitive-health-response-31ef"; Headers = @{ Location = "https://elsewhere.invalid/" }; BaseResponse = $null }
      $exception = [System.Net.WebException]::new("Synthetic redirect synthetic-private-exception-31ef")
      $exception.Data["Response"] = $response
      throw $exception
    }
    "tls" { throw [System.Security.Authentication.AuthenticationException]::new("Synthetic TLS trust failure synthetic-private-exception-31ef") }
    "timeout" { throw [System.TimeoutException]::new("Synthetic request timeout synthetic-private-exception-31ef") }
    "connect" { throw [System.Net.WebException]::new("Synthetic connection failure") }
    default { throw "Unknown synthetic LAN endpoint scenario." }
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript

  if ($TimeoutOnly) {
    $customSuccess = Invoke-LanEndpointFixture -Scenario "success" -TimeoutSeconds 23
    Assert-LanEndpointFixture ($null -eq $customSuccess.Failure) "A custom 23-second request timeout should pass. $($customSuccess.Transcript)"
    Assert-LanEndpointRequest $customSuccess "https://lan.example:8443/healthz" "custom timeout success" 23
    $customTimeout = Invoke-LanEndpointFixture -Scenario "timeout" -TimeoutSeconds 23
    Assert-LanEndpointFixture ($null -ne $customTimeout.Failure -and $customTimeout.Transcript -match "23 seconds") "A timeout should report the selected 23-second limit. $($customTimeout.Transcript)"
    Assert-LanEndpointRequest $customTimeout "https://lan.example:8443/healthz" "custom timeout failure" 23
    Write-Host "PASS custom timeout bounds the health request and is reflected in timeout guidance"
    return
  }

  $success = Invoke-LanEndpointFixture -Scenario "success"
  Assert-LanEndpointFixture ($null -eq $success.Failure) "An HTTP 200 response should pass. Output: $($success.Transcript)"
  Assert-LanEndpointFixture ($success.Transcript -match "PASS|reachable|healthy|200") "The success result did not explain the health check outcome."
  Assert-LanEndpointRequest $success "https://lan.example:8443/healthz" "HTTP 200"
  Assert-LanEndpointFixture (!$success.Requests[0].CredentialSupplied -and !$success.Requests[0].UseDefaultCredentials) "The health request must not use credentials."
  Write-Host "PASS HTTP 200 with JSON status ok is accepted with one anonymous bounded HTTPS GET"

  $jsonSuccess = Invoke-LanEndpointFixture -Scenario "success" -Json
  $jsonSuccessDocument = Assert-LanEndpointJsonResult $jsonSuccess "HEALTHY" $true 0
  Assert-LanEndpointRequest $jsonSuccess "https://lan.example:8443/healthz" "JSON HTTP 200"
  Assert-LanEndpointFixture (!$jsonSuccess.Requests[0].CredentialSupplied -and !$jsonSuccess.Requests[0].UseDefaultCredentials) "JSON health request must not use credentials."
  Write-Host "PASS JSON health success is one anonymous bounded HTTPS GET"

  foreach ($case in @(
    @{ Name = "degraded JSON status"; Scenario = "degraded"; Error = "unexpected_status" },
    @{ Name = "malformed JSON body"; Scenario = "malformed"; Error = "invalid_json" },
    @{ Name = "HTTP 503"; Scenario = "unavailable"; Error = ("http_status_" + "503") },
    @{ Name = "redirect"; Scenario = "redirect"; Error = "redirect" },
    @{ Name = "TLS validation failure"; Scenario = "tls"; Error = "tls_validation" },
    @{ Name = "connection failure"; Scenario = "connect"; Error = "connection_failed" }
  )) {
    $jsonFailure = Invoke-LanEndpointFixture -Scenario $case.Scenario -Json
    $jsonDocument = Assert-LanEndpointJsonResult $jsonFailure "ERROR" $false 1 $case.Error
    Assert-LanEndpointRequest $jsonFailure "https://lan.example:8443/healthz" $case.Name
    Write-Host "PASS JSON $($case.Name) returns fixed category '$($case.Error)'"
  }

  $jsonInvalidUrl = Invoke-LanEndpointFixture -Scenario "success" -ServerUrl "https://synthetic-user@lan.example:8443" -Json
  $null = Assert-LanEndpointJsonResult $jsonInvalidUrl "ERROR" $false 1 "invalid_url"
  Assert-LanEndpointFixture ($jsonInvalidUrl.Requests.Count -eq 0) "An invalid JSON-mode URL must be rejected before network access."
  Write-Host "PASS JSON invalid URL is sanitized and rejected before network access"

  $jsonTimeout = Invoke-LanEndpointFixture -Scenario "timeout" -Json
  $null = Assert-LanEndpointJsonResult $jsonTimeout "ERROR" $false 1 "timeout"
  Assert-LanEndpointRequest $jsonTimeout "https://lan.example:8443/healthz" "JSON timeout"
  Write-Host "PASS JSON timeout maps to a fixed category"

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
  foreach ($name in $jsonEnvironmentNames) {
    [Environment]::SetEnvironmentVariable($name, $previousJsonEnvironment[$name], "Process")
  }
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
