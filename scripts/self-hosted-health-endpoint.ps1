function Resolve-HealthCheckUri([string]$HealthCheckUrl) {
  $parsedHealthCheckUri = $null
  $hasHealthCheckUri = $HealthCheckUrl -ceq $HealthCheckUrl.Trim() -and
    [Uri]::TryCreate($HealthCheckUrl, [UriKind]::Absolute, [ref]$parsedHealthCheckUri)
  if (!$hasHealthCheckUri -or $parsedHealthCheckUri.Scheme -cne "https" -or
      !$parsedHealthCheckUri.AbsolutePath.EndsWith("/healthz", [StringComparison]::Ordinal) -or
      ![string]::IsNullOrEmpty($parsedHealthCheckUri.UserInfo) -or
      ![string]::IsNullOrEmpty($parsedHealthCheckUri.Query) -or
      ![string]::IsNullOrEmpty($parsedHealthCheckUri.Fragment) -or
      $HealthCheckUrl.Contains("?") -or $HealthCheckUrl.Contains("#")) {
    throw "Health check URL must be an absolute HTTPS URL ending in /healthz without user information, query, or fragment."
  }
  return $parsedHealthCheckUri
}

function Test-HealthEndpoint([Uri]$Uri) {
  $handler = $null
  $client = $null
  $request = $null
  $response = $null
  $responseStream = $null
  $bodyBytes = $null
  $timeout = $null
  try {
    if ($PSVersionTable.PSEdition -eq "Desktop") { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop }
    $handler = New-HealthEndpointHandler
    $handler.AllowAutoRedirect = $false
    $handler.UseDefaultCredentials = $false
    $handler.Credentials = $null
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(8)
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $Uri)
    $timeout = [System.Threading.CancellationTokenSource]::new()
    $timeout.CancelAfter([TimeSpan]::FromSeconds(8))
    $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $timeout.Token).GetAwaiter().GetResult()
    if ($response.StatusCode -ne [System.Net.HttpStatusCode]::OK -or
        ($null -ne $response.Content.Headers.ContentLength -and $response.Content.Headers.ContentLength -gt 4096)) {
      return $false
    }

    $responseStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $bodyBytes = [System.IO.MemoryStream]::new()
    $buffer = New-Object byte[] 1024
    while ($true) {
      $read = $responseStream.ReadAsync($buffer, 0, $buffer.Length, $timeout.Token).GetAwaiter().GetResult()
      if ($read -eq 0) { break }
      if ($bodyBytes.Length + $read -gt 4096) { return $false }
      $bodyBytes.Write($buffer, 0, $read)
    }

    $body = [System.Text.UTF8Encoding]::new($false, $true).GetString($bodyBytes.ToArray())
    $payload = ConvertFrom-Json -InputObject $body -ErrorAction Stop
    $statusProperty = if ($null -ne $payload -and $payload -isnot [System.Array]) { $payload.PSObject.Properties["status"] } else { $null }
    return ($null -ne $statusProperty -and $statusProperty.Value -is [string] -and $statusProperty.Value -ceq "ok")
  } catch {
    return $false
  } finally {
    if ($responseStream) { $responseStream.Dispose() }
    if ($bodyBytes) { $bodyBytes.Dispose() }
    if ($response) { $response.Dispose() }
    if ($request) { $request.Dispose() }
    if ($client) { $client.Dispose() }
    elseif ($handler) { $handler.Dispose() }
    if ($timeout) { $timeout.Dispose() }
  }
}

if (!(Get-Command New-HealthEndpointHandler -ErrorAction SilentlyContinue)) {
  function New-HealthEndpointHandler {
    return [System.Net.Http.HttpClientHandler]::new()
  }
}
