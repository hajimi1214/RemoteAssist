$ErrorActionPreference = "Stop"
$handler = $null
$client = $null
$request = $null
$response = $null
$responseStream = $null
$bodyBytes = $null
$timeout = $null
$exitCode = 1
try {
  if ($PSVersionTable.PSEdition -eq "Desktop") { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop }
  $url = [Console]::In.ReadLine()
  $uri = $null
  if ([string]::IsNullOrEmpty($url) -or ![Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -cne "https") {
    throw "invalid_health_url"
  }
  $handler = [System.Net.Http.HttpClientHandler]::new()
  $handler.AllowAutoRedirect = $false
  $handler.UseDefaultCredentials = $false
  $handler.Credentials = $null
  $client = [System.Net.Http.HttpClient]::new($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(8)
  $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $uri)
  $timeout = [System.Threading.CancellationTokenSource]::new()
  $timeout.CancelAfter([TimeSpan]::FromSeconds(8))
  $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $timeout.Token).GetAwaiter().GetResult()
  if ($response.StatusCode -eq [System.Net.HttpStatusCode]::OK -and
      ($null -eq $response.Content.Headers.ContentLength -or $response.Content.Headers.ContentLength -le 4096)) {
    $responseStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $bodyBytes = [System.IO.MemoryStream]::new()
    $buffer = New-Object byte[] 1024
    $bodyTooLarge = $false
    while ($true) {
      $read = $responseStream.ReadAsync($buffer, 0, $buffer.Length, $timeout.Token).GetAwaiter().GetResult()
      if ($read -eq 0) { break }
      if ($bodyBytes.Length + $read -gt 4096) { $bodyTooLarge = $true; break }
      $bodyBytes.Write($buffer, 0, $read)
    }
    if (!$bodyTooLarge) {
      $body = [System.Text.UTF8Encoding]::new($false, $true).GetString($bodyBytes.ToArray())
      $payload = ConvertFrom-Json -InputObject $body -ErrorAction Stop
      $statusProperty = if ($null -ne $payload -and $payload -isnot [System.Array]) { $payload.PSObject.Properties["status"] } else { $null }
      if ($null -ne $statusProperty -and $statusProperty.Value -is [string] -and $statusProperty.Value -ceq "ok") { $exitCode = 0 }
    }
  }
} catch {
  $exitCode = 1
} finally {
  if ($responseStream) { $responseStream.Dispose() }
  if ($bodyBytes) { $bodyBytes.Dispose() }
  if ($response) { $response.Dispose() }
  if ($request) { $request.Dispose() }
  if ($client) { $client.Dispose() }
  elseif ($handler) { $handler.Dispose() }
  if ($timeout) { $timeout.Dispose() }
}
exit $exitCode
