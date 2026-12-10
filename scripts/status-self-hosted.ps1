[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$HealthCheckUrl = "",
  [switch]$RequireHealthy,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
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
    $handler = [System.Net.Http.HttpClientHandler]::new()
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

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

$healthCheckUri = $null
try {
$EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
$ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) {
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
  $healthCheckUri = $parsedHealthCheckUri
}
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw "Deployment env file not found: $EnvFile" }
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) { throw "Docker Compose file not found: $ComposeFile" }
if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker CLI was not found. Install Docker Desktop or the Docker CLI, then retry." }

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
try {
  # The verifier renders effective Compose configuration, which can contain secrets.
  $verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
  $null = @(& $verifier @verifierArguments *>&1)
  $validationExitCode = $LASTEXITCODE
} catch {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}
if ($validationExitCode -ne 0) {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}

$dockerEngineAvailable = $false
try {
  docker info 1>$null 2>$null
  $dockerEngineAvailable = $LASTEXITCODE -eq 0
} catch {
  $dockerEngineAvailable = $false
}
if (!$dockerEngineAvailable) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "ps", "--all", "--format", "json")
try {
  $composeOutput = @((docker @composeArguments 2>$null) | ForEach-Object { [string]$_ }) -join "`n"
} catch {
  throw "Could not query the selected Compose service status. Check Docker Compose access and retry."
}
$composeExitCode = $LASTEXITCODE
if ($composeExitCode -ne 0) {
  throw "Could not query the selected Compose service status (exit $composeExitCode). Check Docker Engine, Compose access, and the selected project."
}

$containers = @()
if (![string]::IsNullOrWhiteSpace($composeOutput)) {
  $records = @()
  try {
    $parsed = ConvertFrom-Json -InputObject $composeOutput -ErrorAction Stop
    if ($null -eq $parsed) {
      throw "No JSON value was returned."
    }
  } catch {
    # Some Compose versions emit one JSON object per line instead of an array.
    try {
      $parsed = @($composeOutput -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
        ConvertFrom-Json -InputObject $_ -ErrorAction Stop
      })
    } catch {
      throw "Compose returned an invalid service-status response. No raw Docker output was displayed."
    }
  }
  if ($parsed -is [System.Array]) {
    $records = @($parsed)
  } else {
    $records = @($parsed)
  }
  foreach ($record in $records) {
    $serviceProperty = $record.PSObject.Properties["Service"]
    $stateProperty = $record.PSObject.Properties["State"]
    if (!$serviceProperty -or !$stateProperty -or [string]::IsNullOrWhiteSpace([string]$serviceProperty.Value)) {
      throw "Compose returned an invalid service-status response. No raw Docker output was displayed."
    }
    $healthProperty = $record.PSObject.Properties["Health"]
    $statusProperty = $record.PSObject.Properties["Status"]
    $exitCodeProperty = $record.PSObject.Properties["ExitCode"]
    $containers += [pscustomobject]@{
      Service = [string]$serviceProperty.Value
      State = [string]$stateProperty.Value
      Health = if ($healthProperty) { [string]$healthProperty.Value } else { "" }
      Status = if ($statusProperty) { [string]$statusProperty.Value } else { "" }
      ExitCode = if ($exitCodeProperty) { [int]$exitCodeProperty.Value } else { $null }
    }
  }
}

