param(
  [switch]$SignalingGuardOnly,
  [switch]$DockerTimeoutOnly,
  [switch]$HostPortOnly
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$wrapperSource = Join-Path $PSScriptRoot "start-self-hosted.ps1"
if (!(Test-Path -LiteralPath $wrapperSource -PathType Leaf)) {
  throw "The self-hosted start entry point is missing."
}
$rolePreflightSource = Join-Path $PSScriptRoot "postgres-role-preflight.ps1"
if (!(Test-Path -LiteralPath $rolePreflightSource -PathType Leaf)) {
  throw "The shared PostgreSQL role-preflight helper is missing."
}

$fixtureRoot = Join-Path $env:TEMP ("remoteassist-start-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$logPath = Join-Path $fixtureRoot "calls.jsonl"
$relativeEnvFile = "deploy\synthetic.env"
$relativeComposeFile = "deploy\synthetic-compose.yml"
$absoluteEnvFile = Join-Path $fixtureRoot $relativeEnvFile
$absoluteComposeFile = Join-Path $fixtureRoot $relativeComposeFile
$wrapperFixture = Join-Path $fixtureScripts "start-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$randomSecretBytes = New-Object byte[] 32
$randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $randomGenerator.GetBytes($randomSecretBytes) } finally { $randomGenerator.Dispose() }
$syntheticSecret = ([BitConverter]::ToString($randomSecretBytes)).Replace("-", "").ToLowerInvariant()
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$environmentNames = @(
  "REMOTEASSIST_START_SELF_HOSTED_LOG",
  "REMOTEASSIST_START_SELF_HOSTED_FAIL_PHASE",
  "REMOTEASSIST_START_SELF_HOSTED_ENGINE_EXIT",
  "REMOTEASSIST_START_SELF_HOSTED_SIGNALING_EXIT",
  "REMOTEASSIST_START_SELF_HOSTED_SIGNALING_OUTPUT",
  "REMOTEASSIST_START_SELF_HOSTED_SIGNALING_THROW",
  "REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_OUTPUT",
  "REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_EXIT",
  "REMOTEASSIST_START_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_START_SELF_HOSTED_HEALTH_FAILURE",
  "REMOTEASSIST_START_SELF_HOSTED_HEALTH_STATUS",
  "REMOTEASSIST_START_SELF_HOSTED_HEALTH_BODY",
  "REMOTEASSIST_START_SELF_HOSTED_HANG_PHASE",
  "REMOTEASSIST_START_SELF_HOSTED_TCP_LISTENERS",
  "REMOTEASSIST_START_SELF_HOSTED_UDP_LISTENERS",
  "REMOTEASSIST_START_SELF_HOSTED_PORT_QUERY_FAILURE",
  "REMOTEASSIST_HEALTH_ENDPOINT_TEST_WORKER_PATH",
  "REMOTEASSIST_HEALTH_ENDPOINT_TEST_HANDLER_SOURCE",
  "COMPOSE_PROJECT_NAME"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$oldHealthWorkerFunction = Get-Item Function:\Get-HealthEndpointWorkerPath -ErrorAction SilentlyContinue
$oldTcpConnectionFunction = Get-Item Function:\Get-NetTCPConnection -ErrorAction SilentlyContinue
$oldUdpEndpointFunction = Get-Item Function:\Get-NetUDPEndpoint -ErrorAction SilentlyContinue

function Read-StartFixtureLog([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    if ($_ -cmatch '^health-mock:') {
      $fields = [System.Text.UTF8Encoding]::new($false, $true).GetString([Convert]::FromBase64String($_.Substring(12))).Split([char]9)
      [pscustomobject]@{ kind = "health"; method = $fields[0]; url = $fields[1]; allowAutoRedirect = $fields[2]; useDefaultCredentials = $fields[3]; credentialsNull = $fields[4]; authorizationPresent = $fields[5] }
    } else {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    }
  })
}

function Get-StartFixturePhase([object[]]$Arguments) {
  if ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "info") { return "engine" }
  if (($Arguments -contains "ps") -and ($Arguments -contains "signaling")) { return "signaling-status" }
  if (($Arguments -contains "exec") -and ($Arguments -contains "-T") -and ($Arguments -contains "postgres")) { return "preflight" }
  if ($Arguments -contains "build" -and $Arguments -contains "signaling") { return "build" }
  if ($Arguments -contains "run" -and $Arguments -contains "signaling-migrate") { return "migrate" }
  if ($Arguments -contains "up" -and $Arguments -contains "postgres") { return "postgres" }
  if ($Arguments -contains "up" -and $Arguments -contains "--no-build") { return "services" }
  return "unknown"
}

function Assert-StartCommandContract([string]$Phase, [object[]]$Arguments, [object]$ExpectedProjectName = $null, [int]$ExpectedHealthTimeoutSeconds = 60) {
  switch ($Phase) {
    "engine" {
      Assert-StartFixture ($Arguments.Count -eq 1 -and $Arguments[0] -ceq "info") "The Docker Engine preflight must be a read-only docker info command."
    }
    "signaling-status" {
      Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "The signaling status guard did not use Docker Compose."
      Assert-StartFixture (($Arguments -contains "ps") -and ($Arguments -contains "--quiet") -and ($Arguments -contains "signaling")) "The signaling guard did not issue a read-only quiet status query for signaling."
      Assert-StartFixture (($Arguments -notcontains "stop") -and ($Arguments -notcontains "down") -and ($Arguments -notcontains "up") -and ($Arguments -notcontains "build") -and ($Arguments -notcontains "run") -and ($Arguments -notcontains "exec")) "The signaling status guard issued a mutating Docker operation."
    }
    "postgres" {
      Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "A PostgreSQL startup command did not invoke Docker Compose."
      Assert-StartFixture (($Arguments -contains "up") -and ($Arguments -contains "-d") -and ($Arguments -contains "--wait") -and ($Arguments -contains "postgres")) "The PostgreSQL startup command omitted its wait or service target."
    }
    "preflight" {
      Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "A role-preflight command did not invoke Docker Compose."
      Assert-StartFixture (($Arguments -contains "exec") -and ($Arguments -contains "-T") -and ($Arguments -contains "postgres") -and ($Arguments -contains "sh") -and ($Arguments -contains "-c")) "The role preflight must run a non-interactive shell command inside the PostgreSQL container."
      $scriptArgument = [string]$Arguments[-1]
      Assert-StartFixture ($scriptArgument -match "(?i)\bpsql\b" -and $scriptArgument -match "(?i)\bpg_roles\b") "The role preflight must query PostgreSQL roles using psql."
      Assert-StartFixture ($scriptArgument -match "PGCONNECT_TIMEOUT" -and $scriptArgument -match "statement_timeout" -and $scriptArgument -match "default_transaction_read_only=on") "The role preflight omitted bounded or read-only query settings."
      Assert-StartFixture ($scriptArgument -match "--host=127\.0\.0\.1") "The role preflight must use a bounded TCP connection to the PostgreSQL container."
      Assert-StartFixture ([regex]::IsMatch($scriptArgument, 'PGPASSWORD="\$2" psql --host=127\.0\.0\.1 --username="\$1".*?--command=''SELECT 1''', [System.Text.RegularExpressions.RegexOptions]::Singleline)) "The role credentials must be supplied through the container process environment for a read-only login probe."
      Assert-StartFixture ($scriptArgument -match 'probe_role "\$MIGRATION_DB_USER" "\$MIGRATION_DB_PASSWORD"' -and $scriptArgument -match 'probe_role "\$SIGNALING_DB_USER" "\$SIGNALING_DB_PASSWORD"') "The preflight omitted one of the configured migration/runtime credential probes."
      Assert-StartFixture ($scriptArgument -notmatch "(?i)10-remoteassist-roles\.sh|upgrade-postgres-roles|\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|CALL)\b") "The startup preflight must inspect roles without provisioning or upgrading them."
    }
    "build" {
      Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "A signaling build command did not invoke Docker Compose."
      Assert-StartFixture (($Arguments -contains "build") -and ($Arguments -contains "signaling")) "The signaling build command was incomplete."
    }
    "migrate" {
      Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "A database migration command did not invoke Docker Compose."
      Assert-StartFixture (($Arguments -contains "run") -and ($Arguments -contains "--rm") -and ($Arguments -contains "--no-deps") -and ($Arguments -contains "signaling-migrate")) "The one-shot migration command was incomplete."
    }
    "services" {
      Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "A service startup command did not invoke Docker Compose."
      Assert-StartFixture (($Arguments -contains "up") -and ($Arguments -contains "-d") -and ($Arguments -contains "--wait") -and ($Arguments -contains "--no-build")) "The remaining-services startup command omitted its wait or no-build guard."
    }
    default { throw "Unexpected self-hosted startup phase '$Phase'." }
  }
  if ($Phase -ne "engine") {
    $projectNameIndex = [Array]::IndexOf([object[]]$Arguments, "--project-name")
    $composeOperationIndexes = @()
    foreach ($operation in @("ps", "exec", "up", "build", "run")) {
      $index = [Array]::IndexOf([object[]]$Arguments, $operation)
      if ($index -ge 0) { $composeOperationIndexes += $index }
    }
    $operationIndex = ($composeOperationIndexes | Measure-Object -Minimum).Minimum
    if ($null -eq $ExpectedProjectName) {
      Assert-StartFixture ($projectNameIndex -eq -1) "$Phase unexpectedly overrode the Compose project name."
    } else {
      Assert-StartFixture ($projectNameIndex -ge 0 -and $projectNameIndex + 1 -lt $operationIndex -and $Arguments[$projectNameIndex + 1] -ceq $ExpectedProjectName) "$Phase did not select the expected Compose project before its operation."
    }
  }
  $waitTimeoutIndex = [Array]::IndexOf([object[]]$Arguments, "--wait-timeout")
  if ($Phase -in @("postgres", "services")) {
    $waitTimeoutCount = @($Arguments | Where-Object { $_ -ceq "--wait-timeout" }).Count
    Assert-StartFixture ($waitTimeoutCount -eq 1 -and $waitTimeoutIndex -ge 0 -and $waitTimeoutIndex + 1 -lt $Arguments.Count -and $Arguments[$waitTimeoutIndex + 1] -ceq [string]$ExpectedHealthTimeoutSeconds) "$Phase did not pass the expected bounded Compose health wait of $ExpectedHealthTimeoutSeconds seconds."
  } else {
    Assert-StartFixture ($waitTimeoutIndex -eq -1) "$Phase unexpectedly received a Compose health wait timeout."
  }
}

