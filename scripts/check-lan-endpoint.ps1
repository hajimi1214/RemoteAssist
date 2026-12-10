[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerUrl
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($ServerUrl)) {
  throw "ServerUrl must be an HTTPS origin."
}

$serverAddress = $ServerUrl.Trim()
$uri = $null
if ($serverAddress -notmatch '^https://[^/?#@]+/?$' -or
  ![uri]::TryCreate($serverAddress, [System.UriKind]::Absolute, [ref]$uri) -or
  $uri.Scheme -cne "https" -or
  ![string]::IsNullOrEmpty($uri.UserInfo) -or
  $uri.AbsolutePath -cne "/" -or
  ![string]::IsNullOrEmpty($uri.Query) -or
  ![string]::IsNullOrEmpty($uri.Fragment)) {
  throw "ServerUrl must be an HTTPS origin without credentials, path, query, or fragment."
}

$healthUrl = $uri.GetLeftPart([System.UriPartial]::Authority) + "/healthz"
$request = @{
  Uri = $healthUrl
  Method = "Get"
  TimeoutSec = 10
  MaximumRedirection = 0
  UseBasicParsing = $true
  ErrorAction = "Stop"
}
if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey("OperationTimeoutSeconds")) {
  $request.OperationTimeoutSeconds = 10
}

$response = $null
try {
  $response = Invoke-WebRequest @request
} catch {
  $exception = $_.Exception
  while ($null -ne $exception) {
    $httpResponse = $null
    try { $httpResponse = $exception.Response } catch { }
    if ($null -eq $httpResponse) {
      try { $httpResponse = $exception.Data["Response"] } catch { }
    }
    if ($null -ne $httpResponse) {
      $statusProperty = $httpResponse.PSObject.Properties["StatusCode"]
      if ($statusProperty) {
        $statusCode = 0
        try { $statusCode = [int]$statusProperty.Value } catch { }
        if ($statusCode -ge 300 -and $statusCode -lt 400) {
          throw ("LAN HTTPS endpoint redirected the health check (HTTP {0}); redirects are not followed." -f $statusCode)
        }
        if ($statusCode -ne 0) {
          throw ("LAN HTTPS health check returned HTTP {0}; expected HTTP 200." -f $statusCode)
        }
      }
    }

    if ($exception -is [System.Security.Authentication.AuthenticationException] -or
      ($exception -is [System.Net.WebException] -and
        $exception.Status -in @([System.Net.WebExceptionStatus]::TrustFailure, [System.Net.WebExceptionStatus]::SecureChannelFailure))) {
      throw "TLS certificate validation failed. Check that this PC trusts the LAN CA and that the server certificate matches its address."
    }
    $exception = $exception.InnerException
  }

  $errorId = [string]$_.FullyQualifiedErrorId
  if ($errorId -match "MaximumRedirectExceeded") {
    # Windows PowerShell 5.1 hides the redirect response on the exception, but
    # keeps it cached on its HttpWebRequest; reading it does not send another request.
    $redirectStatusCode = 0
    $redirectRequest = $_.TargetObject
    if ($redirectRequest -is [System.Net.HttpWebRequest] -and $redirectRequest.HaveResponse) {
      try {
        $redirectResponse = $redirectRequest.GetResponse()
        $redirectStatusCode = [int]$redirectResponse.StatusCode
        $redirectResponse.Close()
      } catch { }
    }
    if ($redirectStatusCode -ge 300 -and $redirectStatusCode -lt 400) {
      throw ("LAN HTTPS endpoint redirected the health check (HTTP {0}); redirects are not followed." -f $redirectStatusCode)
    }
    throw "LAN HTTPS endpoint redirected the health check; redirects are not followed."
  }
  if ($_.Exception -is [System.TimeoutException] -or $_.Exception -is [System.Net.WebException] -and $_.Exception.Status -eq [System.Net.WebExceptionStatus]::Timeout) {
    throw "LAN HTTPS health check timed out after 10 seconds."
  }
  throw "Could not reach the LAN HTTPS health endpoint. Check the server address, service, and LAN connectivity."
}

$statusCode = 0
try { $statusCode = [int]$response.StatusCode } catch { }
if ($statusCode -ge 300 -and $statusCode -lt 400) {
  throw ("LAN HTTPS endpoint redirected the health check (HTTP {0}); redirects are not followed." -f $statusCode)
}
if ($statusCode -ne 200) {
  throw ("LAN HTTPS health check returned HTTP {0}; expected HTTP 200." -f $statusCode)
}

$healthDocument = $null
try {
  $healthDocument = ConvertFrom-Json -InputObject ([string]$response.Content) -ErrorAction Stop
} catch {
  throw 'LAN HTTPS health check returned invalid JSON; expected {"status":"ok"}.'
}
$statusProperty = if ($null -ne $healthDocument) { $healthDocument.PSObject.Properties["status"] } else { $null }
if ($healthDocument -is [System.Array] -or $null -eq $statusProperty -or $statusProperty.Value -isnot [string] -or [string]$statusProperty.Value -cne "ok") {
  throw 'LAN HTTPS health check returned an unexpected JSON status; expected status "ok".'
}

Write-Output "PASS: anonymous HTTPS health check returned HTTP 200 with JSON status=ok. This verifies TLS and the service health endpoint only; it does not verify client authentication, LAN peer reachability, or remote desktop connectivity."
