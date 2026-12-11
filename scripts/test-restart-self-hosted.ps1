[CmdletBinding()]
param([switch]$TimeoutOnly, [switch]$DockerTimeoutOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "restart-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The self-hosted restart entry point is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-restart-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "restart-self-hosted.ps1"
$mockDockerPath = Join-Path $fixtureScripts "docker.exe"
$healthHelperSource = Join-Path $PSScriptRoot "self-hosted-health.ps1"
$healthHelperFixture = Join-Path $fixtureScripts "self-hosted-health.ps1"
$healthEndpointHelperSource = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
$healthEndpointWorkerFixture = Join-Path $fixtureScripts "self-hosted-health-endpoint-worker.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "docker-calls.jsonl"
$environmentNames = @(
  "REMOTEASSIST_RESTART_SELF_HOSTED_LOG",
  "REMOTEASSIST_RESTART_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_INFO_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_RESTART_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_HANG_PHASE",
  "REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_JSON",
  "REMOTEASSIST_RESTART_SELF_HOSTED_INFO_THROW",
  "REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_LOG",
  "REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_EXIT"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$previousPath = $env:PATH

function Assert-RestartFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-RestartFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    if ($_ -like "health:*") {
      ConvertFrom-Json -InputObject $_.Substring("health:".Length) -ErrorAction Stop
    } else {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    }
  })
}

function Invoke-RestartFixture([int]$VerifyExit = 0, [int]$InfoExit = 0, [int]$RestartExit = 0, [int]$StatusExit = 0, [string]$StatusJson = '[{"Service":"postgres","State":"running","Health":"healthy"},{"Service":"signaling","State":"running","Health":"healthy"},{"Service":"coturn","State":"running","Health":"healthy"},{"Service":"caddy","State":"running","Health":"healthy"}]', [switch]$InfoThrows, [string]$HangPhase = "", [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_INFO_EXIT = [string]$InfoExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_RESTART_EXIT = [string]$RestartExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_EXIT = [string]$StatusExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_JSON = $StatusJson
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_INFO_THROW = if ($InfoThrows) { "1" } else { "0" }
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_HANG_PHASE = $HangPhase
  $failure = $null
  $output = @()
  $dockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
  $priorPath = $env:PATH
  if ($HangPhase) {
    Remove-Item Function:\docker -ErrorAction SilentlyContinue
    $env:PATH = $fixtureScripts + [System.IO.Path]::PathSeparator + $priorPath
  }
  try {
    $output = @(& $fixtureScript @Parameters *>&1)
  } catch {
    $failure = $_
  } finally {
    if ($HangPhase) {
      $env:PATH = $priorPath
      if ($dockerFunction) { Set-Item Function:\docker -Value $dockerFunction.ScriptBlock }
    }
  }
  return @{ Failure = $failure; Output = $output; Calls = @(Read-RestartFixtureCalls $logPath) }
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_RESTART_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    if ($env:REMOTEASSIST_RESTART_SELF_HOSTED_INFO_THROW -ceq "1") { throw "SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_91ac" }
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_RESTART_SELF_HOSTED_INFO_EXIT
    if ($global:LASTEXITCODE -ne 0) { Write-Output "SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_91ac" }
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose") {
    if ($arguments -contains "ps") {
      $global:LASTEXITCODE = [int]$env:REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_EXIT
      if ($global:LASTEXITCODE -eq 0) { Write-Output $env:REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_JSON }
      else { Write-Output "SYNTHETIC_DOCKER_STATUS_RAW_DIAGNOSTIC_91ac" }
      return
    }
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_RESTART_SELF_HOSTED_RESTART_EXIT
    if ($global:LASTEXITCODE -ne 0) { Write-Output "SYNTHETIC_DOCKER_RESTART_RAW_DIAGNOSTIC_91ac" }
    return
  }
  throw "Unexpected Docker mock command: $($arguments -join ' ')"
}

