param(
  [ValidateSet("All", "LocalServer", "TlsLan", "HttpLan", "ChildExitProcess", "ChildExitInvocation", "ChildExitGoResolution", "ChildExitWrapperSnapshot", "ChildExitStatus", "ChildExitEnvironment", "AddressValidation", "PortValidation", "TlsValidation")]
  [string]$Phase = "All"
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$projectRoot = Split-Path -Parent $PSScriptRoot
$temporaryRoot = Join-Path $env:TEMP ("remoteassist-dev-environment-test-" + [Guid]::NewGuid().ToString("N"))
$assignedLanAddress = "172.31.254.252"
$unassignedPrivateAddress = "10.254.253.252"
$mockGoSourcePath = Join-Path $temporaryRoot "mock-go.go"
$mockGoPath = Join-Path $temporaryRoot "go.exe"
$capturePath = Join-Path $temporaryRoot "child-environment.json"
$goResolutionPath = Join-Path $temporaryRoot "lan-go-resolution.txt"
$goExitCodePath = Join-Path $temporaryRoot "lan-go-exit-code.txt"
$tlsCertificatePath = Join-Path $temporaryRoot "lan-test.cert.pem"
$tlsKeyPath = Join-Path $temporaryRoot "lan-test.key.pem"
$environmentNames = @(
  "SIGNALING_ADDR", "PUBLIC_BASE_URL", "APP_ORIGINS", "STUN_URLS", "TURN_URLS", "TURN_SECRET",
  "JWT_SECRET", "REFRESH_TOKEN_SECRET", "ACCESS_TOKEN_TTL", "REFRESH_TOKEN_TTL", "DEVICE_OFFLINE_AFTER",
  "SESSION_CODE_TTL", "SESSION_ACTIVE_TTL", "WS_MAX_MESSAGE_BYTES", "RATE_LIMIT_PER_MINUTE",
  "LOGIN_FAIL_LIMIT_PER_MINUTE", "LOG_LEVEL", "TURN_CREDENTIAL_TTL", "TRUSTED_PROXY_CIDRS",
  "DATABASE_URL", "LOCAL_ADMIN_SEED_FILE", "TLS_CERT_FILE", "TLS_KEY_FILE", "VITE_SIGNALING_URL"
)
$script:mockLanAddressQueries = [System.Collections.Generic.List[string]]::new()
$testControlNames = @("REMOTEASSIST_TEST_GO_OUTPUT", "REMOTEASSIST_TEST_GO_EXIT")
$previousEnvironment = @{}
$previousPath = $env:PATH
foreach ($name in @($environmentNames) + @($testControlNames)) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$realGo = $null

function Get-NetIPAddress {
  [CmdletBinding()]
  param(
    [string]$AddressFamily,
    [string]$IPAddress
  )

  if ($AddressFamily -eq "IPv4") { [void]$mockLanAddressQueries.Add($IPAddress) }
  if ($AddressFamily -eq "IPv4" -and $IPAddress -eq $assignedLanAddress) {
    return [pscustomobject]@{ AddressFamily = "IPv4"; IPAddress = $assignedLanAddress; AddressState = "Preferred" }
  }
}
function Assert-ChildValues([System.Collections.IDictionary]$Expected) {
  if (!(Test-Path -LiteralPath $capturePath -PathType Leaf)) { throw "The mock Go child did not write its environment snapshot." }
  $actual = Get-Content -LiteralPath $capturePath -Raw | ConvertFrom-Json
  foreach ($name in $Expected.Keys) {
    if ([string]$actual.$name -cne [string]$Expected[$name]) {
      throw "The child process received an unexpected value for $name."
    }
  }
}

function Assert-ParentEnvironmentRestored {
  foreach ($name in $environmentNames) {
    if ([Environment]::GetEnvironmentVariable($name, "Process") -cne "inherited-test-value-$name") {
      throw "The caller's $name environment variable was not restored."
    }
  }
}

function Assert-LanRejectedBeforeGo([string]$CaseName, [string]$ExpectedMessage, [System.Collections.IDictionary]$Arguments) {
  if (Test-Path -LiteralPath $capturePath) { Remove-Item -LiteralPath $capturePath -Force }
  $rejected = $false
  try {
    & (Join-Path $PSScriptRoot "dev-lan.ps1") @Arguments
  } catch {
    if ($_.Exception.Message -like "*$ExpectedMessage*") {
      $rejected = $true
    } else {
      throw "LAN validation case '$CaseName' returned an unexpected error: $($_.Exception.Message)"
    }
  }
  if (!$rejected) { throw "LAN validation case '$CaseName' was not rejected." }
  if (Test-Path -LiteralPath $capturePath) { throw "LAN validation case '$CaseName' launched the mock Go child." }
  Assert-ParentEnvironmentRestored
  Write-Host "PASS LAN validation rejects $CaseName before launching Go"
}

function Write-LanFixtureFailure([string]$Line) {
  $annotationMessage = $Line.Replace("%", "%25").Replace("`r", "%0D").Replace("`n", "%0A")
  Write-Output "::error title=LAN environment fixture failure::$annotationMessage"
  $summaryPath = [Environment]::GetEnvironmentVariable("GITHUB_STEP_SUMMARY", "Process")
  if ([string]::IsNullOrWhiteSpace($summaryPath)) { return }
  try {
    [System.IO.File]::AppendAllText($summaryPath, "$Line`n", [System.Text.UTF8Encoding]::new($false))
  } catch {
    Write-Warning "Could not append LAN fixture failure context to the GitHub Step Summary."
  }
}

$mockGoSource = @'
package main

import (
    "encoding/json"
    "os"
    "strconv"
)

func main() {
    names := []string{
        "SIGNALING_ADDR", "PUBLIC_BASE_URL", "APP_ORIGINS", "STUN_URLS", "TURN_URLS", "TURN_SECRET",
        "JWT_SECRET", "REFRESH_TOKEN_SECRET", "ACCESS_TOKEN_TTL", "REFRESH_TOKEN_TTL", "DEVICE_OFFLINE_AFTER",
        "SESSION_CODE_TTL", "SESSION_ACTIVE_TTL", "WS_MAX_MESSAGE_BYTES", "RATE_LIMIT_PER_MINUTE",
        "LOGIN_FAIL_LIMIT_PER_MINUTE", "LOG_LEVEL", "TURN_CREDENTIAL_TTL", "TRUSTED_PROXY_CIDRS",
        "DATABASE_URL", "LOCAL_ADMIN_SEED_FILE", "TLS_CERT_FILE", "TLS_KEY_FILE", "VITE_SIGNALING_URL",
        "REMOTEASSIST_TEST_GO_EXIT",
    }
    values := make(map[string]string, len(names))
    for _, name := range names {
        values[name] = os.Getenv(name)
    }
    encoded, err := json.Marshal(values)
    if err != nil {
        os.Exit(90)
    }
    if err := os.WriteFile(os.Getenv("REMOTEASSIST_TEST_GO_OUTPUT"), encoded, 0600); err != nil {
        os.Exit(91)
    }
    exitCode, err := strconv.Atoi(os.Getenv("REMOTEASSIST_TEST_GO_EXIT"))
    if err == nil && exitCode != 0 {
        os.Exit(exitCode)
    }
}
'@

$testFailure = $false
try {
  $realGo = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$realGo) { throw "Go is required to build the isolated child-process test executable." }
  if (!(Get-Command Get-NetIPAddress -CommandType Function -ErrorAction SilentlyContinue)) {
    throw "The LAN test's deterministic Get-NetIPAddress mock is not active."
  }

  New-Item -ItemType Directory -Path $temporaryRoot | Out-Null
  [System.IO.File]::WriteAllText($mockGoSourcePath, $mockGoSource, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($tlsCertificatePath, "test-only placeholder", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($tlsKeyPath, "test-only placeholder", [System.Text.UTF8Encoding]::new($false))
  Push-Location -LiteralPath $temporaryRoot
  try {
    & $realGo.Source build -trimpath -o $mockGoPath $mockGoSourcePath
    if ($LASTEXITCODE -ne 0) { throw "The mock Go executable failed to build (exit $LASTEXITCODE)." }
  } finally {
    Pop-Location
  }

  $privateAddress = $assignedLanAddress

  foreach ($name in $environmentNames) {
    [Environment]::SetEnvironmentVariable($name, "inherited-test-value-$name", "Process")
  }
  $env:REMOTEASSIST_TEST_GO_OUTPUT = $capturePath
  $env:REMOTEASSIST_TEST_GO_EXIT = "0"
  $env:PATH = "$temporaryRoot;$previousPath"

  $port = 54081
  if ($Phase -in @("All", "LocalServer")) {
    $powerShell = (Get-Process -Id $PID).Path
    & $powerShell -NoLogo -NoProfile -File (Join-Path $PSScriptRoot "dev.ps1") -Mode Server
    if ($LASTEXITCODE -ne 0) { throw "Local Server mode returned exit code $LASTEXITCODE." }
    $localSeedPath = Join-Path $projectRoot ".local\admin-seed.json"
    $expectedSeedPath = if (Test-Path -LiteralPath $localSeedPath -PathType Leaf) { $localSeedPath } else { "" }
    Assert-ChildValues @{
    SIGNALING_ADDR = "127.0.0.1:8080"
    PUBLIC_BASE_URL = "http://localhost:8080"
    APP_ORIGINS = "http://tauri.localhost,https://tauri.localhost,tauri://localhost"
    STUN_URLS = ""
    TURN_URLS = ""
    TURN_SECRET = ""
    JWT_SECRET = ""
    REFRESH_TOKEN_SECRET = ""
    ACCESS_TOKEN_TTL = ""
    REFRESH_TOKEN_TTL = ""
    DEVICE_OFFLINE_AFTER = ""
    SESSION_CODE_TTL = ""
    SESSION_ACTIVE_TTL = ""
    WS_MAX_MESSAGE_BYTES = ""
    RATE_LIMIT_PER_MINUTE = ""
    LOGIN_FAIL_LIMIT_PER_MINUTE = ""
    LOG_LEVEL = ""
    TURN_CREDENTIAL_TTL = ""
    TRUSTED_PROXY_CIDRS = ""
    DATABASE_URL = ""
    LOCAL_ADMIN_SEED_FILE = $expectedSeedPath
    TLS_CERT_FILE = ""
    TLS_KEY_FILE = ""
    }
    Assert-ParentEnvironmentRestored
    Write-Host "PASS local Server mode clears inherited database, TLS, signing-secret and ICE/TURN settings"
  }

  $stunUrl = "stun:lan-environment-test.invalid:3478"
  if ($Phase -in @("All", "TlsLan")) {
    & (Join-Path $PSScriptRoot "dev-lan.ps1") -Address $privateAddress -Port $port -StunUrls $stunUrl -TlsCertFile $tlsCertificatePath -TlsKeyFile $tlsKeyPath
    if ($LASTEXITCODE -ne 0) { throw "LAN mode returned exit code $LASTEXITCODE." }
    Assert-ChildValues @{
    SIGNALING_ADDR = "${privateAddress}:$port"
    PUBLIC_BASE_URL = "https://${privateAddress}:$port"
    APP_ORIGINS = "http://tauri.localhost,https://tauri.localhost,tauri://localhost"
    STUN_URLS = $stunUrl
    TURN_URLS = ""
    TURN_SECRET = ""
    JWT_SECRET = ""
    REFRESH_TOKEN_SECRET = ""
    ACCESS_TOKEN_TTL = ""
    REFRESH_TOKEN_TTL = ""
    DEVICE_OFFLINE_AFTER = ""
    SESSION_CODE_TTL = ""
    SESSION_ACTIVE_TTL = ""
    WS_MAX_MESSAGE_BYTES = ""
    RATE_LIMIT_PER_MINUTE = ""
    LOGIN_FAIL_LIMIT_PER_MINUTE = ""
    LOG_LEVEL = ""
    TURN_CREDENTIAL_TTL = ""
    TRUSTED_PROXY_CIDRS = ""
    DATABASE_URL = ""
    LOCAL_ADMIN_SEED_FILE = ""
    TLS_CERT_FILE = (Resolve-Path -LiteralPath $tlsCertificatePath).Path
    TLS_KEY_FILE = (Resolve-Path -LiteralPath $tlsKeyPath).Path
    }
    Assert-ParentEnvironmentRestored
    Write-Host "PASS LAN mode keeps only explicitly selected STUN and clears inherited TURN and signing secrets"
  }

  if ($Phase -in @("All", "HttpLan")) {
    if (Test-Path -LiteralPath $capturePath) { Remove-Item -LiteralPath $capturePath -Force }
    $httpPort = $port + 1
    & (Join-Path $PSScriptRoot "dev-lan.ps1") -Address $privateAddress -Port $httpPort -InsecureHttpTest
    if ($LASTEXITCODE -ne 0) { throw "Isolated HTTP LAN test mode returned exit code $LASTEXITCODE." }
    Assert-ChildValues @{
    SIGNALING_ADDR = "${privateAddress}:$httpPort"
    PUBLIC_BASE_URL = "http://${privateAddress}:$httpPort"
    STUN_URLS = ""
    TURN_URLS = ""
    TURN_SECRET = ""
    JWT_SECRET = ""
    REFRESH_TOKEN_SECRET = ""
    ACCESS_TOKEN_TTL = ""
    REFRESH_TOKEN_TTL = ""
    DEVICE_OFFLINE_AFTER = ""
    SESSION_CODE_TTL = ""
    SESSION_ACTIVE_TTL = ""
    WS_MAX_MESSAGE_BYTES = ""
    RATE_LIMIT_PER_MINUTE = ""
    LOGIN_FAIL_LIMIT_PER_MINUTE = ""
    LOG_LEVEL = ""
    TURN_CREDENTIAL_TTL = ""
    TRUSTED_PROXY_CIDRS = ""
    DATABASE_URL = ""
    LOCAL_ADMIN_SEED_FILE = ""
    TLS_CERT_FILE = ""
    TLS_KEY_FILE = ""
    }
    Assert-ParentEnvironmentRestored
    Write-Host "PASS isolated HTTP LAN test mode clears inherited TLS, provider and signing settings"
  }

  if ($Phase -eq "All" -or $Phase -like "ChildExit*") {
    if (Test-Path -LiteralPath $capturePath) { Remove-Item -LiteralPath $capturePath -Force }
    if ($Phase -in @("All", "ChildExitProcess", "ChildExitInvocation")) {
      $env:REMOTEASSIST_TEST_GO_EXIT = "0"
      $directExitCode = $null
      $directInvocationError = $null
      try {
        & $mockGoPath
        $directExitCode = $LASTEXITCODE
      } catch {
        $directInvocationError = $_
        $directExitCode = $LASTEXITCODE
        if ($null -eq $directExitCode) { $directExitCode = $_.Exception.ExitCode }
      }

      if ($Phase -eq "ChildExitProcess") {
        if (!(Test-Path -LiteralPath $capturePath -PathType Leaf)) {
          $invocationMessage = if ($directInvocationError) { $directInvocationError.Exception.Message } else { "no invocation exception was recorded" }
          throw "Mock Go executable did not run to its snapshot write. Exit code '$directExitCode'. $invocationMessage"
        }
        if ($directExitCode -ne 0) {
          throw "Mock Go executable returned exit code '$directExitCode' instead of 0 during the snapshot probe."
        }
        Write-Host "PASS mock Go executable ran and wrote its snapshot"
      }
    }

    if ($Phase -in @("All", "ChildExitInvocation")) {
      if (!(Test-Path -LiteralPath $capturePath -PathType Leaf)) {
        throw "Mock Go executable did not write its snapshot when launched directly."
      }
      Assert-ChildValues @{ REMOTEASSIST_TEST_GO_EXIT = "0" }
      Write-Host "PASS mock Go executable wrote its environment snapshot"
    }

    if ($Phase -eq "All" -or $Phase -in @("ChildExitGoResolution", "ChildExitWrapperSnapshot", "ChildExitStatus", "ChildExitEnvironment")) {
      $resolvedGo = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if (!$resolvedGo) { throw "LAN wrapper PATH lookup did not find go.exe." }
      if ($resolvedGo.Source -ine $mockGoPath) {
        throw "LAN wrapper PATH resolved go.exe to '$($resolvedGo.Source)' instead of the temporary mock executable."
      }
      if ($Phase -eq "ChildExitGoResolution") {
        Write-Host "PASS LAN wrapper PATH resolves go.exe to the temporary mock executable"
      }
    }

    if ($Phase -eq "All" -or $Phase -in @("ChildExitWrapperSnapshot", "ChildExitStatus", "ChildExitEnvironment")) {
      if (Test-Path -LiteralPath $capturePath) { Remove-Item -LiteralPath $capturePath -Force }
      foreach ($diagnosticPath in @($goResolutionPath, $goExitCodePath)) {
        if (Test-Path -LiteralPath $diagnosticPath) { Remove-Item -LiteralPath $diagnosticPath -Force }
      }
      $env:REMOTEASSIST_TEST_GO_EXIT = "37"
      $lanExitCode = $null
      $lanInvocationError = $null
      try {
        & (Join-Path $PSScriptRoot "dev-lan.ps1") -Address $privateAddress -Port $port -TlsCertFile $tlsCertificatePath -TlsKeyFile $tlsKeyPath -TestGoExecutable $mockGoPath -TestGoResolutionFile $goResolutionPath -TestGoExitCodeFile $goExitCodePath
        $lanExitCode = $LASTEXITCODE
      } catch {
        $lanInvocationError = $_
        $lanExitCode = $LASTEXITCODE
        if ($null -eq $lanExitCode) { $lanExitCode = $_.Exception.ExitCode }
      }
      if (!(Test-Path -LiteralPath $capturePath -PathType Leaf)) {
        $invocationMessage = if ($lanInvocationError) { $lanInvocationError.Exception.Message } else { "no invocation exception was recorded" }
        $selectedGoPath = if (Test-Path -LiteralPath $goResolutionPath) { Get-Content -LiteralPath $goResolutionPath -Raw } else { "unavailable" }
        $nativeExitCode = if (Test-Path -LiteralPath $goExitCodePath) { Get-Content -LiteralPath $goExitCodePath -Raw } else { "unavailable" }
        throw "Mock Go child did not write its snapshot through dev-lan.ps1. Selected Go executable '$selectedGoPath', native exit '$nativeExitCode'. $invocationMessage"
      }
      $selectedGoPath = (Get-Content -LiteralPath $goResolutionPath -Raw).Trim()
      if ($selectedGoPath -ine $mockGoPath) {
        throw "dev-lan.ps1 selected '$selectedGoPath' instead of the temporary mock executable '$mockGoPath'."
      }

      if ($Phase -eq "ChildExitWrapperSnapshot") {
        Write-Host "PASS dev-lan.ps1 launched the mock Go child and produced its environment snapshot"
      }

      if ($Phase -eq "All" -or $Phase -eq "ChildExitStatus") {
        $observedExitCode = $lanExitCode
        if ($null -eq $observedExitCode -and $lanInvocationError) {
          $observedExitCode = $lanInvocationError.Exception.ExitCode
        }
        if (Test-Path -LiteralPath $goExitCodePath) {
          $observedExitCode = [int](Get-Content -LiteralPath $goExitCodePath -Raw)
        }
        if ($observedExitCode -ne 37) {
          $invocationMessage = if ($lanInvocationError) { $lanInvocationError.Exception.Message } else { "no invocation exception was recorded" }
          throw "LAN mode observed child exit code '$observedExitCode' instead of 37. $invocationMessage"
        }
        Write-Host "PASS LAN mode observed mock child exit code 37"
      }

      if ($Phase -eq "All" -or $Phase -eq "ChildExitEnvironment") {
        Assert-ChildValues @{
          TURN_URLS = ""
          TURN_SECRET = ""
          JWT_SECRET = ""
          REFRESH_TOKEN_SECRET = ""
          STUN_URLS = ""
          REMOTEASSIST_TEST_GO_EXIT = "37"
        }
        Assert-ParentEnvironmentRestored
        Write-Host "PASS LAN mode restores caller environment after child failure"
      }
    }
  }

  if ($Phase -in @("All", "AddressValidation")) {
    Assert-LanRejectedBeforeGo "non-private address" "Address must be an RFC1918 private LAN IPv4 address" @{
      Address = "8.8.8.8"; Port = $port; TlsCertFile = $tlsCertificatePath; TlsKeyFile = $tlsKeyPath
    }
    Assert-LanRejectedBeforeGo "unassigned private address" "Address is not assigned to this computer" @{
      Address = $unassignedPrivateAddress; Port = $port; TlsCertFile = $tlsCertificatePath; TlsKeyFile = $tlsKeyPath
    }
    if ($unassignedPrivateAddress -notin $mockLanAddressQueries) {
      throw "The unassigned-address rejection did not invoke the deterministic Get-NetIPAddress mock."
    }
  }
  if ($Phase -in @("All", "PortValidation")) {
    Assert-LanRejectedBeforeGo "port below the permitted range" "Port must be between 1024 and 65535" @{
      Address = $privateAddress; Port = 1023; TlsCertFile = $tlsCertificatePath; TlsKeyFile = $tlsKeyPath
    }
    Assert-LanRejectedBeforeGo "port above the permitted range" "Port must be between 1024 and 65535" @{
      Address = $privateAddress; Port = 65536; TlsCertFile = $tlsCertificatePath; TlsKeyFile = $tlsKeyPath
    }
  }
  if ($Phase -in @("All", "TlsValidation")) {
    Assert-LanRejectedBeforeGo "missing TLS certificate pair" "LAN servers require a trusted TLS certificate and private key" @{
      Address = $privateAddress; Port = $port
    }
    Assert-LanRejectedBeforeGo "incomplete TLS certificate pair" "LAN servers require a trusted TLS certificate and private key" @{
      Address = $privateAddress; Port = $port; TlsCertFile = $tlsCertificatePath
    }
    Assert-LanRejectedBeforeGo "HTTP mode with TLS files" "Insecure HTTP test mode cannot be combined with TLS files" @{
      Address = $privateAddress; Port = $port; InsecureHttpTest = $true; TlsCertFile = $tlsCertificatePath; TlsKeyFile = $tlsKeyPath
    }
    Assert-LanRejectedBeforeGo "missing TLS file" "TLS file does not exist" @{
      Address = $privateAddress; Port = $port; TlsCertFile = (Join-Path $temporaryRoot "missing.cert.pem"); TlsKeyFile = $tlsKeyPath
    }
  }
} catch {
  $testFailure = $true
  $line = $_.InvocationInfo.ScriptLineNumber
  $scriptName = Split-Path -Leaf $_.InvocationInfo.ScriptName
  $message = ([string]$_.Exception.Message) -replace '[\r\n]+', ' '
  Write-LanFixtureFailure "LAN environment fixture failed at $scriptName line $line. $message"
  throw
} finally {
  try {
    $env:PATH = $previousPath
    foreach ($name in @($environmentNames) + @($testControlNames)) {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
    if (Test-Path -LiteralPath $temporaryRoot) {
      $resolvedFixture = (Resolve-Path -LiteralPath $temporaryRoot).Path
      $resolvedTemp = (Resolve-Path -LiteralPath $env:TEMP).Path
      $tempPrefix = $resolvedTemp.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
      if (!$resolvedFixture.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Temporary test fixture escaped the system temp directory: $resolvedFixture"
      }
      Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
    }
  } catch {
    $line = $_.InvocationInfo.ScriptLineNumber
    $scriptName = Split-Path -Leaf $_.InvocationInfo.ScriptName
    $message = ([string]$_.Exception.Message) -replace '[\r\n]+', ' '
    Write-LanFixtureFailure "LAN fixture cleanup failed at $scriptName line $line. $message"
    if (!$testFailure) { throw }
  }
}

# GitHub's pwsh runner exits with the last native process status. The fixture
# deliberately invokes a mock Go child that returns 37 in passing cases, so
# report the fixture result rather than that expected child status.
$global:LASTEXITCODE = 0
