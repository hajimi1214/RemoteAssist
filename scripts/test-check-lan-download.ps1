$ErrorActionPreference = "Stop"

$sourceScript = Join-Path $PSScriptRoot "check-lan-download.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "LAN download checker is missing: $sourceScript"
}

# Keep the fixture entirely offline. The production checker must use the unqualified
# Invoke-WebRequest command so this synthetic function intercepts every request.
$sourceText = Get-Content -LiteralPath $sourceScript -Raw
if ($sourceText -notmatch '(?im)^\s*(?:(?:\$\w+)\s*=\s*)?(?:&\s*)?Invoke-WebRequest\b' -or
  $sourceText -match '(?i)(?:Microsoft\.PowerShell\.Utility\\Invoke-WebRequest|System\.Net\.Http\.HttpClient|System\.Net\.WebClient)') {
  throw "The LAN download fixture only runs against an unqualified Invoke-WebRequest implementation; refusing to risk real network access."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-lan-download-test-" + [Guid]::NewGuid().ToString("N"))
$logPath = Join-Path $fixtureRoot "requests.jsonl"
$scenarioName = "REMOTEASSIST_LAN_DOWNLOAD_SCENARIO"
$previousScenario = [Environment]::GetEnvironmentVariable($scenarioName, "Process")
$oldInvokeWebRequest = Get-Item Function:\Invoke-WebRequest -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$downloadUrl = "http://192.168.50.25:19090/"
$expectedPageUrl = "http://192.168.50.25:19090"
$expectedInstaller = "RemoteAssist_0.15.1-alpha_x64-setup.exe"
$pageHtml = @"
<!doctype html>
<a href="./$expectedInstaller">installer</a>
<a href="./$expectedInstaller.sha256">installer hash</a>
<a href="./ca.cert.cer">CA certificate</a>
<a href="./manifest.json">manifest</a>
<a href="./lan-ca.crl">CRL</a>
"@

function Assert-LanDownloadFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-LanDownloadRequests([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-LanDownloadFixture([string]$Scenario, [string]$Url = $downloadUrl, [int]$TimeoutSeconds = 7, [switch]$UseDefaultTimeout) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  [Environment]::SetEnvironmentVariable($scenarioName, $Scenario, "Process")
  $failure = $null
  $output = @()
  try {
    $arguments = @{ DownloadUrl = $Url }
    if (!$UseDefaultTimeout) { $arguments.TimeoutSeconds = $TimeoutSeconds }
    $output = @(& $sourceScript @arguments *>&1)
  } catch {
    $failure = $_
  }
  $requests = @(Read-LanDownloadRequests $logPath)
  $transcript = [string]::Join("`n", [string[]]$output)
  if ($failure) { $transcript += "`n" + [string]$failure.Exception.Message }
  return @{ Failure = $failure; Output = $output; Requests = $requests; Transcript = $transcript }
}

function Assert-LanDownloadRequests($Result, [int]$ExpectedTimeout, [string]$CaseName) {
  Assert-LanDownloadFixture ($Result.Requests.Count -ge 1) "$CaseName made no mocked HTTP requests."
  Assert-LanDownloadFixture ($Result.Requests[0].Uri -ceq $expectedPageUrl) "$CaseName did not GET the custom-port download page."
  Assert-LanDownloadFixture ($Result.Requests[0].Method -ceq "Get") "$CaseName must GET the landing page first."
  foreach ($request in $Result.Requests) {
    Assert-LanDownloadFixture ($request.Uri -match '^http://192\.168\.50\.25:19090(?:/|$)') "$CaseName made a request outside the selected LAN host/port: $($request.Uri)"
    Assert-LanDownloadFixture ($request.TimeoutSec -eq $ExpectedTimeout) "$CaseName did not apply the bounded timeout to every request."
    Assert-LanDownloadFixture ($request.MaximumRedirection -eq 0) "$CaseName must not follow redirects."
    Assert-LanDownloadFixture ($request.UseBasicParsing) "$CaseName did not request PowerShell 5.1-compatible basic parsing."
    Assert-LanDownloadFixture ([string]::IsNullOrEmpty([string]$request.HeadersAuthorization)) "$CaseName sent an Authorization header."
    Assert-LanDownloadFixture (!$request.CredentialSupplied -and !$request.UseDefaultCredentials) "$CaseName supplied credentials."
  }
}

function global:Invoke-WebRequest {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [ValidateSet("Get", "Head")][string]$Method = "Get",
    [int]$TimeoutSec = -1,
    [int]$MaximumRedirection = -1,
    [switch]$UseBasicParsing,
    [hashtable]$Headers,
    [System.Management.Automation.PSCredential]$Credential,
    [switch]$UseDefaultCredentials,
    [string]$UserAgent,
    [string]$CertificateThumbprint,
    [string]$Certificate,
    [string]$SessionVariable,
    [switch]$SkipCertificateCheck
  )
  $requestUri = [string]$Uri
  $record = [ordered]@{
    Uri = $requestUri
    Method = $Method
    TimeoutSec = $TimeoutSec
    MaximumRedirection = $MaximumRedirection
    UseBasicParsing = [bool]$UseBasicParsing
    HeadersAuthorization = if ($Headers) { [string]$Headers["Authorization"] } else { "" }
    CredentialSupplied = $null -ne $Credential
    UseDefaultCredentials = [bool]$UseDefaultCredentials
    CertificateThumbprintSupplied = ![string]::IsNullOrEmpty($CertificateThumbprint)
    CertificateSupplied = ![string]::IsNullOrEmpty($Certificate)
    SessionVariableSupplied = ![string]::IsNullOrEmpty($SessionVariable)
    UserAgentSupplied = ![string]::IsNullOrEmpty($UserAgent)
    SkipCertificateCheck = [bool]$SkipCertificateCheck
  }
  [System.IO.File]::AppendAllText($logPath, (ConvertTo-Json -InputObject $record -Compress -Depth 4) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))

  $scenario = [Environment]::GetEnvironmentVariable($scenarioName, "Process")
  if ($scenario -eq "timeout") { throw [System.TimeoutException]::new("Synthetic request timeout") }

  if ($requestUri -ceq $expectedPageUrl) {
    if ($scenario -eq "home-redirect") {
      $response = [pscustomobject]@{ StatusCode = 302; Headers = @{ Location = "http://192.168.50.26:19090/" }; Content = "redirect" }
      $exception = [System.Net.WebException]::new("Synthetic redirect")
      $exception.Data["Response"] = $response
      throw $exception
    }
    if ($scenario -eq "home-503") {
      return [pscustomobject]@{ StatusCode = 503; Headers = @{}; Content = "unavailable" }
    }

    $html = $pageHtml
    if ($scenario -eq "missing-link") { $html = $html.Replace('<a href="./lan-ca.crl">CRL</a>', "") }
    if ($scenario -eq "unsafe-link") { $html = $html.Replace('href="./manifest.json"', 'href="https://untrusted.invalid/manifest.json"') }
    return [pscustomobject]@{ StatusCode = 200; Headers = @{}; Content = $html }
  }

  if ($scenario -eq "file-503" -and $requestUri.EndsWith("/manifest.json", [StringComparison]::OrdinalIgnoreCase)) {
    return [pscustomobject]@{ StatusCode = 503; Headers = @{}; Content = "unavailable" }
  }
  if ($scenario -eq "file-redirect" -and $requestUri.EndsWith("/lan-ca.crl", [StringComparison]::OrdinalIgnoreCase)) {
    $response = [pscustomobject]@{ StatusCode = 302; Headers = @{ Location = "http://192.168.50.26:19090/lan-ca.crl" }; Content = "redirect" }
    $exception = [System.Net.WebException]::new("Synthetic redirect")
    $exception.Data["Response"] = $response
    throw $exception
  }
  if ($Method -ne "Head") { throw "The synthetic checker requested a download instead of a HEAD probe: $requestUri" }
  return [pscustomobject]@{ StatusCode = 200; Headers = @{}; Content = "" }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null

  $success = Invoke-LanDownloadFixture -Scenario "success"
  Assert-LanDownloadFixture ($null -eq $success.Failure) "All public download links should pass. Output: $($success.Transcript)"
  Assert-LanDownloadFixture ($success.Transcript -match "PASS|HTTP 200|reachable|available") "Success output did not describe the reachability result."
  Assert-LanDownloadRequests $success 7 "Custom-port success"
  Assert-LanDownloadFixture ($success.Requests.Count -eq 6) "The page plus five public links should produce exactly six requests."
  Assert-LanDownloadFixture (@($success.Requests | Where-Object Method -eq "Get").Count -eq 1) "Only the landing page may use GET; files must not be downloaded."
  Assert-LanDownloadFixture (@($success.Requests | Where-Object Method -eq "Head").Count -eq 5) "Each of the five public files must be checked with HEAD."
  $expectedNames = @($expectedInstaller, "$expectedInstaller.sha256", "ca.cert.cer", "manifest.json", "lan-ca.crl")
  $expectedFileUrls = @($expectedNames | ForEach-Object { "$expectedPageUrl/$([System.Uri]::EscapeDataString($_))" } | Sort-Object)
  $actualFileUrls = @($success.Requests | Where-Object Method -eq "Head" | ForEach-Object { [string]$_.Uri } | Sort-Object)
  Assert-LanDownloadFixture (($actualFileUrls -join "`n") -ceq ($expectedFileUrls -join "`n")) "The five HEAD probes must exactly cover the installer, its checksum, CA certificate, manifest and CRL."
  Assert-LanDownloadFixture ($success.Transcript -match '(?i)(band|separate|independent|可信|SHA-?256)') "Success must remind users that HTTP reachability does not authenticate files and hashes need an independent source."
  Write-Host "PASS custom-port page and five files are checked anonymously with GET plus HEAD, without downloading content"

  $defaultTimeout = Invoke-LanDownloadFixture -Scenario "success" -UseDefaultTimeout
  Assert-LanDownloadFixture ($null -eq $defaultTimeout.Failure -and $defaultTimeout.Requests.Count -eq 6) "The default timeout path should complete all six reachability probes. Output: $($defaultTimeout.Transcript)"
  Assert-LanDownloadRequests $defaultTimeout 10 "Default timeout"
  foreach ($request in $defaultTimeout.Requests) {
    Assert-LanDownloadFixture ($request.TimeoutSec -eq 10) "The default timeout should be 10 seconds for every request."
  }
  Write-Host "PASS the default 10-second timeout applies to the page and all five file probes"

  foreach ($case in @(
    @{ Name = "HTTPS scheme"; Url = "https://192.168.50.25:19090/" },
    @{ Name = "non-private address"; Url = "http://8.8.8.8:19090/" },
    @{ Name = "hostname"; Url = "http://lan.example:19090/" },
    @{ Name = "implicit port"; Url = "http://192.168.50.25/" },
    @{ Name = "low port"; Url = "http://192.168.50.25:1023/" },
    @{ Name = "out-of-range port"; Url = "http://192.168.50.25:65536/" },
    @{ Name = "credentials"; Url = "http://user@192.168.50.25:19090/" },
    @{ Name = "path"; Url = "http://192.168.50.25:19090/nested" },
    @{ Name = "query"; Url = "http://192.168.50.25:19090/?token=synthetic" },
    @{ Name = "fragment"; Url = "http://192.168.50.25:19090/#fragment" }
  )) {
    $invalid = Invoke-LanDownloadFixture -Scenario "success" -Url $case.Url
    Assert-LanDownloadFixture ($null -ne $invalid.Failure) "$($case.Name) must be rejected."
    Assert-LanDownloadFixture ($invalid.Requests.Count -eq 0) "$($case.Name) reached Invoke-WebRequest before validation."
    Write-Host "PASS $($case.Name) URL is rejected before any request"
  }

  foreach ($invalidTimeout in @(0, 61)) {
    $invalid = Invoke-LanDownloadFixture -Scenario "success" -TimeoutSeconds $invalidTimeout
    Assert-LanDownloadFixture ($null -ne $invalid.Failure) "TimeoutSeconds=$invalidTimeout must be rejected."
    Assert-LanDownloadFixture ($invalid.Requests.Count -eq 0) "TimeoutSeconds=$invalidTimeout reached Invoke-WebRequest before validation."
    Write-Host "PASS TimeoutSeconds=$invalidTimeout is rejected before any request"
  }

  $homeUnavailable = Invoke-LanDownloadFixture -Scenario "home-503"
  Assert-LanDownloadFixture ($null -ne $homeUnavailable.Failure) "A non-200 landing page must fail."
  Assert-LanDownloadFixture ($homeUnavailable.Transcript -match "503|HTTP|page|landing") "The landing-page status failure was not classified."
  Assert-LanDownloadFixture ($homeUnavailable.Requests.Count -eq 1) "A failed landing page must not trigger file probes."
  Assert-LanDownloadRequests $homeUnavailable 7 "Landing page HTTP 503"
  Write-Host "PASS non-200 landing page fails before file probes"

  $homeRedirect = Invoke-LanDownloadFixture -Scenario "home-redirect"
  Assert-LanDownloadFixture ($null -ne $homeRedirect.Failure) "A redirected landing page must fail."
  Assert-LanDownloadFixture ($homeRedirect.Transcript -match "(?i)redirect|302|HTTP") "The landing-page redirect was not classified."
  Assert-LanDownloadFixture ($homeRedirect.Requests.Count -eq 1) "The landing-page redirect target must never be requested."
  Assert-LanDownloadRequests $homeRedirect 7 "Landing page redirect"
  Write-Host "PASS landing-page redirects fail without following the target"

  $fileUnavailable = Invoke-LanDownloadFixture -Scenario "file-503"
  Assert-LanDownloadFixture ($null -ne $fileUnavailable.Failure) "A non-200 public-file response must fail."
  Assert-LanDownloadFixture ($fileUnavailable.Transcript -match "503|HTTP|manifest|file") "The public-file status failure was not classified."
  Assert-LanDownloadFixture ($fileUnavailable.Requests[-1].Method -ceq "Head" -and $fileUnavailable.Requests[-1].Uri.EndsWith("/manifest.json")) "The manifest should be the mocked failing public-file probe."
  Assert-LanDownloadRequests $fileUnavailable 7 "Public file HTTP 503"
  Write-Host "PASS non-200 public-file HEAD fails"

  $fileRedirect = Invoke-LanDownloadFixture -Scenario "file-redirect"
  Assert-LanDownloadFixture ($null -ne $fileRedirect.Failure) "A redirected public-file response must fail."
  Assert-LanDownloadFixture ($fileRedirect.Transcript -match "(?i)redirect|302|HTTP") "The public-file redirect was not classified."
  Assert-LanDownloadFixture ($fileRedirect.Requests[-1].Method -ceq "Head" -and $fileRedirect.Requests[-1].Uri.EndsWith("/lan-ca.crl")) "The CRL should be the mocked redirecting public-file probe."
  Assert-LanDownloadFixture (!($fileRedirect.Requests | Where-Object { $_.Uri -match '192\.168\.50\.26' })) "The checker followed a public-file redirect target."
  Assert-LanDownloadRequests $fileRedirect 7 "Public file redirect"
  Write-Host "PASS public-file redirects fail without following the target"

  $timedOut = Invoke-LanDownloadFixture -Scenario "timeout"
  Assert-LanDownloadFixture ($null -ne $timedOut.Failure) "A timed-out endpoint must fail."
  Assert-LanDownloadFixture ($timedOut.Transcript -match "(?i)timeout|timed out") "The timeout result was not classified clearly."
  Assert-LanDownloadFixture ($timedOut.Requests.Count -eq 1) "A timed-out landing page must not trigger further requests."
  Assert-LanDownloadRequests $timedOut 7 "Endpoint timeout"
  Write-Host "PASS timeout produces a bounded failure"

  foreach ($scenario in @("missing-link", "unsafe-link")) {
    $invalidPage = Invoke-LanDownloadFixture -Scenario $scenario
    Assert-LanDownloadFixture ($null -ne $invalidPage.Failure) "$scenario landing page must fail validation."
    Assert-LanDownloadFixture ($invalidPage.Requests.Count -eq 1) "$scenario must be rejected before any file request."
    Assert-LanDownloadRequests $invalidPage 7 $scenario
    Write-Host "PASS $scenario landing page is rejected before file requests"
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
  if ($resolvedFixture.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase) -and $resolvedFixture.Contains("remoteassist-lan-download-test-")) {
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force -ErrorAction SilentlyContinue
  }
}