function Assert-EngineInfoCall([object[]]$Arguments, [string]$CaseName) {
  Assert-RestartFixture (($Arguments.Count -eq 1) -and ($Arguments[0] -ceq "info")) "$CaseName did not run exactly the read-only Docker Engine info check."
}

function Assert-RestartCommand([object[]]$Arguments, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string[]]$ExpectedServices, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  $expected = @(
    "compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy)
  )
  if ($null -ne $ExpectedProjectName) { $expected += @("--project-name", $ExpectedProjectName) }
  $expected += @("--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "restart")
  $expected += @($ExpectedServices)
  Assert-RestartFixture (($Arguments.Count -eq $expected.Count) -and [string]::Join("`n", $Arguments) -ceq [string]::Join("`n", $expected)) "$CaseName issued an unexpected Docker command. Expected: $($expected -join ' | '); received: $($Arguments -join ' | ')."
  Assert-RestartFixture ($Arguments -contains "restart") "$CaseName did not use Compose restart."
  foreach ($forbidden in @("build", "up", "run", "down", "stop", "rm", "volume")) {
    Assert-RestartFixture ($Arguments -notcontains $forbidden) "$CaseName attempted the unrelated or destructive '$forbidden' operation."
  }
}

function Assert-PreflightThenRestart([object[]]$Calls, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string[]]$ExpectedServices, [string]$CaseName, [object]$ExpectedProjectName = $null, [string]$ExpectedHealthUrl = "") {
  $hasExpectedHealthUrl = ![string]::IsNullOrWhiteSpace($ExpectedHealthUrl)
  if ($hasExpectedHealthUrl) {
    Assert-RestartFixture ($Calls.Count -eq 4) "$CaseName must issue exactly one info check, restart, status query, and HTTPS endpoint check."
  } else {
    Assert-RestartFixture ($Calls.Count -ge 3) "$CaseName must issue an info check, restart, and at least one status query."
    Assert-RestartFixture (@($Calls | Where-Object kind -CEQ "health").Count -eq 0) "$CaseName unexpectedly performed an HTTPS endpoint check."
  }
  Assert-EngineInfoCall @($Calls[0].arguments) $CaseName
  Assert-RestartCommand @($Calls[1].arguments) $ExpectedEnvFile $ExpectedComposeFile $ExpectedServices $CaseName $ExpectedProjectName
  $expectedStatus = @("compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy))
  if ($null -ne $ExpectedProjectName) { $expectedStatus += @("--project-name", $ExpectedProjectName) }
  $expectedStatus += @("--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "ps", "--all", "--format", "json")
  $statusEnd = if ($hasExpectedHealthUrl) { 3 } else { $Calls.Count }
  for ($index = 2; $index -lt $statusEnd; $index++) {
    $statusCall = $Calls[$index]
    Assert-RestartFixture ((@($statusCall.arguments).Count -eq $expectedStatus.Count) -and [string]::Join("`n", @($statusCall.arguments)) -ceq [string]::Join("`n", $expectedStatus)) "$CaseName queried health with paths or project different from the restart."
  }
  if ($hasExpectedHealthUrl) {
    Assert-RestartFixture ($Calls[3].kind -ceq "health" -and $Calls[3].url -ceq $ExpectedHealthUrl) "$CaseName did not perform its optional endpoint check after Compose health completed."
  }
}

function Assert-EngineFailure($Result, [string]$CaseName) {
  Assert-RestartFixture ($null -ne $Result.Failure) "$CaseName accepted an unavailable Docker Engine."
  Assert-RestartFixture ($Result.Calls.Count -eq 1) "$CaseName continued to Compose after Docker Engine preflight failed."
  Assert-EngineInfoCall @($Result.Calls[0].arguments) $CaseName
  $diagnostic = $Result.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$Result.Output)
  Assert-RestartFixture ($diagnostic -match '(?i)Docker Desktop' -and $diagnostic -match '(?i)context') "$CaseName omitted the Docker Desktop/context recovery hint."
  Assert-RestartFixture (!$diagnostic.Contains("SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_91ac")) "$CaseName exposed the raw Docker Engine diagnostic."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  if (!(Test-Path -LiteralPath $healthHelperSource -PathType Leaf)) { throw "The shared self-hosted health helper is missing." }
  Copy-Item -LiteralPath $healthHelperSource -Destination $healthHelperFixture
  if (!(Test-Path -LiteralPath $healthEndpointHelperSource -PathType Leaf)) { throw "The shared HTTPS endpoint helper is missing." }
  $endpointHelperFixture = Join-Path $fixtureScripts "self-hosted-health-endpoint.ps1"
  $endpointHelperText = [System.IO.File]::ReadAllText($healthEndpointHelperSource)
  $fixtureWorkerLiteral = "'" + $healthEndpointWorkerFixture.Replace("'", "''") + "'"
  $healthProbeAnchor = "function Test-HealthEndpoint([Uri]`$Uri) {"
  if (!$endpointHelperText.Contains($healthProbeAnchor)) { throw "The HTTPS endpoint helper no longer exposes its health probe for fixture isolation." }
  $fixtureWorkerResolver = "function Get-HealthEndpointWorkerPath { return $fixtureWorkerLiteral }`r`n`r`n"
  $endpointHelperText = $endpointHelperText.Replace($healthProbeAnchor, $fixtureWorkerResolver + $healthProbeAnchor)
  [System.IO.File]::WriteAllText($endpointHelperFixture, $endpointHelperText, [System.Text.UTF8Encoding]::new($false))
  $statusDockerSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class RemoteAssistRestartStatusDockerFixture
{
    private static string Quote(string value)
    {
        return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";
    }

    public static int Main(string[] args)
    {
        var arguments = new StringBuilder();
        for (var index = 0; index < args.Length; index++)
        {
            if (index > 0) arguments.Append(',');
            arguments.Append(Quote(args[index]));
        }
        var record = "{\"kind\":\"docker\",\"pid\":" + Process.GetCurrentProcess().Id + ",\"arguments\":[" + arguments + "]}" + Environment.NewLine;
        File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_RESTART_SELF_HOSTED_LOG"), record, new UTF8Encoding(false));
        var hangPhase = Environment.GetEnvironmentVariable("REMOTEASSIST_RESTART_SELF_HOSTED_HANG_PHASE");
        var isInfo = args.Length == 1 && args[0] == "info";
        var isRestart = Array.IndexOf(args, "restart") >= 0;
        if ((hangPhase == "info" && isInfo) || (hangPhase == "restart" && isRestart))
        {
            Console.WriteLine("SYNTHETIC_RESTART_TIMEOUT_STDOUT_SECRET_6bd2");
            Console.Error.WriteLine("SYNTHETIC_RESTART_TIMEOUT_STDERR_SECRET_1f8a");
            Thread.Sleep(60000);
            return 0;
        }
        if (isInfo) return 0;
        if (Array.IndexOf(args, "ps") < 0) return 90;
        var output = Environment.GetEnvironmentVariable("REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_JSON");
        if (!String.IsNullOrEmpty(output)) Console.WriteLine(output);
        return Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_RESTART_SELF_HOSTED_STATUS_EXIT"));
    }
}
'@
  $statusDockerSourcePath = Join-Path $fixtureScripts "docker-status-fixture.cs"
  [System.IO.File]::WriteAllText($statusDockerSourcePath, $statusDockerSource, [System.Text.UTF8Encoding]::new($false))
  $statusDockerCompiler = Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  if (!(Test-Path -LiteralPath $statusDockerCompiler -PathType Leaf)) {
    $statusDockerCompiler = Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe"
  }
  Assert-RestartFixture (Test-Path -LiteralPath $statusDockerCompiler -PathType Leaf) "A Windows C# compiler was not available for the bounded status-query fixture."
  $statusCompileOutput = @(& $statusDockerCompiler /nologo /target:exe ("/out:" + $mockDockerPath) $statusDockerSourcePath 2>&1)
  if ($LASTEXITCODE -ne 0) { throw ("The bounded status-query Docker fixture could not be compiled: " + [string]::Join("`n", [string[]]$statusCompileOutput)) }
  $env:PATH = $fixtureScripts + [System.IO.Path]::PathSeparator + $previousPath
  $statusDockerApplication = Get-Command docker -CommandType Application -ErrorAction Stop | Select-Object -First 1
  Assert-RestartFixture ([System.IO.Path]::GetFullPath($statusDockerApplication.Source) -ceq [System.IO.Path]::GetFullPath($mockDockerPath)) "The bounded status-query Docker fixture was not first on PATH."
  $healthWorkerSource = @'
$ErrorActionPreference = "Stop"
$url = [Console]::In.ReadLine()
$record = ConvertTo-Json -InputObject ([ordered]@{ kind = "health"; url = $url }) -Compress
[System.IO.File]::AppendAllText($env:REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_LOG, "health:" + $record + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
$exitCode = [int]$env:REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_EXIT
if ($exitCode -eq 0) { [Console]::Out.WriteLine("healthy") }
exit $exitCode
'@
  [System.IO.File]::WriteAllText($healthEndpointWorkerFixture, $healthWorkerSource, [System.Text.UTF8Encoding]::new($false))
  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_RESTART_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_LOG = $logPath
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_LOG = $logPath
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_EXIT = "0"

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  $customEnvPath = [System.IO.Path]::GetFullPath($customEnv)
  $customComposePath = [System.IO.Path]::GetFullPath($customCompose)

  if ($DockerTimeoutOnly) {
    foreach ($case in @(
      @{ Name = "Docker Engine timeout"; HangPhase = "info"; ExpectedCode = "docker_engine_query_timeout"; ExpectedCalls = 1 },
      @{ Name = "Compose restart timeout"; HangPhase = "restart"; ExpectedCode = "compose_restart_timeout"; ExpectedCalls = 2 }
    )) {
      $timeoutParameters = @{ Service = @("caddy"); DockerTimeoutSeconds = 1 }
      if ($case.HangPhase -eq "restart") {
        $timeoutParameters.EnvFile = "deploy\operator deployment\custom.env"
        $timeoutParameters.ComposeFile = "deploy\operator deployment\compose override.yml"
        $timeoutParameters.ProjectName = "tenant_timeout"
      }
      $timeoutClock = [System.Diagnostics.Stopwatch]::StartNew()
      $timeoutResult = Invoke-RestartFixture -HangPhase $case.HangPhase -Parameters $timeoutParameters
      $timeoutClock.Stop()
      Assert-RestartFixture ($null -ne $timeoutResult.Failure) "$($case.Name) was accepted."
      $timeoutDiagnostic = $timeoutResult.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$timeoutResult.Output)
      Assert-RestartFixture ($timeoutDiagnostic.Contains($case.ExpectedCode)) "$($case.Name) omitted fixed error code $($case.ExpectedCode): $timeoutDiagnostic"
      Assert-RestartFixture (!$timeoutDiagnostic.Contains("SYNTHETIC_RESTART_TIMEOUT_STDOUT_SECRET_6bd2") -and !$timeoutDiagnostic.Contains("SYNTHETIC_RESTART_TIMEOUT_STDERR_SECRET_1f8a")) "$($case.Name) exposed Docker stdout/stderr."
      Assert-RestartFixture ($timeoutClock.Elapsed.TotalSeconds -lt 8) "$($case.Name) exceeded its bounded process window ($($timeoutClock.Elapsed.TotalSeconds)s)."
      $events = @(Read-RestartFixtureCalls $logPath | Where-Object kind -CEQ "docker")
      Assert-RestartFixture ($events.Count -eq $case.ExpectedCalls) "$($case.Name) launched unexpected Docker follow-up commands: $($events.Count)."
      Assert-EngineInfoCall @($events[0].arguments) $case.Name
      if ($case.HangPhase -eq "restart") {
        Assert-RestartCommand @($events[1].arguments) $customEnvPath $customComposePath @("caddy") $case.Name "tenant_timeout"
      }
      foreach ($event in $events) {
        Assert-RestartFixture ($null -eq (Get-Process -Id ([int]$event.pid) -ErrorAction SilentlyContinue)) "$($case.Name) left Docker child process $($event.pid) alive."
      }
      Write-Host "PASS $($case.Name): bounded, redacted, and stopped before follow-up queries"
    }
    Write-Host "PASS 2 restart Docker timeout cases"
    return
  }

  if ($TimeoutOnly) {
    $mockDockerPath = Join-Path $fixtureScripts "docker.exe"
    $mockDockerSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class RemoteAssistHangingDockerFixture
{
    private static string Quote(string value)
    {
        return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";
    }

    public static int Main(string[] args)
    {
        var arguments = new StringBuilder();
        for (var index = 0; index < args.Length; index++)
        {
            if (index > 0) arguments.Append(',');
            arguments.Append(Quote(args[index]));
        }
        var record = "{\"kind\":\"process\",\"pid\":" + Process.GetCurrentProcess().Id + ",\"arguments\":[" + arguments + "]}" + Environment.NewLine;
        File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_RESTART_SELF_HOSTED_LOG"), record, new UTF8Encoding(false));
        if (Array.IndexOf(args, "ps") >= 0)
        {
            Console.WriteLine("SYNTHETIC_TIMEOUT_STDOUT_SECRET_3c81");
            Console.Error.WriteLine("SYNTHETIC_TIMEOUT_STDERR_SECRET_68a2");
            Thread.Sleep(60000);
        }
        return 0;
    }
}
'@
    $mockDockerSourcePath = Join-Path $fixtureScripts "docker-fixture.cs"
    [System.IO.File]::WriteAllText($mockDockerSourcePath, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))
    $csharpCompiler = Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    if (!(Test-Path -LiteralPath $csharpCompiler -PathType Leaf)) {
      $csharpCompiler = Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe"
    }
    Assert-RestartFixture (Test-Path -LiteralPath $csharpCompiler -PathType Leaf) "A Windows C# compiler was not available for the hanging-process fixture."
    $compileOutput = @(& $csharpCompiler /nologo /target:exe ("/out:" + $mockDockerPath) $mockDockerSourcePath 2>&1)
    if ($LASTEXITCODE -ne 0) { throw ("The hanging Docker fixture could not be compiled: " + [string]::Join("`n", [string[]]$compileOutput)) }

    $timeoutPreviousPath = $env:PATH
    try {
      $env:PATH = $fixtureScripts + [System.IO.Path]::PathSeparator + $timeoutPreviousPath
      $application = Get-Command docker -CommandType Application -ErrorAction Stop | Select-Object -First 1
      Assert-RestartFixture ([System.IO.Path]::GetFullPath($application.Source) -ceq [System.IO.Path]::GetFullPath($mockDockerPath)) "The hanging Docker executable was not first on PATH."
      $timeoutClock = [System.Diagnostics.Stopwatch]::StartNew()
      $timeoutResult = Invoke-RestartFixture -Parameters @{ Service = @("postgres"); HealthTimeoutSeconds = 1 }
      $timeoutClock.Stop()
      Assert-RestartFixture ($null -ne $timeoutResult.Failure) "A hanging Compose status process was accepted as ready."
      Assert-RestartFixture ($timeoutResult.Failure.Exception.Message -match '(?i)exceeded.*deadline') "A hanging status process did not report a bounded readiness timeout."
      $timeoutDiagnostic = $timeoutResult.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$timeoutResult.Output)
      Assert-RestartFixture (!$timeoutDiagnostic.Contains("SYNTHETIC_TIMEOUT_STDOUT_SECRET_3c81") -and !$timeoutDiagnostic.Contains("SYNTHETIC_TIMEOUT_STDERR_SECRET_68a2")) "A hanging Docker process leaked captured stdout or stderr."
      Assert-RestartFixture ($timeoutClock.Elapsed.TotalSeconds -lt 10) "The status query did not return within its bounded deadline (elapsed $($timeoutClock.Elapsed.TotalSeconds)s)."
      Assert-PreflightThenRestart $timeoutResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("postgres") "Hanging status process"
      $runnerCalls = @($timeoutResult.Calls | Where-Object { $_.kind -ceq "process" })
      Assert-RestartFixture ($runnerCalls.Count -eq 1 -and $runnerCalls[0].arguments -contains "ps") "The hanging status process was not launched exactly once."
      $survivingProcess = Get-Process -Id ([int]$runnerCalls[0].pid) -ErrorAction SilentlyContinue
      Assert-RestartFixture ($null -eq $survivingProcess) "The timed-out Docker process was left running."
      Write-Host "PASS hanging Compose status process is killed within the deadline and its output remains redacted"
    } finally {
      $env:PATH = $timeoutPreviousPath
    }
    return
  }

  $selectedServices = @("signaling", "coturn")
  $selectedResult = Invoke-RestartFixture -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
    Service = $selectedServices
  }
  Assert-RestartFixture ($null -eq $selectedResult.Failure) "Restarting selected services failed unexpectedly: $($selectedResult.Failure.Exception.Message)"
  Assert-RestartFixture (!$selectedResult.Output.Contains("SYNTHETIC_DOCKER_RESTART_RAW_DIAGNOSTIC_91ac")) "Successful restart exposed raw Docker output."
  Assert-PreflightThenRestart $selectedResult.Calls $customEnvPath $customComposePath $selectedServices "Selected services with custom paths" "tenant_one"
  Assert-RestartFixture (([string]::Join("`n", [string[]]$selectedResult.Output) -match "signaling=running/healthy") -and ([string]::Join("`n", [string[]]$selectedResult.Output) -match "coturn=running/healthy")) "Successful restart omitted the selected services' health summary."
  Write-Host "PASS selected services restart and report healthy status using matching deployment paths"

  $healthUrl = "https://restart-health.invalid/healthz"
  $healthSuccess = Invoke-RestartFixture -Parameters @{ Service = @("signaling"); HealthCheckUrl = $healthUrl }
  Assert-RestartFixture ($null -eq $healthSuccess.Failure) "Restart with a successful external endpoint check failed: $($healthSuccess.Failure.Exception.Message); calls=$(@($healthSuccess.Calls | ConvertTo-Json -Compress -Depth 5))"
  Assert-PreflightThenRestart $healthSuccess.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("signaling") "External health success" $null $healthUrl
  $healthSuccessText = [string]::Join("`n", [string[]]$healthSuccess.Output)
  Assert-RestartFixture ($healthSuccessText -match "External HTTPS /healthz verification passed" -and !$healthSuccessText.Contains($healthUrl)) "Successful endpoint check omitted confirmation or exposed the URL."
  Write-Host "PASS optional HTTPS endpoint is checked after restart health and remains redacted"

  $env:REMOTEASSIST_RESTART_SELF_HOSTED_HEALTH_EXIT = "1"
  $healthFailure = Invoke-RestartFixture -Parameters @{ Service = @("signaling"); HealthCheckUrl = $healthUrl }
  Assert-RestartFixture ($null -ne $healthFailure.Failure) "Restart accepted a failed external HTTPS endpoint check."
  Assert-PreflightThenRestart $healthFailure.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("signaling") "External health failure" $null $healthUrl
  $healthFailureText = $healthFailure.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$healthFailure.Output)
  Assert-RestartFixture ($healthFailureText -match "not stopped or rolled back" -and !$healthFailureText.Contains($healthUrl)) "Endpoint failure did not report the non-rollback state safely."
  Assert-RestartFixture (@($healthFailure.Calls | Where-Object { $_.kind -ceq "health" }).Count -eq 1) "Endpoint failure triggered an unexpected follow-up operation."
  Write-Host "PASS endpoint failure is reported after restart without stopping or rolling back services"

  foreach ($invalidHealthUrl in @("http://restart-health.invalid/healthz", "https://restart-health.invalid/healthz?token=synthetic")) {
    $invalidHealth = Invoke-RestartFixture -Parameters @{ Service = @("signaling"); HealthCheckUrl = $invalidHealthUrl }
    Assert-RestartFixture ($null -ne $invalidHealth.Failure) "Invalid HTTPS endpoint '$invalidHealthUrl' was accepted."
    Assert-RestartFixture ($invalidHealth.Calls.Count -eq 0) "Docker ran before rejecting an invalid HTTPS endpoint."
  }
  Write-Host "PASS invalid HTTPS endpoint URLs fail before Docker preflight or restart"

  $unhealthyJson = '[{"Service":"caddy","State":"running","Health":"unhealthy"}]'
  $unhealthyResult = Invoke-RestartFixture -StatusJson $unhealthyJson -Parameters @{ Service = @("caddy"); HealthTimeoutSeconds = 4 }
  Assert-RestartFixture ($null -ne $unhealthyResult.Failure) "An unhealthy service passed the bounded post-restart health check."
  Assert-PreflightThenRestart $unhealthyResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Unhealthy service timeout" $null ""
  Assert-RestartFixture ($unhealthyResult.Failure.Exception.Message -match "did not become healthy" -and $unhealthyResult.Failure.Exception.Message -match "caddy=running/unhealthy") "The unhealthy timeout omitted its safe final health summary: $($unhealthyResult.Failure.Exception.Message)"
  Write-Host "PASS unhealthy services fail at the configured health deadline with a fixed summary"

  $untrustedStatus = '[{"Service":"caddy","State":"running SYNTHETIC_STATE_LEAK_91ac","Health":"SYNTHETIC_HEALTH_LEAK_91ac"}]'
  $untrustedResult = Invoke-RestartFixture -StatusJson $untrustedStatus -Parameters @{ Service = @("caddy"); HealthTimeoutSeconds = 4 }
  Assert-RestartFixture ($null -ne $untrustedResult.Failure) "Unrecognized Docker status values passed as healthy."
  $untrustedDiagnostic = $untrustedResult.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$untrustedResult.Output)
  Assert-RestartFixture ($untrustedDiagnostic.Contains("caddy=unknown/unknown")) "Unrecognized state values were not mapped to fixed unknown enums."
  Assert-RestartFixture (!$untrustedDiagnostic.Contains("SYNTHETIC_STATE_LEAK_91ac") -and !$untrustedDiagnostic.Contains("SYNTHETIC_HEALTH_LEAK_91ac")) "Unrecognized Docker status values were exposed in the health summary."
  Write-Host "PASS unexpected state and health strings map to fixed safe enums"

  $statusFailure = Invoke-RestartFixture -StatusExit 23 -Parameters @{ Service = @("caddy") }
  Assert-RestartFixture ($null -ne $statusFailure.Failure) "A failed service health query was accepted."
  Assert-RestartFixture (!$statusFailure.Output.Contains("SYNTHETIC_DOCKER_STATUS_RAW_DIAGNOSTIC_91ac")) "A failed health query exposed raw Docker output."
  Assert-PreflightThenRestart $statusFailure.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Failed health query"
  $statusFailureDiagnostic = $statusFailure.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$statusFailure.Output)
  Assert-RestartFixture ($statusFailureDiagnostic -match "health query failed" -and !$statusFailureDiagnostic.Contains("SYNTHETIC_DOCKER_STATUS_RAW_DIAGNOSTIC_91ac")) "The health query failure was not reported without raw Docker output."
  Write-Host "PASS health-query failures are sanitized and stop readiness reporting"

  foreach ($invalidCase in @(
    @{ Name = "empty list"; Parameters = @{ Service = @() } },
    @{ Name = "blank service"; Parameters = @{ Service = " " } },
    @{ Name = "duplicate service (case-insensitive)"; Parameters = @{ Service = @("signaling", "SIGNALING") } },
    @{ Name = "unsupported service"; Parameters = @{ Service = "not-a-compose-service" } },
    @{ Name = "one-shot migration service"; Parameters = @{ Service = "signaling-migrate" } }
  )) {
    $invalidResult = Invoke-RestartFixture -Parameters $invalidCase.Parameters
    Assert-RestartFixture ($null -ne $invalidResult.Failure) "Invalid $($invalidCase.Name) was accepted."
    Assert-RestartFixture ($invalidResult.Calls.Count -eq 0) "Docker was invoked before rejecting $($invalidCase.Name)."
  }
  Write-Host "PASS empty, blank, duplicate, unsupported, and migration services fail before Docker"

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidProjectResult = Invoke-RestartFixture -Parameters @{ Service = @("postgres"); ProjectName = $invalidProjectName }
    Assert-RestartFixture ($null -ne $invalidProjectResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-RestartFixture ($invalidProjectResult.Calls.Count -eq 0) "Docker was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before Docker"

  $secondProjectResult = Invoke-RestartFixture -Parameters @{ Service = @("caddy"); ProjectName = "tenant_two" }
  Assert-RestartFixture ($null -eq $secondProjectResult.Failure) "A second explicit project name failed unexpectedly."
  Assert-PreflightThenRestart $secondProjectResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Second Compose project" "tenant_two"
  Write-Host "PASS a second project name targets a separate Compose project"

  foreach ($missingCase in @(
    @{ Name = "env file"; Parameter = "EnvFile"; Path = (Join-Path $fixtureDeploy "missing.env") },
    @{ Name = "Compose file"; Parameter = "ComposeFile"; Path = (Join-Path $fixtureDeploy "missing-compose.yml") }
  )) {
    $parameters = @{ Service = @("postgres") }
    $parameters[$missingCase.Parameter] = $missingCase.Path
    $missingResult = Invoke-RestartFixture -Parameters $parameters
    Assert-RestartFixture ($null -ne $missingResult.Failure) "A missing $($missingCase.Name) was accepted."
    Assert-RestartFixture ($missingResult.Failure.Exception.Message.Contains($missingCase.Path)) "The missing $($missingCase.Name) diagnostic omitted its path."
    Assert-RestartFixture ($missingResult.Calls.Count -eq 0) "Docker was invoked before rejecting a missing $($missingCase.Name)."
  }
  Write-Host "PASS missing env and Compose files fail before Docker"

  $invalidConfigResult = Invoke-RestartFixture -VerifyExit 23 -Parameters @{ Service = @("postgres") }
  Assert-RestartFixture ($null -ne $invalidConfigResult.Failure) "A failed deployment configuration validation was accepted."
  Assert-RestartFixture ($invalidConfigResult.Calls.Count -eq 0) "Docker was invoked after deployment configuration validation failed."
  Write-Host "PASS failed deployment configuration validation stops before Docker"

  $unavailableEngineResult = Invoke-RestartFixture -InfoExit 19 -Parameters @{ Service = @("postgres") }
  Assert-EngineFailure $unavailableEngineResult "Nonzero Docker Engine preflight"
  Write-Host "PASS unavailable Docker Engine stops before Compose restart"

  $throwingEngineResult = Invoke-RestartFixture -InfoThrows -Parameters @{ Service = @("postgres") }
  Assert-EngineFailure $throwingEngineResult "Throwing Docker Engine preflight"
  Write-Host "PASS thrown Docker Engine preflight stops before Compose restart"

  $restartFailure = Invoke-RestartFixture -RestartExit 37 -Parameters @{ Service = @("caddy") }
  Assert-RestartFixture ($null -ne $restartFailure.Failure) "A failing Compose restart was accepted."
  Assert-RestartFixture (!$restartFailure.Output.Contains("SYNTHETIC_DOCKER_RESTART_RAW_DIAGNOSTIC_91ac")) "A failed restart exposed raw Docker output."
  Assert-RestartFixture ($restartFailure.Calls.Count -eq 2) "A failed Compose restart must not query service health."
  Assert-EngineInfoCall @($restartFailure.Calls[0].arguments) "Failed Compose restart"
  Assert-RestartCommand @($restartFailure.Calls[1].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Failed Compose restart"
  Assert-RestartFixture ($restartFailure.Failure.Exception.Message -match "37") "The restart failure diagnostic did not preserve Docker's exit code."
  Write-Host "PASS Compose restart failure is reported with its exit code"
} finally {
  $env:PATH = $previousPath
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
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-restart-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
