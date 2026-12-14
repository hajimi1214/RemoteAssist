[CmdletBinding()]
param(
  [string]$ServerUrl = "",
  [string]$DownloadUrl = "",
  [ValidateRange(1, 300)]
  [int]$TimeoutSeconds = 30,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$script:lanPeerChecksCompleted = 0
$hasDownloadUrl = $PSBoundParameters.ContainsKey("DownloadUrl")
$checksExpected = if ($hasDownloadUrl) { 7 } else { 1 }
$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)

function Stop-LanPeerCheck([string]$Category) {
  throw [System.InvalidOperationException]::new($Category)
}

function Get-LanPeerHttpFailure([System.Management.Automation.ErrorRecord]$Record) {
  $exception = $Record.Exception
  $statusCode = 0
  $isTimeout = $false
  $isTlsFailure = $false
  while ($null -ne $exception) {
    $response = $null
    try { $response = $exception.Response } catch { }
    if ($null -eq $response) {
      try { $response = $exception.Data["Response"] } catch { }
    }
    if ($null -ne $response) {
      $statusProperty = $response.PSObject.Properties["StatusCode"]
      if ($statusProperty) { try { $statusCode = [int]$statusProperty.Value } catch { } }
    }
    if ($exception -is [System.Security.Authentication.AuthenticationException] -or
      ($exception -is [System.Net.WebException] -and
        $exception.Status -in @([System.Net.WebExceptionStatus]::TrustFailure, [System.Net.WebExceptionStatus]::SecureChannelFailure))) {
      $isTlsFailure = $true
    }
    if ($exception -is [System.TimeoutException] -or
      $exception -is [System.Threading.Tasks.TaskCanceledException] -or
      ($exception -is [System.Net.WebException] -and $exception.Status -eq [System.Net.WebExceptionStatus]::Timeout)) {
      $isTimeout = $true
    }
    $exception = $exception.InnerException
  }

  if (($statusCode -ge 300 -and $statusCode -lt 400) -or $Record.FullyQualifiedErrorId -match "MaximumRedirectExceeded") { return "redirect" }
  if ($statusCode -ne 0) { return "http_status_$statusCode" }
  if ($isTlsFailure) { return "tls_validation" }
  if ($isTimeout) { return "timeout" }
  return "connection_failed"
}

function Get-LanPeerTimeoutBudget {
  $remainingSeconds = ($deadline - [DateTime]::UtcNow).TotalSeconds
  $timeout = [int][Math]::Floor($remainingSeconds)
  if ($timeout -lt 1) { Stop-LanPeerCheck "timeout" }
  return [Math]::Min(10, $timeout)
}

function Invoke-LanPeerRequest([string]$Uri, [string]$Method, [bool]$RequireHealthStatus = $false) {
  $requestTimeout = Get-LanPeerTimeoutBudget
  $request = @{
    Uri = $Uri
    Method = $Method
    TimeoutSec = $requestTimeout
    MaximumRedirection = 0
    UseBasicParsing = $true
    UseDefaultCredentials = $false
    ErrorAction = "Stop"
  }
  $invokeCommand = Get-Command Invoke-WebRequest -ErrorAction Stop
  if ($invokeCommand.Parameters.ContainsKey("OperationTimeoutSeconds")) {
    $request.OperationTimeoutSeconds = $requestTimeout
  }

  try {
    $response = Invoke-WebRequest @request
  } catch {
    Stop-LanPeerCheck (Get-LanPeerHttpFailure $_)
  }
  if ([DateTime]::UtcNow -ge $deadline) { Stop-LanPeerCheck "timeout" }

  $statusCode = 0
  try { $statusCode = [int]$response.StatusCode } catch { }
  if ($statusCode -ge 300 -and $statusCode -lt 400) { Stop-LanPeerCheck "redirect" }
  if ($statusCode -ne 200) { Stop-LanPeerCheck "http_status_$statusCode" }

  if ($RequireHealthStatus) {
    $healthDocument = $null
    try {
      $healthDocument = ConvertFrom-Json -InputObject ([string]$response.Content) -ErrorAction Stop
    } catch {
      Stop-LanPeerCheck "invalid_json"
    }
    $statusProperty = if ($null -ne $healthDocument) { $healthDocument.PSObject.Properties["status"] } else { $null }
    if ($healthDocument -is [System.Array] -or $null -eq $statusProperty -or
      $statusProperty.Value -isnot [string] -or [string]$statusProperty.Value -cne "ok") {
      Stop-LanPeerCheck "unexpected_status"
    }
  }

  $script:lanPeerChecksCompleted++
  return $response
}