# The migration container is a one-shot maintenance task, not a long-running service.
$expectedServices = @("postgres", "signaling", "coturn", "caddy")
$healthy = $true
$serviceResults = @()
if (!$Json) { Write-Output "RemoteAssist self-hosted service status (read-only):" }
foreach ($service in $expectedServices) {
  $instances = @($containers | Where-Object { $_.Service -ceq $service })
  if (!$instances.Count) {
    $serviceResults += [pscustomobject][ordered]@{ name = $service; state = "missing"; health = "unknown"; required = $true; present = $false }
    if (!$Json) { Write-Output ("  {0}: MISSING; health=unknown; status=no container is present" -f $service) }
    $healthy = $false
    continue
  }

  foreach ($instance in $instances) {
    $state = if ([string]::IsNullOrWhiteSpace($instance.State)) { "unknown" } else { $instance.State.ToLowerInvariant() }
    $health = if ([string]::IsNullOrWhiteSpace($instance.Health)) { "not_reported" } else { $instance.Health.ToLowerInvariant() }
    $serviceResults += [pscustomobject][ordered]@{ name = $service; state = $state; health = $health; required = $true; present = $true }
    if (!$Json) {
      $displayHealth = if ($health -ceq "not_reported") { "not reported" } else { $health }
      $status = if ([string]::IsNullOrWhiteSpace($instance.Status)) { "not reported" } else { $instance.Status }
      Write-Output ("  {0}: state={1}; health={2}; status={3}" -f $service, $state, $displayHealth, $status)
    }
    if ($state -cne "running" -or $health -cne "healthy") { $healthy = $false }
  }
}

foreach ($instance in @($containers | Where-Object { $_.Service -cnotin $expectedServices })) {
  $state = if ([string]::IsNullOrWhiteSpace($instance.State)) { "unknown" } else { $instance.State.ToLowerInvariant() }
  $health = if ([string]::IsNullOrWhiteSpace($instance.Health)) { "not_reported" } else { $instance.Health.ToLowerInvariant() }
  $serviceResult = [ordered]@{ name = $instance.Service; state = $state; health = $health; required = $false; present = $true }
  if ($null -ne $instance.ExitCode) { $serviceResult.exitCode = [int]$instance.ExitCode }
  $serviceResults += [pscustomobject]$serviceResult
  if (!$Json) {
    $displayHealth = if ($health -ceq "not_reported") { "not reported" } else { $health }
    $status = if ([string]::IsNullOrWhiteSpace($instance.Status)) { "not reported" } else { $instance.Status }
    $exitCode = if ($null -ne $instance.ExitCode) { "; exitCode=$($instance.ExitCode)" } else { "" }
    Write-Output ("  {0}: state={1}; health={2}; status={3}{4} (non-runtime service)" -f $instance.Service, $state, $displayHealth, $status, $exitCode)
  }
}

$healthEndpoint = [ordered]@{ status = "not_checked" }
if ($healthCheckUri) {
  $healthEndpointHealthy = Test-HealthEndpoint $healthCheckUri
  $healthEndpoint.status = if ($healthEndpointHealthy) { "healthy" } else { "unhealthy" }
  if (!$Json) { Write-Output ("  HTTPS /healthz endpoint: {0}" -f $(if ($healthEndpointHealthy) { "HEALTHY" } else { "UNHEALTHY" })) }
  if (!$healthEndpointHealthy) { $healthy = $false }
}

if ($Json) {
  $jsonResult = [ordered]@{
    status = if ($healthy) { "HEALTHY" } else { "DEGRADED" }
    healthy = $healthy
    services = @($serviceResults)
    healthEndpoint = $healthEndpoint
    error = $null
  }
  Write-Output (ConvertTo-Json -InputObject $jsonResult -Depth 8 -Compress)
} else {
  if ($healthy) {
    Write-Output "Deployment runtime services: HEALTHY"
  } else {
    Write-Output "Deployment runtime services: DEGRADED"
  }
  Write-Output "This local Compose snapshot does not verify external network reachability or client connectivity."
}
if (!$healthy -and $RequireHealthy) {
  if ($Json) { exit 1 }
  throw "Deployment runtime services are degraded."
}
} catch {
  if ($Json) {
    $jsonErrorResult = [ordered]@{
      status = "ERROR"
      healthy = $false
      services = @()
      healthEndpoint = [ordered]@{ status = "not_checked" }
      error = "status_check_failed"
    }
    Write-Output (ConvertTo-Json -InputObject $jsonErrorResult -Depth 8 -Compress)
    exit 1
  }
  throw
}