function Assert-StartFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

$partialStartupHint = "Some services may already be running after a partial startup; inspect Docker Compose service status. This script does not automatically stop or roll back services."
function Assert-PartialStartupFailure($Result, [string]$CaseName) {
  $transcript = [string]::Join("`n", [string[]]$Result.Output) + [string]$Result.Failure.Exception.Message
  Assert-StartFixture ($transcript.Contains($partialStartupHint)) "$CaseName did not explain partial-start state and the no-rollback behavior."
  Assert-StartFixture (!$transcript.Contains($syntheticSecret)) "$CaseName failure output exposed a synthetic deployment secret."

  foreach ($entry in @($Result.Calls | Where-Object kind -CEQ "docker")) {
    $arguments = @($entry.arguments | ForEach-Object { [string]$_ })
    $stopsPostgres = ($arguments -contains "stop") -and ($arguments -contains "postgres")
    $stopsStack = $arguments -contains "down"
    $removesPostgres = ($arguments -contains "rm") -and ($arguments -contains "postgres")
    $removesVolume = ($arguments -contains "volume") -and ($arguments -contains "rm")
    Assert-StartFixture (!($stopsPostgres -or $stopsStack -or $removesPostgres -or $removesVolume)) "$CaseName attempted to stop services or remove PostgreSQL data after a startup failure."
  }
}

function Invoke-StartFixture([string]$FailPhase = "", [int]$VerifyExit = 0, [string]$PreflightOutput = "remoteassist_roles_ready", [int]$PreflightExit = 0, [int]$EngineExit = 0, [hashtable]$Parameters = @{}, [string]$HealthFailure = "", [string]$HealthStatus = "200", [string]$HealthBody = '{"status":"ok"}', [string]$SignalingOutput = "", [int]$SignalingExit = 0, [switch]$SignalingThrows) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELF_HOSTED_FAIL_PHASE = $FailPhase
  $env:REMOTEASSIST_START_SELF_HOSTED_ENGINE_EXIT = [string]$EngineExit
  $env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_EXIT = [string]$SignalingExit
  $env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_OUTPUT = $SignalingOutput
  $env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_THROW = [string][bool]$SignalingThrows
  $env:REMOTEASSIST_START_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_OUTPUT = $PreflightOutput
  $env:REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_EXIT = [string]$PreflightExit
  $env:REMOTEASSIST_START_SELF_HOSTED_HEALTH_FAILURE = $HealthFailure
  $env:REMOTEASSIST_START_SELF_HOSTED_HEALTH_STATUS = $HealthStatus
  $env:REMOTEASSIST_START_SELF_HOSTED_HEALTH_BODY = $HealthBody
  $env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_WORKER_PATH = $healthWorkerFixture
  $env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_HANDLER_SOURCE = $healthHandlerFixture
  $failure = $null
  $output = @()
  try {
    $output = @(& $wrapperFixture @Parameters *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Calls = @(Read-StartFixtureLog $logPath)
  }
}

