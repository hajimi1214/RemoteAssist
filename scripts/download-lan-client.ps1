[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$DownloadUrl,
  [Parameter(Mandatory = $true)]
  [string]$InstallerName,
  [Parameter(Mandatory = $true)]
  [string]$InstallerSha256,
  [Parameter(Mandatory = $true)]
  [string]$CertificateName,
  [Parameter(Mandatory = $true)]
  [string]$CertificateSha256,
  [Parameter(Mandatory = $true)]
  [string]$OutputDirectory,
  [ValidateRange(1, 120)]
  [int]$TimeoutSeconds = 30
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($DownloadUrl)) {
  throw "DownloadUrl must be an HTTP root URL with an explicit LAN port."
}

$urlMatch = [regex]::Match($DownloadUrl.Trim(), '^http://(?<host>[0-9]{1,3}(?:\.[0-9]{1,3}){3}):(?<port>[0-9]{1,5})/?$')
if (!$urlMatch.Success) {
  throw "DownloadUrl must be an HTTP root URL with a canonical IPv4 address and explicit port, without credentials, path, query, or fragment."
}

$address = $null
if (![System.Net.IPAddress]::TryParse($urlMatch.Groups['host'].Value, [ref]$address) -or
  $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or
  $address.ToString() -cne $urlMatch.Groups['host'].Value) {
  throw "DownloadUrl must use a canonical IPv4 address."
}

$addressBytes = $address.GetAddressBytes()
$isPrivateLan = $addressBytes[0] -eq 10 -or
  ($addressBytes[0] -eq 172 -and $addressBytes[1] -ge 16 -and $addressBytes[1] -le 31) -or
  ($addressBytes[0] -eq 192 -and $addressBytes[1] -eq 168)
if (!$isPrivateLan) { throw "DownloadUrl must use an RFC1918 private IPv4 address." }

$port = 0
$portText = $urlMatch.Groups['port'].Value
if (![int]::TryParse($portText, [ref]$port) -or
  $port -lt 1024 -or $port -gt 65535 -or
  $portText -cne [string]$port) {
  throw "DownloadUrl must use an explicit TCP port between 1024 and 65535."
}

foreach ($fileName in @($InstallerName, $CertificateName)) {
  if ($fileName -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._-]{0,199}\z') {
    throw "Download file names must be simple names without path separators or special characters."
  }
}
if ($InstallerName -cnotmatch '\ARemoteAssist_.+\.exe\z') {
  throw "InstallerName must identify a RemoteAssist .exe installer."
}
if ($CertificateName -cnotmatch '\.cer\z') {
  throw "CertificateName must identify a public .cer certificate file."
}
if ($InstallerName -ceq $CertificateName) {
  throw "InstallerName and CertificateName must be different files."
}

foreach ($hash in @($InstallerSha256, $CertificateSha256)) {
  if ($hash -cnotmatch '\A[0-9a-fA-F]{64}\z') {
    throw "Expected SHA-256 values must contain exactly 64 hexadecimal characters."
  }
}
if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
  throw "OutputDirectory must name a directory."
}

$baseUrl = "http://$($address.ToString()):$port"
$outputPath = [System.IO.Path]::GetFullPath($OutputDirectory)
$installerPath = Join-Path $outputPath $InstallerName
$certificatePath = Join-Path $outputPath $CertificateName
if ($installerPath -ceq $certificatePath) { throw "Download file names must be different." }

$outputDirectoryExisted = Test-Path -LiteralPath $outputPath
if ($outputDirectoryExisted -and !(Test-Path -LiteralPath $outputPath -PathType Container)) {
  throw "OutputDirectory is not a directory."
}
if ((Test-Path -LiteralPath $installerPath) -or (Test-Path -LiteralPath $certificatePath)) {
  throw "Refusing to overwrite an existing installer or certificate in OutputDirectory."
}

if ($PSVersionTable.PSEdition -eq "Desktop") { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop }

$maximumFileSizeBytes = 2147483648L
$handler = $null
$client = $null
$temporaryInstallerPath = Join-Path $outputPath (".$InstallerName.$([Guid]::NewGuid().ToString('N')).download")
$temporaryCertificatePath = Join-Path $outputPath (".$CertificateName.$([Guid]::NewGuid().ToString('N')).download")
$publishedPaths = New-Object 'System.Collections.Generic.List[string]'

