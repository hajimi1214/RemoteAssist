[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerUrl,
  [ValidateRange(1, 60)]
  [int]$TimeoutSeconds = 10,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$script:lanEndpointFailureCategory = "check_failed"

function Stop-LanEndpointCheck([string]$Category, [string]$Message) {
  $script:lanEndpointFailureCategory = $Category
  throw $Message
}

try {
if ([string]::IsNullOrWhiteSpace($ServerUrl)) {
  Stop-LanEndpointCheck "invalid_url" "ServerUrl must be an HTTPS origin."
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
  Stop-LanEndpointCheck "invalid_url" "ServerUrl must be an HTTPS origin without credentials, path, query, or fragment."
}

$healthUrl = $uri.GetLeftPart([System.UriPartial]::Authority) + "/healthz"
$request = @{
  Uri = $healthUrl
  Method = "Get"
  TimeoutSec = $TimeoutSeconds
  MaximumRedirection = 0
  UseBasicParsing = $true
  ErrorAction = "Stop"
}
if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey("OperationTimeoutSeconds")) {
  $request.OperationTimeoutSeconds = $TimeoutSeconds
}

$response = $null
try {
  $response = Invoke-WebRequest @request
} catch {
  $exception = $_.Exception
  $isTimeout = $false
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
          Stop-LanEndpointCheck "redirect" ("LAN HTTPS endpoint redirected the health check (HTTP {0}); redirects are not followed." -f $statusCode)
        }
        if ($statusCode -ne 0) {
          Stop-LanEndpointCheck ("http_status_{0}" -f $statusCode) ("LAN HTTPS health check returned HTTP {0}; expected HTTP 200." -f $statusCode)
        }
      }
    }

    if ($exception -is [System.Security.Authentication.AuthenticationException] -or
      ($exception -is [System.Net.WebException] -and
        $exception.Status -in @([System.Net.WebExceptionStatus]::TrustFailure, [System.Net.WebExceptionStatus]::SecureChannelFailure))) {
      Stop-LanEndpointCheck "tls_validation" "TLS certificate validation failed. Check that this PC trusts the LAN CA and that the server certificate matches its address."
    }
    if ($exception -is [System.TimeoutException] -or
      $exception -is [System.Threading.Tasks.TaskCanceledException] -or
      ($exception -is [System.Net.WebException] -and $exception.Status -eq [System.Net.WebExceptionStatus]::Timeout)) {
      $isTimeout = $true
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
      Stop-LanEndpointCheck "redirect" ("LAN HTTPS endpoint redirected the health check (HTTP {0}); redirects are not followed." -f $redirectStatusCode)
    }
    Stop-LanEndpointCheck "redirect" "LAN HTTPS endpoint redirected the health check; redirects are not followed."
  }
  if ($isTimeout) {
    Stop-LanEndpointCheck "timeout" ("LAN HTTPS health check timed out after {0} seconds." -f $TimeoutSeconds)
  }
  Stop-LanEndpointCheck "connection_failed" "Could not reach the LAN HTTPS health endpoint. Check the server address, service, and LAN connectivity."
}

$statusCode = 0
try { $statusCode = [int]$response.StatusCode } catch { }
if ($statusCode -ge 300 -and $statusCode -lt 400) {
  Stop-LanEndpointCheck "redirect" ("LAN HTTPS endpoint redirected the health check (HTTP {0}); redirects are not followed." -f $statusCode)
}
if ($statusCode -ne 200) {
  Stop-LanEndpointCheck ("http_status_{0}" -f $statusCode) ("LAN HTTPS health check returned HTTP {0}; expected HTTP 200." -f $statusCode)
}

$healthDocument = $null
try {
  $healthDocument = ConvertFrom-Json -InputObject ([string]$response.Content) -ErrorAction Stop
} catch {
  Stop-LanEndpointCheck "invalid_json" 'LAN HTTPS health check returned invalid JSON; expected {"status":"ok"}.'
}
$statusProperty = if ($null -ne $healthDocument) { $healthDocument.PSObject.Properties["status"] } else { $null }
if ($healthDocument -is [System.Array] -or $null -eq $statusProperty -or $statusProperty.Value -isnot [string] -or [string]$statusProperty.Value -cne "ok") {
  Stop-LanEndpointCheck "unexpected_status" 'LAN HTTPS health check returned an unexpected JSON status; expected status "ok".'
}

if ($Json) {
  [ordered]@{ status = "HEALTHY"; healthy = $true; error = $null } | ConvertTo-Json -Depth 3 -Compress | Write-Output
  return
}
Write-Output ("PASS: anonymous HTTPS health check returned HTTP 200 with JSON status=ok (timeout limit: {0} seconds). This verifies TLS and the service health endpoint only; it does not verify client authentication, LAN peer reachability, or remote desktop connectivity." -f $TimeoutSeconds)
} catch {
  if (!$Json) { throw }
  [ordered]@{ status = "ERROR"; healthy = $false; error = $script:lanEndpointFailureCategory } | ConvertTo-Json -Depth 3 -Compress | Write-Output
  exit 1
}
