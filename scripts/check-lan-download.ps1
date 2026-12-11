[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$DownloadUrl,
  [ValidateRange(1, 60)]
  [int]$TimeoutSeconds = 10,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$script:lanDownloadChecksCount = 0
$script:lanDownloadExpectedChecksCount = 6
$script:lanDownloadFailureCategory = "check_failed"

function Get-LanDownloadNextStep([string]$Category) {
  if ([string]::IsNullOrEmpty($Category)) {
    return "继续通过独立可信渠道核对安装程序和 CA 的 SHA-256，再信任证书或运行安装程序。"
  }
  if ($Category -cmatch '\Ahttp_status_[0-9]+\z') {
    return "检查下载服务是否直接返回 HTTP 200，并确认所需公开文件可用。"
  }
  switch ($Category) {
    "invalid_url" { return "确认使用下载页的私网 IPv4 根地址和显式 TCP 端口。" }
    "non_private_address" { return "使用 RFC1918 私网 IPv4 地址运行局域网预检。" }
    "invalid_port" { return "确认使用 1024 到 65535 范围内的显式 TCP 端口。" }
    "invalid_page" { return "检查下载服务和页面是否列出一个安装程序及其 SHA-256、CA 证书、manifest 和 CRL 文件。" }
    "redirect" { return "检查下载服务响应是否直接提供所需页面和文件；预检不会跟随重定向。" }
    "timeout" { return "核对主机地址、端口、网络和防火墙。" }
    "connection_failed" { return "核对主机地址、端口、网络和防火墙。" }
    default { return "检查局域网下载地址和服务配置后重试。" }
  }
}

function Stop-LanDownloadCheck([string]$Category, [string]$Message) {
  $script:lanDownloadFailureCategory = $Category
  throw $Message
}

try {
  if ([string]::IsNullOrWhiteSpace($DownloadUrl)) {
    Stop-LanDownloadCheck "invalid_url" "DownloadUrl must be an HTTP root URL with an explicit LAN port."
  }

  $serverAddress = $DownloadUrl.Trim()
  $urlMatch = [regex]::Match($serverAddress, '^http://(?<host>[0-9]{1,3}(?:\.[0-9]{1,3}){3}):(?<port>[0-9]{1,5})/?$')
  if (!$urlMatch.Success) {
    Stop-LanDownloadCheck "invalid_url" "DownloadUrl must be an HTTP root URL with a canonical IPv4 address and explicit port, without credentials, path, query, or fragment."
  }

  $address = $null
  if (![System.Net.IPAddress]::TryParse($urlMatch.Groups['host'].Value, [ref]$address) -or
    $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or
    $address.ToString() -cne $urlMatch.Groups['host'].Value) {
    Stop-LanDownloadCheck "invalid_url" "DownloadUrl must use a canonical IPv4 address."
  }

  $bytes = $address.GetAddressBytes()
  $isPrivateLan = $bytes[0] -eq 10 -or
    ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
    ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
  if (!$isPrivateLan) { Stop-LanDownloadCheck "non_private_address" "DownloadUrl must use an RFC1918 private IPv4 address." }

  $port = 0
  $portText = $urlMatch.Groups['port'].Value
  if (![int]::TryParse($portText, [ref]$port) -or
    $port -lt 1024 -or $port -gt 65535 -or
    $portText -cne [string]$port) {
    Stop-LanDownloadCheck "invalid_port" "DownloadUrl must use an explicit TCP port between 1024 and 65535."
  }

  $baseUrl = "http://$($address.ToString()):$port"

function Get-LanDownloadHttpStatus($Record) {
  $exception = $Record.Exception
  while ($null -ne $exception) {
    $response = $null
    try { $response = $exception.Response } catch { }
    if ($null -eq $response) {
      try { $response = $exception.Data["Response"] } catch { }
    }
    if ($null -ne $response) {
      $statusProperty = $response.PSObject.Properties["StatusCode"]
      if ($statusProperty) {
        try { return [int]$statusProperty.Value } catch { }
      }
    }
    $exception = $exception.InnerException
  }
  return 0
}

function Test-LanDownloadTimeout($Record) {
  $exception = $Record.Exception
  while ($null -ne $exception) {
    if ($exception -is [System.TimeoutException] -or
      $exception -is [System.Threading.Tasks.TaskCanceledException] -or
      ($exception -is [System.Net.WebException] -and $exception.Status -eq [System.Net.WebExceptionStatus]::Timeout)) {
      return $true
    }
    $exception = $exception.InnerException
  }
  return $false
}

function Invoke-LanDownloadRequest([string]$Uri, [string]$Method, [string]$Label) {
  $request = @{
    Uri = $Uri
    Method = $Method
    TimeoutSec = $TimeoutSeconds
    MaximumRedirection = 0
    UseBasicParsing = $true
    UseDefaultCredentials = $false
    ErrorAction = "Stop"
  }
  if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey("OperationTimeoutSeconds")) {
    $request.OperationTimeoutSeconds = $TimeoutSeconds
  }

  $response = $null
  try {
    $response = Invoke-WebRequest @request
  } catch {
    $statusCode = Get-LanDownloadHttpStatus $_
    if (($statusCode -ge 300 -and $statusCode -lt 400) -or $_.FullyQualifiedErrorId -match "MaximumRedirectExceeded") {
      Stop-LanDownloadCheck "redirect" "$Label redirected; redirects are not followed."
    }
    if ($statusCode -ne 0) {
      Stop-LanDownloadCheck ("http_status_{0}" -f $statusCode) ("{0} returned HTTP {1}; expected HTTP 200." -f $Label, $statusCode)
    }
    if (Test-LanDownloadTimeout $_) {
      Stop-LanDownloadCheck "timeout" ("{0} timed out after {1} seconds." -f $Label, $TimeoutSeconds)
    }
    Stop-LanDownloadCheck "connection_failed" "$Label could not be reached. Check the host, service, and LAN connectivity."
  }

  $statusCode = 0
  try { $statusCode = [int]$response.StatusCode } catch { }
  if ($statusCode -ge 300 -and $statusCode -lt 400) {
    Stop-LanDownloadCheck "redirect" ("{0} redirected (HTTP {1}); redirects are not followed." -f $Label, $statusCode)
  }
  if ($statusCode -ne 200) {
    Stop-LanDownloadCheck ("http_status_{0}" -f $statusCode) ("{0} returned HTTP {1}; expected HTTP 200." -f $Label, $statusCode)
  }
  return $response
}

$pageResponse = Invoke-LanDownloadRequest -Uri $baseUrl -Method "Get" -Label "LAN download page"
$script:lanDownloadChecksCount++
$pageContent = [string]$pageResponse.Content
$linkNames = @()
foreach ($anchor in [regex]::Matches($pageContent, '(?is)<a\b[^>]*>')) {
  $href = [regex]::Match($anchor.Value, '(?is)\shref\s*=\s*(?:"(?<double>[^"]*)"|''(?<single>[^'']*)''|(?<bare>[^\s>]+))')
  if (!$href.Success) { continue }

  $value = $href.Groups['double'].Value
  if (!$href.Groups['single'].Success -and !$href.Groups['double'].Success) { $value = $href.Groups['bare'].Value }
  elseif ($href.Groups['single'].Success) { $value = $href.Groups['single'].Value }
  $value = [System.Net.WebUtility]::HtmlDecode($value)
  if ($value -notmatch '^\./(?<name>[A-Za-z0-9][A-Za-z0-9._-]*)$') {
    Stop-LanDownloadCheck "invalid_page" "LAN download page contains an unsafe or non-relative file link."
  }
  $linkNames += $Matches['name']
}

$installerNames = @($linkNames | Where-Object { $_ -cmatch '^RemoteAssist_.+\.exe$' })
if ($installerNames.Count -ne 1) {
  Stop-LanDownloadCheck "invalid_page" "LAN download page must contain exactly one RemoteAssist installer link."
}
$installerName = [string]$installerNames[0]
$expectedNames = @($installerName, "$installerName.sha256", "ca.cert.cer", "manifest.json", "lan-ca.crl")
if ($linkNames.Count -ne $expectedNames.Count -or
  (@($linkNames | Select-Object -Unique).Count -ne $expectedNames.Count) -or
  @($expectedNames | Where-Object { $linkNames -cnotcontains $_ }).Count -gt 0 -or
  @($linkNames | Where-Object { $expectedNames -cnotcontains $_ }).Count -gt 0) {
  Stop-LanDownloadCheck "invalid_page" "LAN download page must link exactly once to the installer, its SHA-256 file, ca.cert.cer, manifest.json, and lan-ca.crl."
}

foreach ($name in $expectedNames) {
  $fileUrl = "$baseUrl/$([System.Uri]::EscapeDataString($name))"
  [void](Invoke-LanDownloadRequest -Uri $fileUrl -Method "Head" -Label "LAN public file '$name'")
  $script:lanDownloadChecksCount++
}

if ($Json) {
  [ordered]@{
    status = "HEALTHY"
    healthy = $true
    checksCount = $script:lanDownloadChecksCount
    expectedChecksCount = $script:lanDownloadExpectedChecksCount
    error = $null
    nextStep = (Get-LanDownloadNextStep $null)
  } | ConvertTo-Json -Depth 4 -Compress | Write-Output
} else {
  Write-Output "PASS: LAN download page and all five public files returned HTTP 200 from $baseUrl. This confirms reachability only; it does not verify HTTPS, certificate trust, file authenticity, or WebRTC. Independently compare the installer and CA SHA-256 over a trusted channel before trusting or running downloaded files."
}
} catch {
  if (!$Json) { throw }
  [ordered]@{
    status = "ERROR"
    healthy = $false
    checksCount = $script:lanDownloadChecksCount
    expectedChecksCount = $script:lanDownloadExpectedChecksCount
    error = $script:lanDownloadFailureCategory
    nextStep = (Get-LanDownloadNextStep $script:lanDownloadFailureCategory)
  } | ConvertTo-Json -Depth 4 -Compress | Write-Output
  exit 1
}