function Save-LanDownload([System.Net.Http.HttpClient]$HttpClient, [string]$Uri, [string]$Path, [string]$Label) {
  $timeout = [System.Threading.CancellationTokenSource]::new()
  $request = $null
  $response = $null
  $responseStream = $null
  $fileStream = $null
  try {
    $timeout.CancelAfter([TimeSpan]::FromSeconds($TimeoutSeconds))
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $Uri)
    $response = $HttpClient.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $timeout.Token).GetAwaiter().GetResult()
    if ($response.StatusCode -ne [System.Net.HttpStatusCode]::OK) {
      $statusCode = [int]$response.StatusCode
      if ($statusCode -ge 300 -and $statusCode -lt 400) {
        throw "$Label redirected (HTTP $statusCode); redirects are not followed."
      }
      throw "$Label returned HTTP $statusCode; expected HTTP 200."
    }
    if ($null -ne $response.Content.Headers.ContentLength -and
        $response.Content.Headers.ContentLength -gt $maximumFileSizeBytes) {
      throw "$Label is larger than the 2 GiB download limit."
    }

    $responseStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $fileStream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    $buffer = New-Object byte[] 65536
    $totalBytes = 0L
    while ($true) {
      $read = $responseStream.ReadAsync($buffer, 0, $buffer.Length, $timeout.Token).GetAwaiter().GetResult()
      if ($read -eq 0) { break }
      $totalBytes += $read
      if ($totalBytes -gt $maximumFileSizeBytes) { throw "$Label is larger than the 2 GiB download limit." }
      $fileStream.Write($buffer, 0, $read)
    }
  } catch [System.OperationCanceledException] {
    throw "$Label timed out after $TimeoutSeconds seconds."
  } catch [System.Net.Http.HttpRequestException] {
    throw "$Label could not be reached. Check the host, service, and LAN connectivity."
  } finally {
    if ($fileStream) { $fileStream.Dispose() }
    if ($responseStream) { $responseStream.Dispose() }
    if ($response) { $response.Dispose() }
    if ($request) { $request.Dispose() }
    $timeout.Dispose()
  }
}

function Get-FileSha256([string]$Path) {
  $algorithm = [System.Security.Cryptography.SHA256]::Create()
  $stream = $null
  try {
    $stream = [System.IO.File]::OpenRead($Path)
    return [System.BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
  } finally {
    if ($stream) { $stream.Dispose() }
    $algorithm.Dispose()
  }
}

try {
  New-Item -ItemType Directory -Path $outputPath -Force | Out-Null

  $handler = [System.Net.Http.HttpClientHandler]::new()
  $handler.AllowAutoRedirect = $false
  $handler.UseDefaultCredentials = $false
  $handler.Credentials = $null
  $handler.UseCookies = $false
  $handler.UseProxy = $false
  $client = [System.Net.Http.HttpClient]::new($handler)
  $client.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan

  Save-LanDownload -HttpClient $client -Uri "$baseUrl/$([System.Uri]::EscapeDataString($InstallerName))" -Path $temporaryInstallerPath -Label "LAN installer"
  Save-LanDownload -HttpClient $client -Uri "$baseUrl/$([System.Uri]::EscapeDataString($CertificateName))" -Path $temporaryCertificatePath -Label "LAN CA certificate"

  $actualInstallerHash = Get-FileSha256 $temporaryInstallerPath
  if ($actualInstallerHash -cne $InstallerSha256.ToLowerInvariant()) {
    throw "Downloaded installer SHA-256 does not match the independently supplied value."
  }
  $actualCertificateHash = Get-FileSha256 $temporaryCertificatePath
  if ($actualCertificateHash -cne $CertificateSha256.ToLowerInvariant()) {
    throw "Downloaded CA SHA-256 does not match the independently supplied value."
  }

  # Keep each move on the destination volume so the verified files appear atomically.
  [System.IO.File]::Move($temporaryInstallerPath, $installerPath)
  $publishedPaths.Add($installerPath)
  [System.IO.File]::Move($temporaryCertificatePath, $certificatePath)
  $publishedPaths.Add($certificatePath)

  Write-Output "Verified installer and public CA SHA-256 values match the independently supplied fingerprints. Files saved to '$outputPath'. The certificate was not installed and the installer was not run."
} catch {
  foreach ($path in $publishedPaths) {
    if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
  }
  throw
} finally {
  if ($client) { $client.Dispose() }
  elseif ($handler) { $handler.Dispose() }
  foreach ($path in @($temporaryInstallerPath, $temporaryCertificatePath)) {
    if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
  }
  if (!$outputDirectoryExisted -and (Test-Path -LiteralPath $outputPath -PathType Container)) {
    $remaining = @(Get-ChildItem -LiteralPath $outputPath -Force -ErrorAction SilentlyContinue)
    if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $outputPath -Force -ErrorAction SilentlyContinue }
  }
}
