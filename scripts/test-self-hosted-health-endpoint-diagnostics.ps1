param([switch]$CertificateExpiryOnly)

$ErrorActionPreference = "Stop"

$helperPath = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-health-diagnostic-test-" + [Guid]::NewGuid().ToString("N"))
$fakeWorkerPath = Join-Path $fixtureRoot "fake-health-worker.ps1"
$previousToken = [Environment]::GetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", "Process")
$previousExpiry = [Environment]::GetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_EXPIRY", "Process")

function Assert-HealthDiagnosticFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Get-HealthEndpointWorkerPath {
  return $script:fakeWorkerPath
}

New-Item -ItemType Directory -Path $fixtureRoot | Out-Null
try {
  $fakeWorker = @'
$ErrorActionPreference = "Stop"
$token = [Environment]::GetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", "Process")
$expiry = [Environment]::GetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_EXPIRY", "Process")
[Console]::Out.WriteLine($token)
if ($token -ceq "healthy") {
  if (![string]::IsNullOrWhiteSpace($expiry)) { [Console]::Out.WriteLine($expiry) }
  exit 0
}
exit 1
'@
  [System.IO.File]::WriteAllText($fakeWorkerPath, $fakeWorker, [System.Text.UTF8Encoding]::new($false))
  . $helperPath

  $healthUri = [Uri]"https://health-diagnostic.invalid/healthz"
  if ($CertificateExpiryOnly) {
    $validExpiry = "2035-06-01T12:34:56Z"
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", "healthy", "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_EXPIRY", $validExpiry, "Process")
    $diagnostic = "unset"
    $metadata = $null
    $isHealthy = Test-HealthEndpointWithDiagnostic $healthUri ([ref]$diagnostic) ([ref]$metadata)
    Assert-HealthDiagnosticFixture ($isHealthy -and $diagnostic -ceq "healthy") "A healthy worker with certificate metadata changed the endpoint result."
    Assert-HealthDiagnosticFixture ($null -ne $metadata -and $metadata.CertificateExpiresUtc -ceq $validExpiry) "A valid strict UTC certificate expiry was not returned exactly."
    Assert-HealthDiagnosticFixture ($metadata.CertificateDaysRemaining -is [double] -and $metadata.CertificateDaysRemaining -gt 0) "A valid future expiry did not produce positive remaining days."
    $utcStyles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    $expectedDaysRemaining = [Math]::Round(([DateTime]::ParseExact($validExpiry, "yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture, $utcStyles) - [DateTime]::UtcNow).TotalDays, 2, [MidpointRounding]::AwayFromZero)
    Assert-HealthDiagnosticFixture ($metadata.CertificateDaysRemaining -eq $expectedDaysRemaining) "Certificate days remaining did not match the parsed UTC expiry."
    Assert-HealthDiagnosticFixture (!$metadata.PSObject.Properties["PrivateKey"] -and !$metadata.PSObject.Properties["Certificate"] -and !$metadata.PSObject.Properties["Url"]) "Certificate metadata exposed private or request data."
    Write-Host "PASS valid worker expiry metadata is parsed while the health diagnostic remains healthy"

    [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_EXPIRY", "", "Process")
    $diagnostic = "unset"
    $metadata = "stale"
    $isHealthy = Test-HealthEndpointWithDiagnostic $healthUri ([ref]$diagnostic) ([ref]$metadata)
    Assert-HealthDiagnosticFixture ($isHealthy -and $diagnostic -ceq "healthy" -and $null -eq $metadata) "Missing certificate metadata changed health or did not remain unknown."
    Write-Host "PASS missing certificate metadata remains unknown without changing health"

    [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_EXPIRY", "not-a-utc-date synthetic-private-certificate synthetic-private-key", "Process")
    $diagnostic = "unset"
    $metadata = "stale"
    $isHealthy = Test-HealthEndpointWithDiagnostic $healthUri ([ref]$diagnostic) ([ref]$metadata)
    Assert-HealthDiagnosticFixture ($isHealthy -and $diagnostic -ceq "healthy" -and $null -eq $metadata) "Missing/invalid certificate metadata changed health or failed closed."
    Write-Host "PASS invalid certificate metadata is unknown without changing health"

    [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", "tls_validation", "Process")
    $diagnostic = "unset"
    $metadata = "stale"
    $isHealthy = Test-HealthEndpointWithDiagnostic $healthUri ([ref]$diagnostic) ([ref]$metadata)
    Assert-HealthDiagnosticFixture (!$isHealthy -and $diagnostic -ceq "tls_validation" -and $null -eq $metadata) "TLS failure must retain its fixed diagnostic and omit certificate expiry."
    Write-Host "PASS TLS validation failure retains its fixed result with unknown certificate metadata"
    return
  }

  $http503Diagnostic = "http_status_" + "503"
  $cases = @(
    [pscustomobject]@{ Name = "healthy result"; Token = "healthy"; Expected = "healthy"; Healthy = $true },
    [pscustomobject]@{ Name = "request timeout"; Token = "timeout"; Expected = "timeout"; Healthy = $false },
    [pscustomobject]@{ Name = "TLS validation failure"; Token = "tls_validation"; Expected = "tls_validation"; Healthy = $false },
    [pscustomobject]@{ Name = "HTTP 503"; Token = $http503Diagnostic; Expected = $http503Diagnostic; Healthy = $false },
    [pscustomobject]@{ Name = "invalid JSON"; Token = "invalid_json"; Expected = "invalid_json"; Healthy = $false },
    [pscustomobject]@{ Name = "unknown worker output"; Token = "untrusted https://private.invalid/path?token=secret response=synthetic-private-response exception=synthetic-private-exception"; Expected = "worker_failed"; Healthy = $false }
  )

  foreach ($case in $cases) {
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", $case.Token, "Process")
    $diagnostic = "unset"
    $isHealthy = Test-HealthEndpointWithDiagnostic $healthUri ([ref]$diagnostic)
    Assert-HealthDiagnosticFixture ($diagnostic -ceq $case.Expected) "$($case.Name): expected diagnostic '$($case.Expected)', got '$diagnostic'."
    Assert-HealthDiagnosticFixture ($isHealthy -eq $case.Healthy) "$($case.Name): health result did not match its expected state."
    foreach ($sensitiveValue in @("health-diagnostic.invalid", "private.invalid", "synthetic-private-response", "synthetic-private-exception", "token=secret")) {
      Assert-HealthDiagnosticFixture (!$diagnostic.Contains($sensitiveValue)) "$($case.Name): diagnostic leaked '$sensitiveValue'."
    }
    Write-Host "PASS $($case.Name) maps to a fixed sanitized health result"
  }
} finally {
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", $previousToken, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_EXPIRY", $previousExpiry, "Process")
  $resolvedFixtureRoot = (Resolve-Path -LiteralPath $fixtureRoot).Path
  $tempRoot = (Resolve-Path -LiteralPath ([System.IO.Path]::GetTempPath())).Path
  $tempPrefix = $tempRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (!$resolvedFixtureRoot.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Temporary health diagnostic fixture escaped the system temp directory: $resolvedFixtureRoot"
  }
  Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force
}
