$ErrorActionPreference = "Stop"

$helperPath = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-health-diagnostic-test-" + [Guid]::NewGuid().ToString("N"))
$fakeWorkerPath = Join-Path $fixtureRoot "fake-health-worker.ps1"
$previousToken = [Environment]::GetEnvironmentVariable("REMOTEASSIST_HEALTH_DIAGNOSTIC_FIXTURE_TOKEN", "Process")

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
[Console]::Out.WriteLine($token)
if ($token -ceq "healthy") { exit 0 }
exit 1
'@
  [System.IO.File]::WriteAllText($fakeWorkerPath, $fakeWorker, [System.Text.UTF8Encoding]::new($false))
  . $helperPath

  $healthUri = [Uri]"https://health-diagnostic.invalid/healthz"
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
  $resolvedFixtureRoot = (Resolve-Path -LiteralPath $fixtureRoot).Path
  $tempRoot = (Resolve-Path -LiteralPath ([System.IO.Path]::GetTempPath())).Path
  $tempPrefix = $tempRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (!$resolvedFixtureRoot.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Temporary health diagnostic fixture escaped the system temp directory: $resolvedFixtureRoot"
  }
  Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force
}