function Invoke-StartDockerTimeoutFixture([string]$HangPhase, [string]$ExecutablePath, [string]$HarnessPath, [string]$EnvPath, [string]$ComposePath) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$HarnessPath`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["PATH"] = (Split-Path -Parent $ExecutablePath) + [System.IO.Path]::PathSeparator + $env:PATH
  $startInfo.EnvironmentVariables["REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_WRAPPER"] = $wrapperFixture
  $startInfo.EnvironmentVariables["REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_ENV"] = $EnvPath
  $startInfo.EnvironmentVariables["REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_COMPOSE"] = $ComposePath
  $startInfo.EnvironmentVariables["REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_LOG"] = $logPath
  $startInfo.EnvironmentVariables["REMOTEASSIST_START_SELF_HOSTED_HANG_PHASE"] = $HangPhase
  $startInfo.EnvironmentVariables["REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_SECRET"] = "SYNTHETIC_START_TIMEOUT_SECRET_7e35"

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start the bounded Docker timeout fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $clock.Stop()
    $stdout = if ($stdoutTask.Wait(1000)) { $stdoutTask.GetAwaiter().GetResult().Trim() } else { "" }
    $stderr = if ($stderrTask.Wait(1000)) { $stderrTask.GetAwaiter().GetResult().Trim() } else { "" }
    $calls = @(Read-StartFixtureLog $logPath | Where-Object kind -CEQ "docker")
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      ElapsedMilliseconds = $clock.ElapsedMilliseconds
      Stdout = $stdout
      Stderr = $stderr
      Calls = $calls
    }
  } finally {
    $process.Dispose()
  }
}

$healthHandlerSource = @'
using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace RemoteAssist.StartFixture {
  public sealed class MockHandler : HttpMessageHandler {
    public bool AllowAutoRedirect { get; set; }
    public bool UseDefaultCredentials { get; set; }
    public ICredentials Credentials { get; set; }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) {
      var fields = new string[] {
        request.Method.Method,
        request.RequestUri.AbsoluteUri,
        AllowAutoRedirect.ToString(),
        UseDefaultCredentials.ToString(),
        (Credentials == null).ToString(),
        (request.Headers.Authorization != null).ToString()
      };
      var record = "health-mock:" + Convert.ToBase64String(Encoding.UTF8.GetBytes(String.Join("\t", fields)));
      File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_LOG"), record + Environment.NewLine, new UTF8Encoding(false));

      var failure = Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_HEALTH_FAILURE");
      if (failure == "timeout") throw new TaskCanceledException("synthetic endpoint timeout");
      if (failure == "network") throw new HttpRequestException("synthetic endpoint failure");
      if (failure == "hang") Thread.Sleep(TimeSpan.FromMinutes(1));
      var status = (HttpStatusCode)Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_HEALTH_STATUS"));
      var body = Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_HEALTH_BODY") ?? "";
      return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
    }
  }
}
'@

$productionHealthWorkerSource = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "self-hosted-health-endpoint-worker.ps1"))
$healthWorkerSource = @'
$ErrorActionPreference = "Stop"
$source = [System.IO.File]::ReadAllText($env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_HANDLER_SOURCE)
$parameters = @{ TypeDefinition = $source; ErrorAction = "Stop" }
if ($PSVersionTable.PSEdition -eq "Desktop") { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop; $parameters.ReferencedAssemblies = @([System.Net.Http.HttpMessageHandler].Assembly.Location) }
Add-Type @parameters
'@ + "`r`n" + $productionHealthWorkerSource.Replace("[System.Net.Http.HttpClientHandler]::new()", "[RemoteAssist.StartFixture.MockHandler]::new()")
if ($healthWorkerSource -ceq $productionHealthWorkerSource) { throw "The start health fixture did not use the production worker." }

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ kind = "docker"; arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "info") { $phase = "engine" }
  elseif (($arguments -contains "ps") -and ($arguments -contains "signaling")) { $phase = "signaling-status" }
  elseif (($arguments -contains "exec") -and ($arguments -contains "-T") -and ($arguments -contains "postgres")) { $phase = "preflight" }
  elseif (($arguments -contains "up") -and ($arguments -contains "postgres")) { $phase = "postgres" }
  elseif (($arguments -contains "build") -and ($arguments -contains "signaling")) { $phase = "build" }
  elseif (($arguments -contains "run") -and ($arguments -contains "signaling-migrate")) { $phase = "migrate" }
  elseif (($arguments -contains "up") -and ($arguments -contains "--no-build")) { $phase = "services" }
  else { $phase = "unknown" }
  if ($phase -ceq "engine") {
    $global:LASTEXITCODE = if ($env:REMOTEASSIST_START_SELF_HOSTED_ENGINE_EXIT -match '^-?\d+$') { [int]$env:REMOTEASSIST_START_SELF_HOSTED_ENGINE_EXIT } else { 0 }
    if ($global:LASTEXITCODE -ne 0) { Write-Error -Message "synthetic Docker Engine failure $syntheticSecret" -ErrorAction Continue }
  } elseif ($phase -ceq "signaling-status") {
    if ($env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_THROW -ceq "True") { throw "synthetic signaling status query failure $syntheticSecret" }
    $global:LASTEXITCODE = if ($env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_EXIT -match '^-?\d+$') { [int]$env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_EXIT } else { 0 }
    if ($env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_OUTPUT) { Write-Output $env:REMOTEASSIST_START_SELF_HOSTED_SIGNALING_OUTPUT }
  } elseif ($phase -ceq "preflight") {
    $global:LASTEXITCODE = if ($env:REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_EXIT -match '^-?\d+$') { [int]$env:REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_EXIT } else { 0 }
    $mockOutput = $env:REMOTEASSIST_START_SELF_HOSTED_PREFLIGHT_OUTPUT
    if ($mockOutput -ceq "remoteassist_roles_ready") { Write-Output "remoteassist_roles_ready" }
    elseif ($mockOutput -ceq "remoteassist_roles_missing") { Write-Output "remoteassist_roles_missing" }
    elseif ($mockOutput -ceq "remoteassist_migration_credentials_invalid") { Write-Output "remoteassist_migration_credentials_invalid" }
    elseif ($mockOutput -ceq "remoteassist_runtime_credentials_invalid") { Write-Output "remoteassist_runtime_credentials_invalid" }
    elseif ($mockOutput -ceq "remoteassist_preflight_unavailable") { Write-Output "remoteassist_preflight_unavailable" }
    elseif ($mockOutput -ceq "multiple_lines") { Write-Output "remoteassist_roles_ready"; Write-Output "unexpected diagnostic" }
    elseif ($mockOutput -ceq "blank_line") { Write-Output ("remoteassist_roles_ready" + [Environment]::NewLine + [Environment]::NewLine) }
    elseif ($mockOutput -ne "") { Write-Output $mockOutput }
  } else {
    $global:LASTEXITCODE = if ($phase -ceq $env:REMOTEASSIST_START_SELF_HOSTED_FAIL_PHASE) { 23 } else { 0 }
  }
}

# The startup port fixture mocks the read-only Windows listener APIs directly.
# Listener values are semicolon-separated `localPort:owningProcessId` pairs.
function global:Get-NetTCPConnection {
  [CmdletBinding()]
  param([int[]]$LocalPort, [string]$State)
  $record = [ordered]@{ kind = "host-tcp-query"; localPort = $LocalPort; state = $State }
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject $record -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($env:REMOTEASSIST_START_SELF_HOSTED_PORT_QUERY_FAILURE -ceq "tcp") { throw "synthetic TCP listener query failure" }
  foreach ($entry in ([string]$env:REMOTEASSIST_START_SELF_HOSTED_TCP_LISTENERS -split ';' | Where-Object { $_ })) {
    $parts = $entry.Split(':')
    if ($parts.Count -ne 2) { throw "invalid synthetic TCP listener fixture" }
    $port = [int]$parts[0]
    if ($LocalPort -and $port -notin $LocalPort) { continue }
    if ($State -and $State -cne "Listen") { continue }
    [pscustomobject]@{ LocalPort = $port; OwningProcess = [int]$parts[1]; State = "Listen" }
  }
}

function global:Get-NetUDPEndpoint {
  [CmdletBinding()]
  param([int[]]$LocalPort)
  $record = [ordered]@{ kind = "host-udp-query"; localPort = $LocalPort }
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject $record -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($env:REMOTEASSIST_START_SELF_HOSTED_PORT_QUERY_FAILURE -ceq "udp") { throw "synthetic UDP listener query failure" }
  foreach ($entry in ([string]$env:REMOTEASSIST_START_SELF_HOSTED_UDP_LISTENERS -split ';' | Where-Object { $_ })) {
    $parts = $entry.Split(':')
    if ($parts.Count -ne 2) { throw "invalid synthetic UDP listener fixture" }
    $port = [int]$parts[0]
    if ($LocalPort -and $port -notin $LocalPort) { continue }
    [pscustomobject]@{ LocalPort = $port; OwningProcess = [int]$parts[1] }
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $wrapperSource -Destination $wrapperFixture
  $boundedHealthHelper = Join-Path $PSScriptRoot "self-hosted-health.ps1"
  if (!(Test-Path -LiteralPath $boundedHealthHelper -PathType Leaf)) { throw "The shared bounded Docker helper is missing." }
  Copy-Item -LiteralPath $boundedHealthHelper -Destination (Join-Path $fixtureScripts "self-hosted-health.ps1")
  Copy-Item -LiteralPath $rolePreflightSource -Destination (Join-Path $fixtureScripts "postgres-role-preflight.ps1")
  $healthHelperSource = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
  if (!(Test-Path -LiteralPath $healthHelperSource -PathType Leaf)) { throw "The self-hosted HTTPS health helper is missing." }
  $healthHelperFixture = Join-Path $fixtureScripts "self-hosted-health-endpoint.ps1"
  Copy-Item -LiteralPath $healthHelperSource -Destination $healthHelperFixture
  $healthHandlerFixture = Join-Path $fixtureScripts "mock-health-handler.cs"
  $healthWorkerFixture = Join-Path $fixtureScripts "mock-health-worker.ps1"
  [System.IO.File]::WriteAllText($healthHandlerFixture, $healthHandlerSource, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($healthWorkerFixture, $healthWorkerSource, [System.Text.UTF8Encoding]::new($false))
  function global:Get-HealthEndpointWorkerPath { return $env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_WORKER_PATH }
  [System.IO.File]::WriteAllText($absoluteEnvFile, "SYNTHETIC_SECRET=$syntheticSecret`nPOSTGRES_PASSWORD=$syntheticSecret`nMIGRATION_DB_PASSWORD=$syntheticSecret`nSIGNALING_DB_PASSWORD=$syntheticSecret`nTURN_MIN_PORT=52000`nTURN_MAX_PORT=52002`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($absoluteComposeFile, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELF_HOSTED_LOG = $logPath
  $env:COMPOSE_PROJECT_NAME = "environment_selected_project"

  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$record = [ordered]@{ kind = "verify"; envFile = $EnvFile; composeFile = $ComposeFile; projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName"); projectName = $ProjectName }
$line = ConvertTo-Json -InputObject $record -Compress -Depth 4
[System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))

  # The copied wrapper resolves paths as if it were still in a repo. This verifies
  # default paths without reading or mutating the real deployment environment.
  Copy-Item -LiteralPath $absoluteEnvFile -Destination (Join-Path $fixtureDeploy ".env")
  Copy-Item -LiteralPath $absoluteComposeFile -Destination (Join-Path $fixtureDeploy "docker-compose.yml")

  if ($HostPortOnly) {
    $env:REMOTEASSIST_START_SELF_HOSTED_TCP_LISTENERS = ""
    $env:REMOTEASSIST_START_SELF_HOSTED_UDP_LISTENERS = ""
    $env:REMOTEASSIST_START_SELF_HOSTED_PORT_QUERY_FAILURE = ""
    $owner = Get-Process -Id $PID -ErrorAction Stop
    $ownerName = [string]$owner.ProcessName
    $ownerId = [string]$PID
    $portCases = @(
      @{ Protocol = "tcp"; Port = 80; Tcp = "80:$PID"; Udp = "" },
      @{ Protocol = "tcp"; Port = 443; Tcp = "443:$PID"; Udp = "" },
      @{ Protocol = "tcp"; Port = 3478; Tcp = "3478:$PID"; Udp = "" },
      @{ Protocol = "udp"; Port = 3478; Tcp = ""; Udp = "3478:$PID" },
      @{ Protocol = "udp"; Port = 52000; Tcp = ""; Udp = "52000:$PID" },
      @{ Protocol = "udp"; Port = 52001; Tcp = ""; Udp = "52001:$PID" },
      @{ Protocol = "udp"; Port = 52002; Tcp = ""; Udp = "52002:$PID" }
    )
    foreach ($case in $portCases) {
      $env:REMOTEASSIST_START_SELF_HOSTED_TCP_LISTENERS = $case.Tcp
      $env:REMOTEASSIST_START_SELF_HOSTED_UDP_LISTENERS = $case.Udp
      $result = Invoke-StartFixture
      Assert-StartFixture ($null -ne $result.Failure) "Startup did not reject occupied $($case.Protocol)/$($case.Port)."
      $dockerCalls = @($result.Calls | Where-Object kind -CEQ "docker")
      $phases = @($dockerCalls | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
      Assert-StartFixture (($phases -join ",") -ceq "engine,signaling-status") "Occupied $($case.Protocol)/$($case.Port) reached a Docker startup or migration phase: $($phases -join ',')."
      $mutations = @($dockerCalls | Where-Object {
        $arguments = @($_.arguments | ForEach-Object { [string]$_ })
        @("up", "build", "run", "exec") | Where-Object { $arguments -contains $_ }
      })
      Assert-StartFixture ($mutations.Count -eq 0) "Occupied $($case.Protocol)/$($case.Port) produced a Docker mutation."
      $transcript = [string]::Join("`n", [string[]]$result.Output) + [string]$result.Failure.Exception.Message
      Assert-StartFixture ($transcript -match "(?i)$($case.Protocol)" -and $transcript -match "\b$($case.Port)\b") "Occupied $($case.Protocol)/$($case.Port) diagnostic omitted the transport or port."
      Assert-StartFixture ($transcript.Contains($ownerName) -and $transcript.Contains($ownerId)) "Occupied $($case.Protocol)/$($case.Port) diagnostic omitted the owning process name or PID."
      Assert-StartFixture ($transcript -match "(?i)no services were changed") "Occupied $($case.Protocol)/$($case.Port) did not confirm no services were changed."
      Assert-StartFixture (!$transcript.Contains($syntheticSecret)) "Occupied $($case.Protocol)/$($case.Port) exposed a deployment secret."
      Write-Host "PASS occupied $($case.Protocol)/$($case.Port) is diagnosed before Docker mutations"
    }

    $env:REMOTEASSIST_START_SELF_HOSTED_TCP_LISTENERS = "52001:$PID;9000:$PID"
    $env:REMOTEASSIST_START_SELF_HOSTED_UDP_LISTENERS = "80:$PID;9001:$PID"
    $freeResult = Invoke-StartFixture
    Assert-StartFixture ($null -eq $freeResult.Failure) "Free host ports should preserve the existing startup flow. Failure=$($freeResult.Failure.Exception.Message)"
    $freeDocker = @($freeResult.Calls | Where-Object kind -CEQ "docker")
    $freePhases = @($freeDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    Assert-StartFixture (($freePhases -join ",") -ceq "engine,signaling-status,postgres,preflight,build,migrate,services") "Free host ports changed the startup phase order: $($freePhases -join ',')."
    $tcpQueryIndex = -1
    $udpQueryIndex = -1
    $statusCallIndex = -1
    $postgresCallIndex = -1
    for ($callIndex = 0; $callIndex -lt $freeResult.Calls.Count; $callIndex++) {
      $call = $freeResult.Calls[$callIndex]
      if ($call.kind -ceq "host-tcp-query") { $tcpQueryIndex = $callIndex }
      if ($call.kind -ceq "host-udp-query") { $udpQueryIndex = $callIndex }
      if ($call.kind -ceq "docker") {
        $phase = Get-StartFixturePhase @($call.arguments)
        if ($phase -ceq "signaling-status") { $statusCallIndex = $callIndex }
        if ($phase -ceq "postgres") { $postgresCallIndex = $callIndex }
      }
    }
    Assert-StartFixture ($statusCallIndex -ge 0 -and $tcpQueryIndex -gt $statusCallIndex -and $udpQueryIndex -gt $statusCallIndex -and $tcpQueryIndex -lt $postgresCallIndex -and $udpQueryIndex -lt $postgresCallIndex) "Host listener checks did not run after the read-only signaling guard and before PostgreSQL startup."
    Write-Host "PASS free host ports preserve the existing startup order"

    foreach ($queryFailure in @("tcp", "udp")) {
      $env:REMOTEASSIST_START_SELF_HOSTED_TCP_LISTENERS = ""
      $env:REMOTEASSIST_START_SELF_HOSTED_UDP_LISTENERS = ""
      $env:REMOTEASSIST_START_SELF_HOSTED_PORT_QUERY_FAILURE = $queryFailure
      $failedQuery = Invoke-StartFixture
      Assert-StartFixture ($null -ne $failedQuery.Failure) "A $queryFailure listener-query error did not fail closed."
      $dockerCalls = @($failedQuery.Calls | Where-Object kind -CEQ "docker")
      Assert-StartFixture (($dockerCalls.Count -eq 2) -and ((@($dockerCalls | ForEach-Object { Get-StartFixturePhase @($_.arguments) }) -join ",") -ceq "engine,signaling-status")) "A $queryFailure listener-query error reached a Docker mutation."
      $transcript = [string]::Join("`n", [string[]]$failedQuery.Output) + [string]$failedQuery.Failure.Exception.Message
      Assert-StartFixture ($transcript -match "(?i)(could not|unable to).*(inspect|check|query).*(port|listener)" -and $transcript -match "(?i)no services were changed") "A $queryFailure listener-query error lacked a fixed no-change diagnostic."
      Assert-StartFixture (!$transcript.Contains("synthetic $($queryFailure.ToUpperInvariant()) listener query failure") -and !$transcript.Contains($syntheticSecret)) "A $queryFailure listener-query failure exposed raw output or a secret."
      Write-Host "PASS $queryFailure listener-query errors fail closed before Docker mutations"
    }
    return
  }

  if ($DockerTimeoutOnly) {
    $mockDockerPath = Join-Path $fixtureScripts "docker.exe"
    $mockDockerSourcePath = Join-Path $fixtureScripts "docker-timeout-fixture.cs"
    $timeoutHarnessPath = Join-Path $fixtureScripts "invoke-start-timeout-fixture.ps1"
    $mockDockerSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class RemoteAssistStartTimeoutDockerFixture {
  private static string Quote(string value) {
    return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t") + "\"";
  }

  private static string GetPhase(string[] args) {
    if (args.Length == 1 && args[0] == "info") return "engine";
    if (Array.IndexOf(args, "ps") >= 0 && Array.IndexOf(args, "signaling") >= 0) return "signaling-status";
    if (Array.IndexOf(args, "exec") >= 0 && Array.IndexOf(args, "postgres") >= 0) return "preflight";
    if (Array.IndexOf(args, "build") >= 0 && Array.IndexOf(args, "signaling") >= 0) return "build";
    if (Array.IndexOf(args, "run") >= 0 && Array.IndexOf(args, "signaling-migrate") >= 0) return "migrate";
    if (Array.IndexOf(args, "up") >= 0 && Array.IndexOf(args, "--no-build") >= 0) return "services";
    if (Array.IndexOf(args, "up") >= 0 && Array.IndexOf(args, "postgres") >= 0) return "postgres";
    return "unknown";
  }

  public static int Main(string[] args) {
    string phase = GetPhase(args);
    string callLog = Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_LOG");
    StringBuilder encodedArguments = new StringBuilder();
    for (int i = 0; i < args.Length; i++) {
      if (i > 0) encodedArguments.Append(',');
      encodedArguments.Append(Quote(args[i]));
    }
    string record = "{\"kind\":\"docker\",\"pid\":" + Process.GetCurrentProcess().Id + ",\"phase\":" + Quote(phase) + ",\"arguments\":[" + encodedArguments + "]}" + Environment.NewLine;
    File.AppendAllText(callLog, record, new UTF8Encoding(false));

    if (phase == Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_HANG_PHASE")) {
      string secret = Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_SECRET");
      Console.WriteLine(secret + " stdout diagnostic");
      Console.Error.WriteLine(secret + " stderr diagnostic");
      Thread.Sleep(TimeSpan.FromMinutes(1));
      return 0;
    }
    if (phase == "preflight") Console.WriteLine("remoteassist_roles_ready");
    return 0;
  }
}
'@
    [System.IO.File]::WriteAllText($mockDockerSourcePath, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))
    $compilerCandidates = @(
      (Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
      (Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe")
    )
    $csharpCompiler = $compilerCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (!$csharpCompiler) { throw "The .NET Framework compiler required for the synthetic Docker executable is unavailable." }
    $compileOutput = @(& $csharpCompiler /nologo /target:exe ("/out:" + $mockDockerPath) $mockDockerSourcePath 2>&1)
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $mockDockerPath -PathType Leaf)) {
      throw ("Could not compile the synthetic Docker timeout executable: " + [string]::Join("`n", [string[]]$compileOutput))
    }

    $timeoutHarness = @'
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
try {
  & $env:REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_WRAPPER `
    -EnvFile $env:REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_ENV `
    -ComposeFile $env:REMOTEASSIST_START_SELF_HOSTED_TIMEOUT_COMPOSE `
    -ProjectName timeout_fixture -DockerTimeoutSeconds 1 *>&1 | ForEach-Object { [string]$_ } | Write-Output
  exit 0
} catch {
  Write-Output ("FIXTURE_ERROR: " + $_.Exception.Message)
  exit 7
}
'@
    [System.IO.File]::WriteAllText($timeoutHarnessPath, $timeoutHarness, [System.Text.UTF8Encoding]::new($false))

    $timeoutCases = @(
      @{ Name = "Docker Engine"; HangPhase = "engine"; ErrorCode = "docker_engine_query_timeout"; Phases = @("engine"); Partial = $false },
      @{ Name = "signaling status"; HangPhase = "signaling-status"; ErrorCode = "signaling_status_query_timeout"; Phases = @("engine", "signaling-status"); Partial = $false },
      @{ Name = "PostgreSQL startup"; HangPhase = "postgres"; ErrorCode = "postgres_start_timeout"; Phases = @("engine", "signaling-status", "postgres"); Partial = $true }
    )
    foreach ($case in $timeoutCases) {
      $result = Invoke-StartDockerTimeoutFixture $case.HangPhase $mockDockerPath $timeoutHarnessPath $absoluteEnvFile $absoluteComposeFile
      Assert-StartFixture (!$result.TimedOut -and $null -ne $result.ExitCode -and $result.ExitCode -eq 7) "$($case.Name) timeout did not return a wrapper failure within the outer process bound. elapsed=$($result.ElapsedMilliseconds)ms; stdout=$($result.Stdout); stderr=$($result.Stderr)"
      Assert-StartFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name) timeout emitted unexpected PowerShell stderr: $($result.Stderr)"
      Assert-StartFixture ($result.Stdout.Contains($case.ErrorCode)) "$($case.Name) timeout omitted fixed error code $($case.ErrorCode): $($result.Stdout)"
      Assert-StartFixture (!$result.Stdout.Contains("SYNTHETIC_START_TIMEOUT_SECRET_7e35")) "$($case.Name) timeout leaked Docker stdout/stderr diagnostics."
      Assert-StartFixture ($result.ElapsedMilliseconds -lt 8000) "$($case.Name) timeout exceeded the Docker command timeout plus bounded cleanup (elapsed=$($result.ElapsedMilliseconds)ms)."
      $phases = @($result.Calls | ForEach-Object { [string]$_.phase })
      Assert-StartFixture (($phases -join ",") -ceq ($case.Phases -join ",")) "$($case.Name) timeout reached later Docker operations: phases=$($phases -join ',')"
      foreach ($entry in $result.Calls) {
        Assert-StartCommandContract ([string]$entry.phase) @($entry.arguments) "timeout_fixture"
      }
      if ($case.Partial) { Assert-StartFixture ($result.Stdout.Contains($partialStartupHint)) "$($case.Name) timeout omitted partial-start/no-rollback guidance." }
      else { Assert-StartFixture (($result.Stdout -match "No services were changed|Docker Desktop or check the active Docker context")) "$($case.Name) timeout omitted the pre-start/no-mutation guidance." }

      $survivors = @($result.Calls | ForEach-Object { Get-Process -Id ([int]$_.pid) -ErrorAction SilentlyContinue } | Where-Object { $null -ne $_ })
      if ($survivors.Count -gt 0) {
        foreach ($survivor in $survivors) { Stop-Process -Id $survivor.Id -Force -ErrorAction SilentlyContinue }
        Assert-StartFixture $false "$($case.Name) timeout left a synthetic Docker child running; it was terminated by the fixture."
      }
      $writeCalls = @($result.Calls | Where-Object { @($_.arguments) -contains "stop" -or @($_.arguments) -contains "down" -or @($_.arguments) -contains "rm" })
      Assert-StartFixture ($writeCalls.Count -eq 0) "$($case.Name) timeout initiated an automatic stop, rollback, or removal."
      Write-Host "PASS $($case.Name) timeout: fixed/redacted error, bounded child termination, and no later phase"
    }
    Write-Host ("PASS {0} bounded self-hosted Docker startup timeout cases" -f $timeoutCases.Count)
    return
  }

  if ($SignalingGuardOnly) {
    $defaultResult = Invoke-StartFixture
    Assert-StartFixture ($null -eq $defaultResult.Failure) "Startup with no running signaling container should preserve the existing startup flow. Failure=$($defaultResult.Failure.Exception.Message)"
    $defaultDocker = @($defaultResult.Calls | Where-Object kind -CEQ "docker")
    $defaultPhases = @($defaultDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    Assert-StartFixture (($defaultPhases -join ",") -ceq "engine,signaling-status,postgres,preflight,build,migrate,services") "No-signaling startup did not preserve the expected read-only guard and startup phase order. Phases=$($defaultPhases -join ',')"
    $defaultStatus = @($defaultDocker | Where-Object { (Get-StartFixturePhase @($_.arguments)) -ceq "signaling-status" })
    Assert-StartFixture ($defaultStatus.Count -eq 1) "No-signaling startup did not make exactly one signaling status query."
    Assert-StartCommandContract "signaling-status" @($defaultStatus[0].arguments)
    foreach ($entry in $defaultDocker) {
      $phase = Get-StartFixturePhase @($entry.arguments)
      if ($phase -eq "signaling-status") {
        Assert-StartFixture (($entry.arguments -contains [System.IO.Path]::GetFullPath((Join-Path $fixtureDeploy ".env"))) -and ($entry.arguments -contains [System.IO.Path]::GetFullPath((Join-Path $fixtureDeploy "docker-compose.yml")))) "The signaling status query did not use the validated default env and Compose files."
      }
    }
    Write-Host "PASS no running signaling container preserves the normal startup phase order"

    $customEnvPath = Join-Path $fixtureDeploy "alternate.env"
    $customComposePath = Join-Path $fixtureDeploy "alternate-compose.yml"
    Copy-Item -LiteralPath $absoluteEnvFile -Destination $customEnvPath
    Copy-Item -LiteralPath $absoluteComposeFile -Destination $customComposePath
    $selectedParameters = @{ EnvFile = "deploy\alternate.env"; ComposeFile = "deploy\alternate-compose.yml"; ProjectName = "tenant_one" }
    $runningResult = Invoke-StartFixture -Parameters $selectedParameters -SignalingOutput "synthetic-signaling-container-id"
    Assert-StartFixture ($null -ne $runningResult.Failure) "Startup accepted an already-running signaling container."
    $runningDocker = @($runningResult.Calls | Where-Object kind -CEQ "docker")
    $runningPhases = @($runningDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    Assert-StartFixture (($runningPhases -join ",") -ceq "engine,signaling-status") "A running signaling container was not rejected before all startup mutations. Phases=$($runningPhases -join ',')"
    $runningStatus = @($runningDocker | Where-Object { (Get-StartFixturePhase @($_.arguments)) -ceq "signaling-status" })
    Assert-StartFixture ($runningStatus.Count -eq 1) "The running-signaling case did not make exactly one status query."
    Assert-StartCommandContract "signaling-status" @($runningStatus[0].arguments) "tenant_one"
    Assert-StartFixture (($runningStatus[0].arguments -contains [System.IO.Path]::GetFullPath($customEnvPath)) -and ($runningStatus[0].arguments -contains [System.IO.Path]::GetFullPath($customComposePath))) "The signaling query did not use the selected custom env and Compose paths."
    $runningText = [string]::Join("`n", [string[]]$runningResult.Output) + [string]$runningResult.Failure.Exception.Message
    Assert-StartFixture ($runningText -match "(?i)signaling is already running" -and $runningText -match "upgrade-self-hosted\.ps1" -and $runningText -match "No services were changed") "The running-signaling diagnostic did not guide the operator to the upgrade workflow without claiming changes."
    Assert-StartFixture (!$runningText.Contains($syntheticSecret) -and !$runningText.Contains("synthetic-signaling-container-id")) "The running-signaling diagnostic leaked a secret or container identifier."
    Write-Host "PASS running signaling fails before changes and uses the selected Compose project"

    foreach ($queryFailure in @(
      @{ Name = "nonzero status query"; Parameters = @{ SignalingExit = 17 } },
      @{ Name = "thrown status query"; Parameters = @{ SignalingThrows = $true } }
    )) {
      $failureExit = 0
      if ($queryFailure.Parameters.ContainsKey("SignalingExit")) { $failureExit = [int]$queryFailure.Parameters.SignalingExit }
      $failureThrows = $queryFailure.Parameters.ContainsKey("SignalingThrows") -and [bool]$queryFailure.Parameters.SignalingThrows
      $failedQuery = Invoke-StartFixture -Parameters $selectedParameters -SignalingExit $failureExit -SignalingThrows:$failureThrows
      Assert-StartFixture ($null -ne $failedQuery.Failure) "Startup did not fail closed on $($queryFailure.Name)."
      $failedDocker = @($failedQuery.Calls | Where-Object kind -CEQ "docker")
      $failedPhases = @($failedDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
      Assert-StartFixture (($failedPhases -join ",") -ceq "engine,signaling-status") "A $($queryFailure.Name) reached a mutating or later startup phase. Phases=$($failedPhases -join ',')"
      $failedQueryText = [string]::Join("`n", [string[]]$failedQuery.Output) + [string]$failedQuery.Failure.Exception.Message
      Assert-StartFixture ($failedQueryText -match "(?i)could not determine whether signaling is already running|status query") "The $($queryFailure.Name) did not produce a bounded startup diagnostic."
      Assert-StartFixture (!$failedQueryText.Contains($syntheticSecret) -and !$failedQueryText.Contains("synthetic signaling status query failure")) "The $($queryFailure.Name) exposed a raw diagnostic or secret."
      Write-Host "PASS $($queryFailure.Name) fails closed before any startup change"
    }
    return
  }

  $defaultResult = Invoke-StartFixture
  Assert-StartFixture ($null -eq $defaultResult.Failure) "Default startup path failed unexpectedly."
  Assert-StartFixture ($defaultResult.Calls.Count -gt 0 -and $defaultResult.Calls[0].kind -ceq "verify") "The wrapper started Docker before validating configuration."
  $defaultVerifier = @($defaultResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StartFixture ($defaultVerifier.Count -eq 1) "The wrapper did not run config validation exactly once."
  $preflightResult = Invoke-StartFixture -Parameters @{ PreflightOnly = $true }
  Assert-StartFixture ($null -eq $preflightResult.Failure) "Read-only self-hosted preflight failed unexpectedly."
  $preflightTranscript = [string]::Join("`n", [string[]]$preflightResult.Output)
  Assert-StartFixture ($preflightTranscript -match "(?i)preflight passed" -and $preflightTranscript -match "no services were started or changed") "Read-only preflight omitted its no-change success summary."
  $preflightDocker = @($preflightResult.Calls | Where-Object kind -CEQ "docker")
  $preflightPhases = @($preflightDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
  Assert-StartFixture (($preflightPhases -join ",") -ceq "engine,signaling-status") "Read-only preflight reached a mutating Docker phase: $($preflightPhases -join ",")"
  Assert-StartFixture (@($preflightResult.Calls | Where-Object kind -CEQ "verify").Count -eq 1) "Read-only preflight did not validate configuration exactly once."
  Write-Host "PASS -PreflightOnly validates configuration, Docker, signaling and ports without startup mutations"
  $invalidPreflightHealth = Invoke-StartFixture -Parameters @{ PreflightOnly = $true; HealthCheckUrl = "https://health.example.invalid/healthz" }
  Assert-StartFixture ($null -ne $invalidPreflightHealth.Failure) "-PreflightOnly accepted an endpoint probe that cannot run before service startup."
  Assert-StartFixture ($invalidPreflightHealth.Calls.Count -eq 0) "An invalid -PreflightOnly health probe reached validation or Docker."
  Write-Host "PASS -PreflightOnly rejects an endpoint probe before any side effect"
  Assert-StartFixture ([System.IO.Path]::IsPathRooted($defaultVerifier[0].envFile)) "The verifier did not receive an absolute default env path."
  Assert-StartFixture ([System.IO.Path]::IsPathRooted($defaultVerifier[0].composeFile)) "The verifier did not receive an absolute default Compose path."
  $defaultDocker = @($defaultResult.Calls | Where-Object kind -CEQ "docker")
  $defaultPhases = @($defaultDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
  Assert-StartFixture (($defaultPhases -join ",") -ceq "engine,signaling-status,postgres,preflight,build,migrate,services") "Default startup did not check Docker Engine and signaling status before PostgreSQL, role preflight, build, migration, and services in order."
  Assert-StartFixture (@($defaultResult.Calls | Where-Object kind -CEQ "health").Count -eq 0) "Startup unexpectedly probed an HTTPS endpoint when -HealthCheckUrl was omitted."
  Assert-StartFixture (@($defaultDocker | Where-Object { (Get-StartFixturePhase @($_.arguments)) -ceq "engine" }).Count -eq 1) "Default startup did not check Docker Engine exactly once."
  Assert-StartFixture ($defaultResult.Calls[0].kind -ceq "verify" -and $defaultResult.Calls[1].kind -ceq "docker" -and (Get-StartFixturePhase @($defaultResult.Calls[1].arguments)) -ceq "engine") "The Docker Engine check did not run immediately after deployment configuration validation."
  foreach ($entry in $defaultDocker) {
    $phase = Get-StartFixturePhase @($entry.arguments)
    Assert-StartCommandContract $phase @($entry.arguments)
    if ($phase -ne "engine") {
      Assert-StartFixture ($entry.arguments -contains "--env-file") "A Compose startup phase omitted --env-file."
      Assert-StartFixture ($entry.arguments -contains "-f") "A Compose startup phase omitted -f."
      Assert-StartFixture (($entry.arguments -contains $defaultVerifier[0].envFile) -and ($entry.arguments -contains $defaultVerifier[0].composeFile)) "A Compose phase did not reuse the validated absolute paths."
    }
  }
  $defaultTranscript = [string]::Join("`n", [string[]]$defaultResult.Output)
  Assert-StartFixture (!$defaultTranscript.Contains($syntheticSecret)) "Startup output exposed a synthetic deployment secret."
  Write-Host "PASS default paths validate before startup and run Compose phases in order"

  foreach ($invalidHealthUrl in @("http://health.synthetic.invalid/healthz", "https://health.synthetic.invalid/healthz?token=synthetic")) {
    $invalidHealth = Invoke-StartFixture -Parameters @{ HealthCheckUrl = $invalidHealthUrl }
    Assert-StartFixture ($null -ne $invalidHealth.Failure) "Invalid health URL '$invalidHealthUrl' was accepted."
    Assert-StartFixture ($invalidHealth.Calls.Count -eq 0) "Invalid health URL reached config validation or Docker before rejection."
    $invalidHealthText = [string]$invalidHealth.Failure.Exception.Message + [string]::Join("`n", [string[]]$invalidHealth.Output)
    Assert-StartFixture (!$invalidHealthText.Contains($invalidHealthUrl) -and !$invalidHealthText.Contains($syntheticSecret)) "Invalid health URL diagnostics leaked the URL or a synthetic secret."
  }
  Write-Host "PASS invalid HTTPS health URLs are rejected before validation or Docker side effects"

  $healthUrl = "https://health.synthetic.invalid/healthz"
  $healthSuccess = Invoke-StartFixture -Parameters @{ HealthCheckUrl = $healthUrl }
  Assert-StartFixture ($null -eq $healthSuccess.Failure) "Startup with a successful HTTPS health endpoint failed: $($healthSuccess.Failure.Exception.Message)"
  $healthEvent = @($healthSuccess.Calls | Where-Object kind -CEQ "health")
  Assert-StartFixture ($healthEvent.Count -eq 1) "Startup did not make exactly one HTTPS health check after Compose completed."
  Assert-StartFixture ($healthSuccess.Calls[-1].kind -ceq "health" -and $healthEvent[0].method -ceq "GET" -and $healthEvent[0].url -ceq $healthUrl) "The HTTPS health GET did not follow the final Compose health phase."
  $healthSuccessText = [string]::Join("`n", [string[]]$healthSuccess.Output)
  Assert-StartFixture ($healthSuccessText -match "External HTTPS /healthz verification passed" -and !$healthSuccessText.Contains($healthUrl) -and !$healthSuccessText.Contains($syntheticSecret)) "Successful endpoint output omitted confirmation or disclosed endpoint/secret data."
  Write-Host "PASS optional anonymous HTTPS endpoint is checked once after the final Compose health phase"

  foreach ($failureCase in @(@{ Name = "unhealthy response"; Failure = ""; Status = "503" }, @{ Name = "timeout"; Failure = "timeout"; Status = "200" })) {
    $failedHealth = Invoke-StartFixture -Parameters @{ HealthCheckUrl = $healthUrl } -HealthFailure $failureCase.Failure -HealthStatus $failureCase.Status
    Assert-StartFixture ($null -ne $failedHealth.Failure) "Startup accepted endpoint $($failureCase.Name)."
    Assert-StartFixture ($failedHealth.Calls[-1].kind -ceq "health") "Endpoint $($failureCase.Name) did not fail after the final Compose phase."
    $failedHealthText = [string]::Join("`n", [string[]]$failedHealth.Output) + [string]$failedHealth.Failure.Exception.Message
    Assert-StartFixture ($failedHealthText -match "External HTTPS /healthz verification failed" -and $failedHealthText -match "does not automatically stop or roll back services") "Endpoint $($failureCase.Name) lacked partial-start/no-rollback guidance."
    Assert-StartFixture (!$failedHealthText.Contains($healthUrl) -and !$failedHealthText.Contains($syntheticSecret)) "Endpoint $($failureCase.Name) output leaked the URL or synthetic deployment secret."
    Assert-PartialStartupFailure $failedHealth "Endpoint $($failureCase.Name)"
    Write-Host "PASS endpoint $($failureCase.Name) fails without rollback and keeps diagnostics redacted"
  }

  $timeoutClock = [System.Diagnostics.Stopwatch]::StartNew()
  $blockedHealth = Invoke-StartFixture -Parameters @{ HealthCheckUrl = $healthUrl } -HealthFailure "hang"
  $timeoutClock.Stop()
  Assert-StartFixture ($null -ne $blockedHealth.Failure) "Startup accepted an HTTPS worker that never returned."
  Assert-StartFixture ($timeoutClock.Elapsed.TotalSeconds -lt 10) "A blocked HTTPS worker exceeded the eight-second hard endpoint deadline plus cleanup margin (elapsed=$([math]::Round($timeoutClock.Elapsed.TotalSeconds, 2))s)."
  Assert-StartFixture ($blockedHealth.Calls[-1].kind -ceq "health") "A blocked HTTPS worker was not the final startup action."
  Assert-PartialStartupFailure $blockedHealth "Blocked HTTPS endpoint"
  Write-Host ("PASS blocked HTTPS worker is terminated within the hard deadline without rollback ({0:N2}s)" -f $timeoutClock.Elapsed.TotalSeconds)

  $engineFailure = Invoke-StartFixture -EngineExit 1
  Assert-StartFixture ($null -ne $engineFailure.Failure) "The wrapper continued when Docker Engine was unavailable."
  $engineCalls = @($engineFailure.Calls | Where-Object kind -CEQ "docker")
  Assert-StartFixture ($engineCalls.Count -eq 1) "The Docker Engine failure did not stop after exactly one Docker call."
  Assert-StartCommandContract "engine" @($engineCalls[0].arguments)
  Assert-StartFixture (@($engineFailure.Calls | Where-Object kind -CEQ "docker" | Where-Object { (Get-StartFixturePhase @($_.arguments)) -ne "engine" }).Count -eq 0) "The wrapper ran a Compose phase after Docker Engine failed."
  Assert-StartFixture (@($engineFailure.Calls | Where-Object kind -CEQ "verify").Count -eq 1) "The Engine failure case did not validate deployment configuration before probing Docker."
  $engineFailureTranscript = [string]::Join("`n", [string[]]$engineFailure.Output) + [string]$engineFailure.Failure.Exception.Message
  $engineUnavailableHint = "Docker Engine preflight failed (exit 1; docker_engine_query_failed; category=unknown). Inspect the Docker CLI/daemon diagnostics and active context, then retry."
  Assert-StartFixture ($engineFailureTranscript.Contains($engineUnavailableHint)) "The unavailable Engine diagnostic did not provide a categorized recovery hint."
  Assert-StartFixture (!$engineFailureTranscript.Contains("synthetic Docker Engine failure") -and !$engineFailureTranscript.Contains($syntheticSecret)) "The Engine failure diagnostic exposed raw Docker output or a synthetic secret."
  Write-Host "PASS unavailable Docker Engine fails closed with a fixed redacted hint before Compose startup"

  $customEnvPath = Join-Path $fixtureDeploy "alternate.env"
  $customComposePath = Join-Path $fixtureDeploy "alternate-compose.yml"
  Copy-Item -LiteralPath $absoluteEnvFile -Destination $customEnvPath
  Copy-Item -LiteralPath $absoluteComposeFile -Destination $customComposePath
  $customHealthTimeoutSeconds = 37
  $customResult = Invoke-StartFixture -Parameters @{ EnvFile = "deploy\alternate.env"; ComposeFile = "deploy\alternate-compose.yml"; ProjectName = "tenant_one"; HealthTimeoutSeconds = $customHealthTimeoutSeconds }
  if ($null -ne $customResult.Failure) { throw "Custom startup paths failed unexpectedly: $($customResult.Failure.Exception.Message)" }
  $customVerifier = @($customResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StartFixture ($customVerifier.Count -eq 1) "The custom-path startup did not validate configuration exactly once."
  Assert-StartFixture ($customVerifier[0].envFile -ceq [System.IO.Path]::GetFullPath($customEnvPath)) "The verifier received an incorrect custom env path."
  Assert-StartFixture ($customVerifier[0].composeFile -ceq [System.IO.Path]::GetFullPath($customComposePath)) "The verifier received an incorrect custom Compose path."
  Assert-StartFixture ($customVerifier[0].projectNameSpecified -and $customVerifier[0].projectName -ceq "tenant_one") "The verifier did not receive the explicit Compose project name."
  $customDocker = @($customResult.Calls | Where-Object kind -CEQ "docker")
  foreach ($entry in $customDocker) {
    $phase = Get-StartFixturePhase @($entry.arguments)
    Assert-StartCommandContract $phase @($entry.arguments) "tenant_one" $customHealthTimeoutSeconds
    if ($phase -ne "engine") {
      Assert-StartFixture (($entry.arguments -contains [System.IO.Path]::GetFullPath($customEnvPath)) -and ($entry.arguments -contains [System.IO.Path]::GetFullPath($customComposePath))) "A Compose phase did not reuse the validated custom paths."
    }
  }
  $customDockerPhases = @($customDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
  Assert-StartFixture (($customDockerPhases -join ",") -ceq "engine,signaling-status,postgres,preflight,build,migrate,services") "Custom startup did not probe Docker Engine and signaling status before running its Compose phases."
  Write-Host "PASS optional relative paths are resolved and passed to validation"

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidProjectResult = Invoke-StartFixture -Parameters @{ ProjectName = $invalidProjectName }
    Assert-StartFixture ($null -ne $invalidProjectResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-StartFixture ($invalidProjectResult.Calls.Count -eq 0) "Docker or config validation was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before verifier or Docker"

  foreach ($invalidHealthTimeout in @(0, 301)) {
    $invalidTimeoutResult = Invoke-StartFixture -Parameters @{ HealthTimeoutSeconds = $invalidHealthTimeout }
    Assert-StartFixture ($null -ne $invalidTimeoutResult.Failure) "Out-of-range health timeout '$invalidHealthTimeout' was accepted."
    Assert-StartFixture ($invalidTimeoutResult.Calls.Count -eq 0) "Verifier or Docker was invoked before rejecting health timeout '$invalidHealthTimeout'."
  }
  Write-Host "PASS health timeout values outside 1-300 seconds fail before verifier or Docker"

  $secondProjectResult = Invoke-StartFixture -Parameters @{ ProjectName = "tenant_two" }
  Assert-StartFixture ($null -eq $secondProjectResult.Failure) "A second explicit Compose project failed unexpectedly."
  foreach ($entry in @($secondProjectResult.Calls | Where-Object kind -CEQ "docker")) {
    $phase = Get-StartFixturePhase @($entry.arguments)
    Assert-StartCommandContract $phase @($entry.arguments) "tenant_two"
  }
  Write-Host "PASS a second project name is reused across all startup Compose phases"

  $quotedEnvPath = Join-Path $fixtureDeploy "operator's-legacy.env"
  $quotedComposePath = Join-Path $fixtureDeploy "operator's-compose.yml"
  Copy-Item -LiteralPath $absoluteEnvFile -Destination $quotedEnvPath
  Copy-Item -LiteralPath $absoluteComposeFile -Destination $quotedComposePath
  $quotedPathResult = Invoke-StartFixture -PreflightOutput "remoteassist_roles_missing" -Parameters @{
    EnvFile = "deploy\operator's-legacy.env"
    ComposeFile = "deploy\operator's-compose.yml"
  }
  Assert-StartFixture ($null -ne $quotedPathResult.Failure) "The wrapper continued when the custom deployment was missing PostgreSQL roles."
  $quotedPathDocker = @($quotedPathResult.Calls | Where-Object kind -CEQ "docker")
  $quotedPathPhases = @($quotedPathDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
  Assert-StartFixture (($quotedPathPhases -join ",") -ceq "engine,signaling-status,postgres,preflight") "The missing-role upgrade hint did not stop before build, migration, or service startup."
  $quotedPathVerifier = @($quotedPathResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StartFixture ($quotedPathVerifier.Count -eq 1 -and
    $quotedPathVerifier[0].envFile -ceq [System.IO.Path]::GetFullPath($quotedEnvPath) -and
    $quotedPathVerifier[0].composeFile -ceq [System.IO.Path]::GetFullPath($quotedComposePath)) "The missing-role scenario did not validate the same custom deployment paths."
  $quotedPathTranscript = [string]::Join("`n", [string[]]$quotedPathResult.Output) + [string]$quotedPathResult.Failure.Exception.Message
  $escapedEnvArgument = "'" + [System.IO.Path]::GetFullPath($quotedEnvPath).Replace("'", "''") + "'"
  $escapedComposeArgument = "'" + [System.IO.Path]::GetFullPath($quotedComposePath).Replace("'", "''") + "'"
  Assert-StartFixture ($quotedPathTranscript.Contains("-EnvFile $escapedEnvArgument") -and
    $quotedPathTranscript.Contains("-ComposeFile $escapedComposeArgument")) "The upgrade hint did not preserve and PowerShell-escape both custom paths."
  Assert-StartFixture (!$quotedPathTranscript.Contains($syntheticSecret)) "The custom-path upgrade hint exposed a synthetic deployment secret."
  Write-Host "PASS missing-role upgrade hint preserves escaped custom env/Compose paths and stops before later startup phases"

  foreach ($phase in @("postgres", "build", "migrate", "services")) {
    $failedResult = Invoke-StartFixture -FailPhase $phase
    Assert-StartFixture ($null -ne $failedResult.Failure) "The wrapper accepted a failing '$phase' phase."
    $failedDocker = @($failedResult.Calls | Where-Object kind -CEQ "docker")
    $failedPhases = @($failedDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    $expectedThroughFailure = if ($phase -ceq "postgres") { @("engine", "signaling-status", "postgres") } else { @("engine", "signaling-status", "postgres", "preflight") + @("build", "migrate", "services")[0..([Array]::IndexOf(@("build", "migrate", "services"), $phase))] }
    Assert-StartFixture (($failedPhases -join ",") -ceq ($expectedThroughFailure -join ",")) "The wrapper continued after the '$phase' phase failed."
    foreach ($entry in $failedDocker) { Assert-StartCommandContract (Get-StartFixturePhase @($entry.arguments)) @($entry.arguments) }
    $failedVerifier = @($failedResult.Calls | Where-Object kind -CEQ "verify")
    Assert-StartFixture ($failedVerifier.Count -eq 1) "The wrapper skipped config validation before '$phase'."
    $failureTranscript = [string]::Join("`n", [string[]]$failedResult.Output) + [string]$failedResult.Failure.Exception.Message
    Assert-StartFixture (!$failureTranscript.Contains($syntheticSecret)) "The '$phase' failure output exposed a synthetic deployment secret."
    Assert-StartFixture ($failureTranscript.Contains("does not automatically stop or roll back services")) "The '$phase' failure did not explain that startup is not automatically stopped or rolled back."
    Assert-StartFixture ($failureTranscript -notmatch "(?i)self-hosted services are healthy") "The '$phase' failure incorrectly claimed the deployment is healthy."
    Assert-StartFixture ($failureTranscript.Contains("later startup steps were not run")) "The '$phase' failure did not state that later startup stages were skipped."
    Assert-PartialStartupFailure $failedResult "'$phase' failure"
    Write-Host "PASS '$phase' failure stops later startup phases"
  }

  $verifyFailure = Invoke-StartFixture -VerifyExit 17
  Assert-StartFixture ($null -ne $verifyFailure.Failure) "The wrapper accepted failed deployment validation."
  Assert-StartFixture (@($verifyFailure.Calls | Where-Object kind -CEQ "verify").Count -eq 1) "The validation failure did not come from the verifier."
  Assert-StartFixture (@($verifyFailure.Calls | Where-Object kind -CEQ "docker").Count -eq 0) "The wrapper started Docker services after config validation failed."
  Write-Host "PASS config validation failure prevents all Compose startup calls"

  foreach ($case in @(
    @{ Name = "missing roles"; Output = "remoteassist_roles_missing"; Exit = 0; ExpectedClass = "upgrade" },
    @{ Name = "query failure"; Output = "remoteassist_roles_ready"; Exit = 17; ExpectedClass = "unavailable" },
    @{ Name = "unexpected output"; Output = "multiple_lines"; Exit = 0; ExpectedClass = "unavailable" },
    @{ Name = "blank extra line"; Output = "blank_line"; Exit = 0; ExpectedClass = "unavailable" },
    @{ Name = "empty output"; Output = ""; Exit = 0; ExpectedClass = "unavailable" },
    @{ Name = "unexpected secret output"; Output = $syntheticSecret; Exit = 0; ExpectedClass = "unavailable" }
  )) {
    $preflightResult = Invoke-StartFixture -PreflightOutput $case.Output -PreflightExit $case.Exit
    Assert-StartFixture ($null -ne $preflightResult.Failure) "The wrapper accepted the '$($case.Name)' role preflight result."
    $preflightDocker = @($preflightResult.Calls | Where-Object kind -CEQ "docker")
    $preflightPhases = @($preflightDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    Assert-StartFixture (($preflightPhases -join ",") -ceq "engine,signaling-status,postgres,preflight") "The '$($case.Name)' result reached build, migration, or service startup."
    $preflightCommand = @($preflightDocker | Where-Object { (Get-StartFixturePhase @($_.arguments)) -ceq "preflight" })
    Assert-StartFixture ($preflightCommand.Count -eq 1) "The '$($case.Name)' scenario did not run exactly one read-only preflight."
    $preflightTranscript = [string]::Join("`n", [string[]]$preflightResult.Output) + [string]$preflightResult.Failure.Exception.Message
    Assert-PartialStartupFailure $preflightResult "'$($case.Name)' preflight failure"
    Assert-StartFixture (!$preflightTranscript.Contains($syntheticSecret)) "The '$($case.Name)' preflight failure exposed a synthetic deployment secret."
    if ($case.ExpectedClass -ceq "upgrade") {
      Assert-StartFixture ($preflightTranscript -match "upgrade-postgres-roles\.ps1" -and $preflightTranscript -match "public-server-deployment\.md") "Missing roles were not classified with the existing-volume upgrade instructions. Output: $preflightTranscript"
      Assert-StartFixture ($preflightTranscript -notmatch "preflight could not complete|health check failed|query failed") "Missing roles were misclassified as a failed inspection."
    } else {
      Assert-StartFixture ($preflightTranscript -match "preflight|role.*check|inspection") "The '$($case.Name)' result lacked a clear inspection failure message."
      Assert-StartFixture ($preflightTranscript -notmatch "upgrade-postgres-roles\.ps1|public-server-deployment\.md") "The '$($case.Name)' result was incorrectly reported as a confirmed old volume."
    }
    $fixtureLogText = [System.IO.File]::ReadAllText($logPath)
    Assert-StartFixture (!$fixtureLogText.Contains($syntheticSecret)) "The '$($case.Name)' fixture log exposed a synthetic deployment secret."
    Write-Host "PASS '$($case.Name)' preflight fails closed before later startup phases"
  }

  $multipleLinesAccepted = Invoke-StartFixture -PreflightOutput "remoteassist_roles_ready`nremoteassist_roles_missing"
  Assert-StartFixture ($null -ne $multipleLinesAccepted.Failure) "The role preflight accepted multiple status lines."
  Assert-PartialStartupFailure $multipleLinesAccepted "Multiple preflight status lines"
  Assert-StartFixture (@($multipleLinesAccepted.Calls | Where-Object kind -CEQ "docker" | Where-Object { (Get-StartFixturePhase @($_.arguments)) -in @("build", "migrate", "services") }).Count -eq 0) "Multiple preflight status lines allowed a later startup phase."
  Write-Host "PASS multiple preflight status lines are rejected"

  foreach ($case in @(
    @{ Name = "invalid migration credentials"; Output = "remoteassist_migration_credentials_invalid"; ExpectedClass = "migration" },
    @{ Name = "invalid runtime credentials"; Output = "remoteassist_runtime_credentials_invalid"; ExpectedClass = "runtime" },
    @{ Name = "credential probe unavailable"; Output = "remoteassist_preflight_unavailable"; ExpectedClass = "unavailable" }
  )) {
    $credentialResult = Invoke-StartFixture -PreflightOutput $case.Output
    Assert-StartFixture ($null -ne $credentialResult.Failure) "The wrapper accepted the '$($case.Name)' preflight result."
    $credentialDocker = @($credentialResult.Calls | Where-Object kind -CEQ "docker")
    $credentialPhases = @($credentialDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    Assert-StartFixture (($credentialPhases -join ",") -ceq "engine,signaling-status,postgres,preflight") "The '$($case.Name)' result reached build, migration, or service startup."
    $credentialTranscript = [string]::Join("`n", [string[]]$credentialResult.Output) + [string]$credentialResult.Failure.Exception.Message
    Assert-PartialStartupFailure $credentialResult "'$($case.Name)' preflight failure"
    Assert-StartFixture (!$credentialTranscript.Contains($syntheticSecret)) "The '$($case.Name)' preflight output exposed a database credential."
    $credentialDockerLog = [System.IO.File]::ReadAllText($logPath)
    Assert-StartFixture (!$credentialDockerLog.Contains($syntheticSecret)) "The '$($case.Name)' Docker argument log exposed a database credential."
    if ($case.ExpectedClass -ceq "migration") {
      Assert-StartFixture ($credentialTranscript -match "migration database role could not connect" -and $credentialTranscript -match "MIGRATION_DB_USER") "Migration connection failure was not classified accurately."
    } elseif ($case.ExpectedClass -ceq "runtime") {
      Assert-StartFixture ($credentialTranscript -match "runtime database role could not connect" -and $credentialTranscript -match "SIGNALING_DB_USER") "Runtime connection failure was not classified accurately."
    } else {
      Assert-StartFixture ($credentialTranscript -match "preflight could not complete") "Bootstrap/credential probe failure was not classified as unavailable."
      Assert-StartFixture ($credentialTranscript -notmatch "upgrade-postgres-roles\.ps1|role could not authenticate") "An unavailable database probe was misclassified."
    }
    Write-Host "PASS '$($case.Name)' fails closed with a redacted diagnostic"
  }
} finally {
  foreach ($name in $environmentNames) {
    if ($null -eq $previousEnvironment[$name]) {
      Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    } else {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
  }
  $global:LASTEXITCODE = $previousLastExitCode
  if ($oldDockerFunction) {
    Set-Item -LiteralPath Function:\docker -Value $oldDockerFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\docker -ErrorAction SilentlyContinue
  }
  if ($oldHealthWorkerFunction) {
    Set-Item -LiteralPath Function:\Get-HealthEndpointWorkerPath -Value $oldHealthWorkerFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\Get-HealthEndpointWorkerPath -ErrorAction SilentlyContinue
  }
  if ($oldTcpConnectionFunction) {
    Set-Item -LiteralPath Function:\Get-NetTCPConnection -Value $oldTcpConnectionFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\Get-NetTCPConnection -ErrorAction SilentlyContinue
  }
  if ($oldUdpEndpointFunction) {
    Set-Item -LiteralPath Function:\Get-NetUDPEndpoint -Value $oldUdpEndpointFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\Get-NetUDPEndpoint -ErrorAction SilentlyContinue
  }
  $temporaryRoot = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -and $resolvedFixtureRoot.Contains("remoteassist-start-self-hosted-test-")) {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
