$ErrorActionPreference = "Stop"
$handler = $null
$client = $null
$request = $null
$response = $null
$responseStream = $null
$bodyBytes = $null
$timeout = $null
$exitCode = 1
$diagnostic = "worker_failed"
$certificateCaptureType = $null
$certificateExpiresUtc = $null
try {
  if ($PSVersionTable.PSEdition -eq "Desktop") { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop }
  $url = [Console]::In.ReadLine()
  $uri = $null
  if ([string]::IsNullOrEmpty($url) -or ![Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -cne "https") {
    $diagnostic = "worker_failed"
  } else {
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseDefaultCredentials = $false
    $handler.Credentials = $null

    # Capture only the public leaf expiry after the platform has validated the
    # certificate chain and name. If this optional callback API is unavailable,
    # the default handler remains unchanged and the probe simply omits metadata.
    $certificateCallbackProperty = $handler.GetType().GetProperty("ServerCertificateCustomValidationCallback")
    if ($certificateCallbackProperty) {
      try {
        $certificateCaptureTypeName = "RemoteAssistCertificateCapture_" + [Guid]::NewGuid().ToString("N")
        $certificateCaptureSource = @"
using System;
using System.Globalization;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class $certificateCaptureTypeName {
  private static readonly object Sync = new object();
  private static string expiresUtc;
  public static string GetExpiresUtc() { lock (Sync) { return expiresUtc; } }
  public static bool Validate(object request, X509Certificate2 certificate, X509Chain chain, SslPolicyErrors errors) {
    if (errors != SslPolicyErrors.None || certificate == null) return false;
    try {
      string value = certificate.NotAfter.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);
      lock (Sync) { expiresUtc = value; }
    } catch { }
    return true;
  }
}
"@
        Add-Type -TypeDefinition $certificateCaptureSource -Language CSharp -ErrorAction Stop
        $certificateCaptureType = $certificateCaptureTypeName -as [type]
        $validateMethod = $certificateCaptureType.GetMethod("Validate")
        $certificateCallback = [System.Delegate]::CreateDelegate($certificateCallbackProperty.PropertyType, $validateMethod)
        $certificateCallbackProperty.SetValue($handler, $certificateCallback)
      } catch {
        $certificateCaptureType = $null
      }
    }

    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(8)
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $uri)
    $timeout = [System.Threading.CancellationTokenSource]::new()
    $timeout.CancelAfter([TimeSpan]::FromSeconds(8))
    try {
      $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $timeout.Token).GetAwaiter().GetResult()
    } catch {
      $exception = $_.Exception
      $isTlsFailure = $false
      $isTimeout = $false
      while ($null -ne $exception) {
        if ($exception -is [System.Security.Authentication.AuthenticationException] -or
          ($exception -is [System.Net.WebException] -and $exception.Status -in @([System.Net.WebExceptionStatus]::TrustFailure, [System.Net.WebExceptionStatus]::SecureChannelFailure))) {
          $isTlsFailure = $true
        }
        if ($exception -is [System.TimeoutException] -or $exception -is [System.Threading.Tasks.TaskCanceledException]) { $isTimeout = $true }
        $exception = $exception.InnerException
      }
      if ($isTlsFailure) { $diagnostic = "tls_validation" }
      elseif ($isTimeout) { $diagnostic = "timeout" }
      else { $diagnostic = "connection_failed" }
    }

    if ($null -ne $response -and $diagnostic -eq "worker_failed") {
      $statusCode = [int]$response.StatusCode
      if ($statusCode -ge 300 -and $statusCode -lt 400) {
        $diagnostic = "redirect"
      } elseif ($statusCode -lt 100 -or $statusCode -gt 599) {
        $diagnostic = "worker_failed"
      } elseif ($statusCode -ne 200) {
        $diagnostic = "http_status_$statusCode"
      } elseif ($null -ne $response.Content.Headers.ContentLength -and $response.Content.Headers.ContentLength -gt 4096) {
        $diagnostic = "response_too_large"
      } else {
        try {
          $responseStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
          $bodyBytes = [System.IO.MemoryStream]::new()
          $buffer = New-Object byte[] 1024
          while ($true) {
            $read = $responseStream.ReadAsync($buffer, 0, $buffer.Length, $timeout.Token).GetAwaiter().GetResult()
            if ($read -eq 0) { break }
            if ($bodyBytes.Length + $read -gt 4096) {
              $diagnostic = "response_too_large"
              break
            }
            $bodyBytes.Write($buffer, 0, $read)
          }
          if ($diagnostic -eq "worker_failed") {
            try {
              $body = [System.Text.UTF8Encoding]::new($false, $true).GetString($bodyBytes.ToArray())
              $payload = ConvertFrom-Json -InputObject $body -ErrorAction Stop
            } catch {
              $diagnostic = "invalid_json"
            }
            if ($diagnostic -eq "worker_failed") {
              $statusProperty = if ($null -ne $payload -and $payload -isnot [System.Array]) { $payload.PSObject.Properties["status"] } else { $null }
              if ($null -ne $statusProperty -and $statusProperty.Value -is [string] -and $statusProperty.Value -ceq "ok") {
                $diagnostic = "healthy"
                $exitCode = 0
              } else {
                $diagnostic = "unexpected_status"
              }
            }
          }
        } catch {
          $exception = $_.Exception
          $isTimeout = $false
          while ($null -ne $exception) {
            if ($exception -is [System.TimeoutException] -or $exception -is [System.Threading.Tasks.TaskCanceledException]) { $isTimeout = $true }
            $exception = $exception.InnerException
          }
          $diagnostic = if ($isTimeout) { "timeout" } else { "connection_failed" }
        }
      }
    }
  }
} catch {
  $diagnostic = "worker_failed"
} finally {
  if ($responseStream) { $responseStream.Dispose() }
  if ($bodyBytes) { $bodyBytes.Dispose() }
  if ($response) { $response.Dispose() }
  if ($request) { $request.Dispose() }
  if ($client) { $client.Dispose() }
  elseif ($handler) { $handler.Dispose() }
  if ($timeout) { $timeout.Dispose() }
}
if ($diagnostic -ceq "healthy" -and $null -ne $certificateCaptureType) {
  try { $certificateExpiresUtc = [string]$certificateCaptureType.GetMethod("GetExpiresUtc").Invoke($null, @()) } catch { }
}
Write-Output $diagnostic
if ($diagnostic -ceq "healthy" -and $certificateExpiresUtc -match '\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\z') {
  Write-Output $certificateExpiresUtc
}
exit $exitCode
