[CmdletBinding()]
param(
  [switch]$NextStepOnly,
  [switch]$HumanReadableOnly
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "check-lan-peer.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "LAN peer checker is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-lan-peer-test-" + [Guid]::NewGuid().ToString("N"))
$harnessPath = Join-Path $fixtureRoot "invoke-peer-check.ps1"
$callLog = Join-Path $fixtureRoot "requests.log"
$passCount = 0

function Assert-LanPeerFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Get-LanPeerJson([string]$Text, [string]$CaseName, [switch]$ExpectNextStep) {
  try { $document = ConvertFrom-Json -InputObject $Text -ErrorAction Stop }
  catch { throw "${CaseName}: checker did not emit one valid JSON document: $Text" }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  $expectedProperties = if ($ExpectNextStep) {
    "checksCompleted,checksExpected,download,error,healthy,nextStep,signaling,status"
  } else {
    "checksCompleted,checksExpected,download,error,healthy,nextStep,signaling,status"
  }
  Assert-LanPeerFixture (($properties -join ",") -ceq $expectedProperties) "${CaseName}: unexpected top-level JSON fields."
  $signalingProperties = @($document.signaling.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  Assert-LanPeerFixture (($signalingProperties -join ",") -ceq "error,status") "${CaseName}: unexpected signaling fields."
  $downloadProperties = @($document.download.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  $expectedDownloadProperties = if ($document.download.status -ceq "SKIPPED") { "checksCompleted,checksExpected,error,status" } else { "checksCompleted,checksExpected,error,status" }
  Assert-LanPeerFixture (($downloadProperties -join ",") -ceq $expectedDownloadProperties) "${CaseName}: unexpected download fields."
  return $document
}

function Invoke-LanPeerCase(
  [string]$CaseName,
  [string]$ServerUrl = "https://10.20.30.40:8443",
  [string]$DownloadUrl = "",
  [switch]$BindDownloadUrl,
  [switch]$HumanReadable,
  [int]$TimeoutSeconds = 30,
  [int]$OuterTimeoutMilliseconds = 15000
) {
  if (Test-Path -LiteralPath $callLog) { Remove-Item -LiteralPath $callLog -Force }
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$harnessPath`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_SOURCE"] = $sourceScript
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_CASE"] = $CaseName
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_CALL_LOG"] = $callLog
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_SERVER_URL"] = $ServerUrl
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_DOWNLOAD_URL"] = $DownloadUrl
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_HAS_DOWNLOAD"] = if ($BindDownloadUrl) { "1" } else { "0" }
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_TIMEOUT"] = [string]$TimeoutSeconds
  $startInfo.EnvironmentVariables["REMOTEASSIST_LAN_PEER_JSON"] = if ($HumanReadable) { "0" } else { "1" }

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start LAN peer fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit($OuterTimeoutMilliseconds)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $clock.Stop()
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      ElapsedMilliseconds = $clock.ElapsedMilliseconds
      Stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
      Stderr = $stderrTask.GetAwaiter().GetResult().Trim()
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-LanPeerNextStep($Result, [string]$CaseName, [string]$ExpectedStatus, [bool]$ExpectedHealthy, [object]$ExpectedError, [string]$ExpectedNextStep) {
  Assert-LanPeerFixture (!$Result.TimedOut) "${CaseName}: harness exceeded its outer time bound."
  Assert-LanPeerFixture ($Result.ExitCode -eq $(if ($ExpectedHealthy) { 0 } else { 1 })) "${CaseName}: unexpected exit code $($Result.ExitCode)."
  Assert-LanPeerFixture ([string]::IsNullOrEmpty($Result.Stderr)) "${CaseName}: unexpected stderr: $($Result.Stderr)"
  $document = Get-LanPeerJson $Result.Stdout $CaseName -ExpectNextStep
  $statusMatches = $document.status -ceq $ExpectedStatus
  $healthyMatches = $document.healthy -eq $ExpectedHealthy
  $errorMatches = if ($null -eq $ExpectedError) { $null -eq $document.error } else { [string]$document.error -ceq [string]$ExpectedError }
  $nextStepMatches = $document.nextStep -ceq $ExpectedNextStep
  $expectedChecksCompleted = if ($ExpectedHealthy) { 1 } else { 0 }
  $countsMatch = $document.checksCompleted -eq $expectedChecksCompleted -and $document.checksExpected -eq 1
  Assert-LanPeerFixture ($statusMatches -and $healthyMatches -and $errorMatches -and $nextStepMatches -and $countsMatch) "${CaseName}: nextStep result mismatch (status=$statusMatches healthy=$healthyMatches error=$errorMatches nextStep=$nextStepMatches counts=$countsMatch): $($Result.Stdout)"
  Assert-LanPeerFixture (![string]::IsNullOrWhiteSpace([string]$document.nextStep)) "${CaseName}: nextStep was empty."
  Assert-LanPeerFixture ($Result.Stdout -notmatch "raw-diagnostic-marker|fixture-secret-marker|https://10\.20\.30\.40|http://192\.168\.1\.8|203\.0\.113|Exception") "${CaseName}: URL, response body, raw diagnostics, or exception text leaked into output."
  return $document
}

function Assert-LanPeerHumanResult($Result, [string]$CaseName, [int]$ExpectedExitCode, [string]$ExpectedStatus, [string]$ExpectedSignaling, [string]$ExpectedDownload, [string]$ExpectedChecks, [string]$ExpectedNextStep) {
  Assert-LanPeerFixture (!$Result.TimedOut) "${CaseName}: human-readable harness exceeded its outer time bound."
  Assert-LanPeerFixture ($Result.ExitCode -eq $ExpectedExitCode) "${CaseName}: unexpected human-readable exit code $($Result.ExitCode)."
  Assert-LanPeerFixture ([string]::IsNullOrEmpty($Result.Stderr)) "${CaseName}: unexpected human-readable stderr: $($Result.Stderr)"
  $output = [string]$Result.Stdout
  $normalized = ($output -replace '\s+', ' ').Trim()
  Assert-LanPeerFixture ($normalized -match 'LAN peer preflight \(read-only\)') "${CaseName}: missing human-readable header."
  Assert-LanPeerFixture ($normalized -match ('Status: ' + [regex]::Escape($ExpectedStatus))) "${CaseName}: missing status line."
  Assert-LanPeerFixture ($normalized -match ('Signaling: ' + [regex]::Escape($ExpectedSignaling))) "${CaseName}: missing signaling line."
  Assert-LanPeerFixture ($normalized -match ('Download: ' + [regex]::Escape($ExpectedDownload))) "${CaseName}: missing download line."
  Assert-LanPeerFixture ($normalized -match ('Checks completed: ' + [regex]::Escape($ExpectedChecks))) "${CaseName}: missing check count line."
  Assert-LanPeerFixture ($normalized -match ('Next step: ' + [regex]::Escape($ExpectedNextStep))) "${CaseName}: missing next-step line."
  Assert-LanPeerFixture ($output -notmatch 'raw-diagnostic-marker|fixture-secret-marker|https://10\.20\.30\.40|http://192\.168\.1\.8|203\.0\.113|Exception') "${CaseName}: URL, response body, raw diagnostics, or exception text leaked into human-readable output."
}

function Assert-LanPeerRequests([string]$CaseName, [int]$ExpectedCount, [int]$MinimumCount = $ExpectedCount) {
  if ($ExpectedCount -eq 0 -and !(Test-Path -LiteralPath $callLog -PathType Leaf)) { return }
  Assert-LanPeerFixture (Test-Path -LiteralPath $callLog -PathType Leaf) "${CaseName}: request mock did not record calls."
  $lines = @([System.IO.File]::ReadAllLines($callLog) | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  Assert-LanPeerFixture ($lines.Count -ge $MinimumCount -and $lines.Count -le $ExpectedCount) "${CaseName}: expected $MinimumCount..$ExpectedCount requests, got $($lines.Count)."
  foreach ($line in $lines) {
    Assert-LanPeerFixture ($line -match '^(GET|HEAD)\s+https?://[^\s]+\s+timeout=\d+\s+redirects=0$') "${CaseName}: request was not bounded or permitted redirects: $line"
  }
  return $lines
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  $harness = @'
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

function Invoke-WebRequest {
  [CmdletBinding()]
  param(
    [string]$Uri,
    [string]$Method,
    [int]$TimeoutSec,
    [int]$MaximumRedirection,
    [switch]$UseBasicParsing,
    [bool]$UseDefaultCredentials,
    [string]$OperationTimeoutSeconds
  )

  Add-Content -LiteralPath $env:REMOTEASSIST_LAN_PEER_CALL_LOG -Value ("{0} {1} timeout={2} redirects={3}" -f $Method.ToUpperInvariant(), $Uri, $TimeoutSec, $MaximumRedirection)
  if ($env:REMOTEASSIST_LAN_PEER_CASE -ceq "slow-budget") { Start-Sleep -Milliseconds 650 }

  $statusCode = 200
  $content = '{"status":"ok"}'
  $caseName = $env:REMOTEASSIST_LAN_PEER_CASE
  $isHealth = $Uri.EndsWith("/healthz", [System.StringComparison]::Ordinal)
  if ($isHealth) {
    if ($caseName -ceq "next-step-timeout") {
      throw [System.TimeoutException]::new("raw-diagnostic-marker")
    }
    if ($caseName -ceq "next-step-success") { $content = '{"status":"ok","token":"fixture-secret-marker"}' }
    if ($caseName -ceq "tls-failure") {
      throw [System.Net.WebException]::new("raw-diagnostic-marker", [System.Net.WebExceptionStatus]::TrustFailure)
    }
    if ($caseName -ceq "redirect") { $statusCode = 302 }
    if ($caseName -ceq "http-failure") { $statusCode = 503 }
    if ($caseName -ceq "invalid-json") { $content = "raw-diagnostic-marker" }
    if ($caseName -ceq "unexpected-status") { $content = '{"status":"degraded"}' }
  } elseif ($Method -ceq "Get") {
    $content = '<a href="./RemoteAssist_0.1_x64-setup.exe">installer</a><a href="./RemoteAssist_0.1_x64-setup.exe.sha256">hash</a><a href="./ca.cert.cer">ca</a><a href="./manifest.json">manifest</a><a href="./lan-ca.crl">crl</a>'
    if ($caseName -ceq "invalid-download-page") { $content = $content -replace '<a href="\./lan-ca\.crl">crl</a>', '' }
  } elseif ($caseName -ceq "download-failure") {
    $statusCode = 302
  }

  if ($caseName -ceq "slow-budget" -and $Uri -match '\.(exe|sha256|cer|json|crl)(?:$|\?)') {
    throw [System.TimeoutException]::new("raw-diagnostic-marker")
  }
  return [pscustomobject]@{ StatusCode = $statusCode; Content = $content }
}

$invokeParameters = @{
  ServerUrl = $env:REMOTEASSIST_LAN_PEER_SERVER_URL
  TimeoutSeconds = [int]$env:REMOTEASSIST_LAN_PEER_TIMEOUT
}
if ($env:REMOTEASSIST_LAN_PEER_HAS_DOWNLOAD -ceq "1") {
  $invokeParameters.DownloadUrl = $env:REMOTEASSIST_LAN_PEER_DOWNLOAD_URL
}
$useJson = $env:REMOTEASSIST_LAN_PEER_JSON -ne "0"
if ($useJson) { $invokeParameters.Json = $true }
$source = $env:REMOTEASSIST_LAN_PEER_SOURCE
if (!$useJson) {
  $humanOutput = @(& $source @invokeParameters 2>&1 | ForEach-Object { [string]$_ })
  $humanOutput | ForEach-Object { Write-Output $_ }
  $humanStatus = @($humanOutput | Where-Object { $_ -match '^Status: (HEALTHY|DEGRADED|ERROR)$' } | Select-Object -Last 1)
  if ($humanStatus.Count -eq 1 -and $humanStatus[0] -ceq 'Status: HEALTHY') { exit 0 }
  exit 1
}
$resultOutput = @(. $env:REMOTEASSIST_LAN_PEER_SOURCE @invokeParameters)
$resultOutput | ForEach-Object { Write-Output $_ }
$resultDocument = $null
try { $resultDocument = ConvertFrom-Json -InputObject ([string]$resultOutput[-1]) -ErrorAction Stop } catch { exit 2 }
if ($resultDocument.healthy -ne $true) { exit 1 }
exit 0
'@
  [System.IO.File]::WriteAllText($harnessPath, $harness, [System.Text.UTF8Encoding]::new($false))

  if ($NextStepOnly) {
    $success = Invoke-LanPeerCase "next-step-success"
    Assert-LanPeerNextStep $success "signaling-success" "HEALTHY" $true $null "可继续执行登录或下载预检。"
    $successRequests = @(Assert-LanPeerRequests "signaling-success" 1 1)
    Assert-LanPeerFixture ($successRequests.Count -eq 1) "signaling-success: nextStep probe changed request count."
    $passCount++
    Write-Host "PASS healthy LAN peer result has the fixed next step"

    $tls = Invoke-LanPeerCase "tls-failure"
    Assert-LanPeerNextStep $tls "tls-failure" "ERROR" $false "tls_validation" "先运行 check-lan-client-trust.ps1 检查 CA 指纹和当前用户信任状态。"
    Assert-LanPeerFixture (@(Assert-LanPeerRequests "tls-failure" 1 1).Count -eq 1) "tls-failure: nextStep probe changed request count."
    $passCount++
    Write-Host "PASS tls_validation maps to the fixed CA trust next step"

    $httpFailure = Invoke-LanPeerCase "http-failure"
    Assert-LanPeerNextStep $httpFailure "http-failure" "ERROR" $false "http_status_503" "检查主机服务和数据库状态后重试。"
    Assert-LanPeerFixture (@(Assert-LanPeerRequests "http-failure" 1 1).Count -eq 1) "http-failure: nextStep probe changed request count."
    $passCount++
    Write-Host "PASS http_status_503 maps to the fixed service/database next step"

    $timeout = Invoke-LanPeerCase "next-step-timeout"
    Assert-LanPeerNextStep $timeout "timeout" "ERROR" $false "timeout" "检查主机地址、端口、网络和防火墙。"
    Assert-LanPeerFixture (@(Assert-LanPeerRequests "timeout" 1 1).Count -eq 1) "timeout: nextStep probe changed request count."
    $passCount++
    Write-Host "PASS timeout maps to the fixed network next step"

    Write-Host ("PASS {0} LAN peer next-step cases" -f $passCount)
    return
  }

  $humanHealthy = Invoke-LanPeerCase "next-step-success" -HumanReadable -OuterTimeoutMilliseconds 60000
  Assert-LanPeerHumanResult $humanHealthy "human-readable-success" 0 "HEALTHY" "HEALTHY" "SKIPPED" "1/1" "可继续执行登录或下载预检。"
  $passCount++
  Write-Host "PASS human-readable healthy result includes status, counts and next step"

  $humanTls = Invoke-LanPeerCase "tls-failure" -HumanReadable -OuterTimeoutMilliseconds 60000
  Assert-LanPeerHumanResult $humanTls "human-readable-tls-failure" 1 "ERROR" "ERROR" "SKIPPED" "0/1" "先运行 check-lan-client-trust.ps1 检查 CA 指纹和当前用户信任状态。"
  $passCount++
  Write-Host "PASS human-readable TLS failure includes a safe CA trust next step"

  if ($HumanReadableOnly) {
    Write-Host ("PASS {0} human-readable LAN peer cases" -f 2)
    return
  }

  $cases = @(
    @{ Name = "signaling-success"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 0; Status = "HEALTHY"; Healthy = $true; SignalingStatus = "HEALTHY"; SignalingError = $null; DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 1; ChecksExpected = 1; RequestMax = 1; RequestMin = 1 },
    @{ Name = "invalid-signaling-url"; ServerUrl = "http://10.20.30.40:8443/private"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "NOT_RUN"; SignalingError = "invalid_signaling_url"; DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 0; ChecksExpected = 1; RequestMax = 0; RequestMin = 0 },
    @{ Name = "invalid-download-url"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = "http://203.0.113.9:8090/"; BindDownload = $true; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "NOT_RUN"; SignalingError = $null; DownloadStatus = "NOT_RUN"; DownloadError = "non_private_address"; ChecksCompleted = 0; ChecksExpected = 7; RequestMax = 0; RequestMin = 0 },
    @{ Name = "tls-failure"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "ERROR"; SignalingError = "tls_validation"; DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 0; ChecksExpected = 1; RequestMax = 1; RequestMin = 1 },
    @{ Name = "redirect"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "ERROR"; SignalingError = "redirect"; DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 0; ChecksExpected = 1; RequestMax = 1; RequestMin = 1 },
    @{ Name = "http-failure"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "ERROR"; SignalingError = ("http_status_{0}" -f 503); DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 0; ChecksExpected = 1; RequestMax = 1; RequestMin = 1 },
    @{ Name = "invalid-json"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "ERROR"; SignalingError = "invalid_json"; DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 0; ChecksExpected = 1; RequestMax = 1; RequestMin = 1 },
    @{ Name = "unexpected-status"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = ""; BindDownload = $false; Timeout = 30; ExitCode = 1; Status = "ERROR"; Healthy = $false; SignalingStatus = "ERROR"; SignalingError = "unexpected_status"; DownloadStatus = "SKIPPED"; DownloadError = $null; ChecksCompleted = 0; ChecksExpected = 1; RequestMax = 1; RequestMin = 1 },
    @{ Name = "download-success"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = "http://192.168.1.8:8090/"; BindDownload = $true; Timeout = 30; ExitCode = 0; Status = "HEALTHY"; Healthy = $true; SignalingStatus = "HEALTHY"; SignalingError = $null; DownloadStatus = "HEALTHY"; DownloadError = $null; ChecksCompleted = 7; ChecksExpected = 7; RequestMax = 7; RequestMin = 7 },
    @{ Name = "invalid-download-page"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = "http://192.168.1.8:8090/"; BindDownload = $true; Timeout = 30; ExitCode = 1; Status = "DEGRADED"; Healthy = $false; SignalingStatus = "HEALTHY"; SignalingError = $null; DownloadStatus = "ERROR"; DownloadError = "invalid_download_page"; ChecksCompleted = 2; ChecksExpected = 7; RequestMax = 2; RequestMin = 2 },
    @{ Name = "download-failure"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = "http://192.168.1.8:8090/"; BindDownload = $true; Timeout = 30; ExitCode = 1; Status = "DEGRADED"; Healthy = $false; SignalingStatus = "HEALTHY"; SignalingError = $null; DownloadStatus = "ERROR"; DownloadError = "redirect"; ChecksCompleted = 2; ChecksExpected = 7; RequestMax = 3; RequestMin = 3 },
    @{ Name = "slow-budget"; ServerUrl = "https://10.20.30.40:8443"; DownloadUrl = "http://192.168.1.8:8090/"; BindDownload = $true; Timeout = 2; ExitCode = 1; Status = "DEGRADED"; Healthy = $false; SignalingStatus = "HEALTHY"; SignalingError = $null; DownloadStatus = "ERROR"; DownloadError = "timeout"; ChecksCompleted = 1; ChecksExpected = 7; RequestMax = 2; RequestMin = 1; OuterTimeout = 8000 }
  )

  foreach ($case in $cases) {
    $outerTimeout = if ($case.ContainsKey("OuterTimeout")) { $case.OuterTimeout } else { 15000 }
    $result = Invoke-LanPeerCase $case.Name $case.ServerUrl $case.DownloadUrl -BindDownloadUrl:$case.BindDownload -TimeoutSeconds $case.Timeout -OuterTimeoutMilliseconds $outerTimeout
    Assert-LanPeerFixture (!$result.TimedOut) "$($case.Name): harness exceeded its outer time bound."
    Assert-LanPeerFixture ($null -ne $result.ExitCode -and $result.ExitCode -eq $case.ExitCode) "$($case.Name): expected exit $($case.ExitCode), got $($result.ExitCode); output=$($result.Stdout); stderr=$($result.Stderr)"
    Assert-LanPeerFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name): unexpected stderr: $($result.Stderr)"
    Assert-LanPeerFixture ($result.Stdout -notmatch "raw-diagnostic-marker|https://10\.20\.30\.40|http://192\.168\.1\.8|203\.0\.113") "$($case.Name): URL or raw HTTP diagnostics leaked into output."
    $document = Get-LanPeerJson $result.Stdout $case.Name
    Assert-LanPeerFixture ($document.status -ceq $case.Status -and $document.healthy -eq $case.Healthy -and
      $document.signaling.status -ceq $case.SignalingStatus -and $document.signaling.error -ceq $case.SignalingError -and
      $document.download.status -ceq $case.DownloadStatus -and $document.download.error -ceq $case.DownloadError -and
      $document.checksCompleted -eq $case.ChecksCompleted -and $document.checksExpected -eq $case.ChecksExpected) "$($case.Name): result did not match the fixed contract: $($result.Stdout)"
    $expectedDownloadCompleted = if ($case.DownloadStatus -ceq "SKIPPED") { 0 } elseif ($case.DownloadStatus -ceq "NOT_RUN") { 0 } else { [Math]::Max(0, $case.ChecksCompleted - 1) }
    $expectedDownloadCount = if ($case.DownloadStatus -ceq "SKIPPED") { 0 } else { 6 }
    Assert-LanPeerFixture ($document.download.checksCompleted -eq $expectedDownloadCompleted -and $document.download.checksExpected -eq $expectedDownloadCount) "$($case.Name): download check counts were wrong."
    $requests = @(Assert-LanPeerRequests $case.Name $case.RequestMax $case.RequestMin)
    if ($case.Name -eq "download-success") {
      Assert-LanPeerFixture (@($requests | Where-Object { $_ -match '^GET\s+http://192\.168\.1\.8:8090/?\s' }).Count -eq 1) "download-success: page must be fetched once."
      Assert-LanPeerFixture (@($requests | Where-Object { $_ -match '^HEAD\s' }).Count -eq 5) "download-success: exactly five public files must be HEAD checked."
      Assert-LanPeerFixture (@($requests | Where-Object { $_ -match '^GET\s+.*RemoteAssist_.*\.exe' }).Count -eq 0) "download-success: installer must never be downloaded."
    }
    if ($case.Name -eq "invalid-download-page") {
      Assert-LanPeerFixture (@($requests | Where-Object { $_ -match '^HEAD\s' }).Count -eq 0) "invalid-download-page: page validation must fail before any file request."
    }
    if ($case.Name -eq "redirect") {
      Assert-LanPeerFixture ($requests[0] -match 'redirects=0$') "redirect: HTTP redirects must be disabled."
    }
    if ($case.Name -eq "slow-budget") {
      Assert-LanPeerFixture ($result.ElapsedMilliseconds -lt 5000) "slow-budget: cumulative mock work exceeded the configured bounded window."
    }
    $passCount++
    Write-Host "PASS $($case.Name): status, exit, redaction, request scope and deadlines"
  }
  Write-Host ("PASS {0} LAN peer preflight cases" -f $passCount)
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if (!$resolvedFixtureRoot.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
    !$resolvedFixtureRoot.Contains("remoteassist-lan-peer-test-")) {
    throw "Refusing to remove a temporary fixture outside the expected TEMP prefix."
  }
  if (Test-Path -LiteralPath $resolvedFixtureRoot) { Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force }
}