function Resolve-LanPeerServerUri([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { Stop-LanPeerCheck "invalid_signaling_url" }
  $address = $Value.Trim()
  $uri = $null
  if ($address -notmatch '^https://[^/?#@]+/?$' -or
    ![System.Uri]::TryCreate($address, [System.UriKind]::Absolute, [ref]$uri) -or
    $uri.Scheme -cne "https" -or ![string]::IsNullOrEmpty($uri.UserInfo) -or
    $uri.AbsolutePath -cne "/" -or ![string]::IsNullOrEmpty($uri.Query) -or
    ![string]::IsNullOrEmpty($uri.Fragment)) {
    Stop-LanPeerCheck "invalid_signaling_url"
  }
  return $uri
}

function Resolve-LanPeerDownloadUrl([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { Stop-LanPeerCheck "invalid_download_url" }
  $match = [regex]::Match($Value.Trim(), '^http://(?<host>[0-9]{1,3}(?:\.[0-9]{1,3}){3}):(?<port>[0-9]{1,5})/?$')
  if (!$match.Success) { Stop-LanPeerCheck "invalid_download_url" }

  $address = $null
  if (![System.Net.IPAddress]::TryParse($match.Groups["host"].Value, [ref]$address) -or
    $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or
    $address.ToString() -cne $match.Groups["host"].Value) {
    Stop-LanPeerCheck "invalid_download_url"
  }
  $bytes = $address.GetAddressBytes()
  $isPrivateLan = $bytes[0] -eq 10 -or
    ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
    ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
  if (!$isPrivateLan) { Stop-LanPeerCheck "non_private_address" }

  $port = 0
  $portText = $match.Groups["port"].Value
  if (![int]::TryParse($portText, [ref]$port) -or $port -lt 1024 -or $port -gt 65535 -or $portText -cne [string]$port) {
    Stop-LanPeerCheck "invalid_download_port"
  }
  return "http://$($address.ToString()):$port"
}

function Get-LanPeerDownloadFiles([string]$PageContent) {
  $linkNames = @()
  foreach ($anchor in [regex]::Matches($PageContent, '(?is)<a\b[^>]*>')) {
    $href = [regex]::Match($anchor.Value, '(?is)\shref\s*=\s*(?:"(?<double>[^"]*)"|''(?<single>[^'']*)''|(?<bare>[^\s>]+))')
    if (!$href.Success) { continue }

    $value = $href.Groups["double"].Value
    if (!$href.Groups["single"].Success -and !$href.Groups["double"].Success) { $value = $href.Groups["bare"].Value }
    elseif ($href.Groups["single"].Success) { $value = $href.Groups["single"].Value }
    $value = [System.Net.WebUtility]::HtmlDecode($value)
    if ($value -notmatch '^\./(?<name>[A-Za-z0-9][A-Za-z0-9._-]*)$') { Stop-LanPeerCheck "invalid_download_page" }
    $linkNames += $Matches["name"]
  }

  $installerNames = @($linkNames | Where-Object { $_ -cmatch '^RemoteAssist_.+\.exe$' })
  if ($installerNames.Count -ne 1) { Stop-LanPeerCheck "invalid_download_page" }
  $installerName = [string]$installerNames[0]
  $expectedNames = @($installerName, "$installerName.sha256", "ca.cert.cer", "manifest.json", "lan-ca.crl")
  if ($linkNames.Count -ne 5 -or (@($linkNames | Select-Object -Unique).Count -ne 5) -or
    @($expectedNames | Where-Object { $linkNames -cnotcontains $_ }).Count -gt 0 -or
    @($linkNames | Where-Object { $expectedNames -cnotcontains $_ }).Count -gt 0) {
    Stop-LanPeerCheck "invalid_download_page"
  }
  return $expectedNames
}

function Get-LanPeerNextStep([object]$Failure) {
  if ([string]::IsNullOrEmpty([string]$Failure)) {
    return "可继续执行登录或下载预检。"
  }
  switch ([string]$Failure) {
    "tls_validation" { return "先运行 check-lan-client-trust.ps1 检查 CA 指纹和当前用户信任状态。" }
    "timeout" { return "检查主机地址、端口、网络和防火墙。" }
    "connection_failed" { return "检查主机地址、端口、网络和防火墙。" }
    "http_status_503" { return "检查主机服务和数据库状态后重试。" }
    "unexpected_status" { return "检查主机服务和数据库状态后重试。" }
    default { return "根据错误类别检查 LAN 服务配置后重试。" }
  }
}

function Write-LanPeerResult([string]$Status, [object]$Signaling, [object]$Download, [bool]$Healthy, [object]$Failure) {
  $result = [ordered]@{
    status = $Status
    healthy = $Healthy
    signaling = $Signaling
    download = $Download
    checksCompleted = $script:lanPeerChecksCompleted
    checksExpected = $checksExpected
    error = $Failure
  }
  if ($Json) {
    $result.nextStep = Get-LanPeerNextStep $Failure
    $result | ConvertTo-Json -Depth 5 -Compress | Write-Output
  } else {
    # Keep the human-readable result useful at a terminal while limiting it to
    # safe status categories. Do not echo the requested URLs, response bodies,
    # or exception text; the JSON mode remains the machine-readable contract.
    Write-Output "LAN peer preflight (read-only)"
    Write-Output ("Status: {0}" -f $Status)
    Write-Output ("Signaling: {0}" -f $Signaling.status)
    Write-Output ("Download: {0}" -f $Download.status)
    Write-Output ("Checks completed: {0}/{1}" -f $script:lanPeerChecksCompleted, $checksExpected)
    Write-Output ("Next step: {0}" -f (Get-LanPeerNextStep $Failure))
    if (![string]::IsNullOrEmpty([string]$Failure)) {
      Write-Output ("Error category: {0}" -f [string]$Failure)
    }
  }
  if (!$Healthy) { exit 1 }
  if (!$Json) { exit 0 }
}

$signalingResult = [ordered]@{ status = "NOT_RUN"; error = $null }
$downloadResult = if ($hasDownloadUrl) {
  [ordered]@{ status = "NOT_RUN"; checksCompleted = 0; checksExpected = 6; error = $null }
} else {
  [ordered]@{ status = "SKIPPED"; checksCompleted = 0; checksExpected = 0; error = $null }
}

# Validate both supplied addresses before sending any network request.
try {
  $serverUri = Resolve-LanPeerServerUri $ServerUrl
  $downloadBaseUrl = if ($hasDownloadUrl) { Resolve-LanPeerDownloadUrl $DownloadUrl } else { $null }
} catch {
  $category = [string]$_.Exception.Message
  if ($category -notmatch '\A[a-z][a-z0-9_]*\z') { $category = "invalid_signaling_url" }
  if ($category -eq "invalid_signaling_url") { $signalingResult.error = $category }
  elseif ($hasDownloadUrl) { $downloadResult.error = $category }
  $topStatus = "ERROR"
  Write-LanPeerResult $topStatus $signalingResult $downloadResult $false $category
  return
}

$healthUrl = $serverUri.GetLeftPart([System.UriPartial]::Authority) + "/healthz"
try {
  [void](Invoke-LanPeerRequest $healthUrl "Get" $true)
  $signalingResult = [ordered]@{ status = "HEALTHY"; error = $null }
} catch {
  $category = [string]$_.Exception.Message
  if ($category -notmatch '\A[a-z][a-z0-9_]*\z') { $category = "connection_failed" }
  $signalingResult = [ordered]@{ status = "ERROR"; error = $category }
}

if ($hasDownloadUrl) {
  try {
    $page = Invoke-LanPeerRequest $downloadBaseUrl "Get"
    $fileNames = @(Get-LanPeerDownloadFiles ([string]$page.Content))
    foreach ($fileName in $fileNames) {
      $fileUrl = "$downloadBaseUrl/$([System.Uri]::EscapeDataString($fileName))"
      [void](Invoke-LanPeerRequest $fileUrl "Head")
    }
    $downloadResult = [ordered]@{ status = "HEALTHY"; checksCompleted = 6; checksExpected = 6; error = $null }
  } catch {
    $category = [string]$_.Exception.Message
    if ($category -notmatch '\A[a-z][a-z0-9_]*\z') { $category = "connection_failed" }
    $downloadResult = [ordered]@{
      status = "ERROR"
      checksCompleted = [Math]::Max(0, $script:lanPeerChecksCompleted - $(if ($signalingResult.status -eq "HEALTHY") { 1 } else { 0 }))
      checksExpected = 6
      error = $category
    }
  }
}

if ($signalingResult.status -ne "HEALTHY") {
  Write-LanPeerResult "ERROR" $signalingResult $downloadResult $false $signalingResult.error
  return
}
if ($hasDownloadUrl -and $downloadResult.status -ne "HEALTHY") {
  Write-LanPeerResult "DEGRADED" $signalingResult $downloadResult $false $downloadResult.error
  return
}
Write-LanPeerResult "HEALTHY" $signalingResult $downloadResult $true $null
if (!$Json) { exit 0 }
