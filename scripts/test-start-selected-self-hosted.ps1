$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "start-selected-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The selected-service start entry point is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-start-selected-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "start-selected-self-hosted.ps1"
$healthHelperSource = Join-Path $PSScriptRoot "self-hosted-health.ps1"
$healthHelperFixture = Join-Path $fixtureScripts "self-hosted-health.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "docker-calls.jsonl"
$statusLogPath = Join-Path $fixtureRoot "docker-status-calls.jsonl"
$mockDockerPath = Join-Path $fixtureScripts "docker.exe"
$environmentNames = @(
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_LOG",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_LOG",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_DELAY_MS",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_THROW"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$previousPath = $env:PATH

function Assert-StartSelectedFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-StartSelectedFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Read-StartSelectedStatusCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-StartSelectedFixture([int]$VerifyExit = 0, [int]$InfoExit = 0, [int]$StartExit = 0, [int]$StatusExit = 0, [int]$StatusDelayMilliseconds = 0, [string]$StatusJson = '[{"Service":"postgres","State":"running","Health":"healthy"},{"Service":"signaling","State":"running","Health":"healthy"},{"Service":"coturn","State":"running","Health":"healthy"},{"Service":"caddy","State":"running","Health":"healthy"}]', [switch]$InfoThrows, [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($statusLogPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON = $StatusJson
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT = [string]$StatusExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_DELAY_MS = [string]$StatusDelayMilliseconds
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_EXIT = [string]$InfoExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_EXIT = [string]$StartExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_THROW = if ($InfoThrows) { "1" } else { "0" }
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureScript @Parameters *>&1)
  } catch {
    $failure = $_
  }
  return @{ Failure = $failure; Output = $output; Calls = @(Read-StartSelectedFixtureCalls $logPath) }
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    if ($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_THROW -ceq "1") { throw "SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_54bc" }
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_EXIT
    if ($global:LASTEXITCODE -ne 0) { Write-Output "SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_54bc" }
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_EXIT
    return
  }
  throw "Unexpected Docker mock command: $($arguments -join ' ')"
}

function Assert-EngineInfoCall([object[]]$Arguments, [string]$CaseName) {
  Assert-StartSelectedFixture (($Arguments.Count -eq 1) -and ($Arguments[0] -ceq "info")) "$CaseName did not run exactly the read-only Docker Engine info check."
}

function Assert-StartCommand([object[]]$Arguments, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string[]]$ExpectedServices, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  $expected = @(
    "compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy)
  )
  if ($null -ne $ExpectedProjectName) { $expected += @("--project-name", $ExpectedProjectName) }
  $expected += @("--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "start")
  $expected += @($ExpectedServices)
  Assert-StartSelectedFixture (($Arguments.Count -eq $expected.Count) -and [string]::Join("`n", $Arguments) -ceq [string]::Join("`n", $expected)) "$CaseName issued an unexpected Docker command. Expected: $($expected -join ' | '); received: $($Arguments -join ' | ')."
  Assert-StartSelectedFixture ($Arguments -contains "start") "$CaseName did not use Compose start."
  foreach ($forbidden in @("build", "up", "run", "migrate", "down", "stop", "rm", "volume")) {
    Assert-StartSelectedFixture ($Arguments -notcontains $forbidden) "$CaseName attempted the unrelated or destructive '$forbidden' operation."
  }
}

function Assert-PreflightThenStart([object[]]$Calls, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string[]]$ExpectedServices, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  Assert-StartSelectedFixture ($Calls.Count -eq 2) "$CaseName must invoke Docker info once and Compose start once."
  Assert-EngineInfoCall @($Calls[0].arguments) $CaseName
  Assert-StartCommand @($Calls[1].arguments) $ExpectedEnvFile $ExpectedComposeFile $ExpectedServices $CaseName $ExpectedProjectName
}

function Assert-HealthQuery([object]$Call, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  $expected = @("compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy))
  if ($null -ne $ExpectedProjectName) { $expected += @("--project-name", $ExpectedProjectName) }
  $expected += @("--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "ps", "--all", "--format", "json")
  Assert-StartSelectedFixture (($Call.arguments.Count -eq $expected.Count) -and [string]::Join("`n", $Call.arguments) -ceq [string]::Join("`n", $expected)) "$CaseName queried health with configuration different from the start command."
}

function Assert-EngineFailure($Result, [string]$CaseName) {
  Assert-StartSelectedFixture ($null -ne $Result.Failure) "$CaseName accepted an unavailable Docker Engine."
  Assert-StartSelectedFixture ($Result.Calls.Count -eq 1) "$CaseName continued to Compose after Docker Engine preflight failed."
  Assert-EngineInfoCall @($Result.Calls[0].arguments) $CaseName
  $diagnostic = $Result.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$Result.Output)
  Assert-StartSelectedFixture ($diagnostic -match '(?i)Docker Desktop' -and $diagnostic -match '(?i)context') "$CaseName omitted the Docker Desktop/context recovery hint."
  Assert-StartSelectedFixture (!$diagnostic.Contains("SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_54bc")) "$CaseName exposed the raw Docker Engine diagnostic."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  Assert-StartSelectedFixture (Test-Path -LiteralPath $healthHelperSource -PathType Leaf) "The shared self-hosted health helper is missing."
  Copy-Item -LiteralPath $healthHelperSource -Destination $healthHelperFixture
  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))
  $mockDockerSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class RemoteAssistStartSelectedDockerFixture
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
        var record = "{\"pid\":" + Process.GetCurrentProcess().Id + ",\"arguments\":[" + arguments + "]}" + Environment.NewLine;
        File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_LOG"), record, new UTF8Encoding(false));
        if (Array.IndexOf(args, "ps") < 0) return 0;

        var delay = 0;
        Int32.TryParse(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_DELAY_MS"), out delay);
        if (delay > 0)
        {
            Console.WriteLine("SYNTHETIC_START_STATUS_STDOUT_SENTINEL_27bd");
            Console.Error.WriteLine("SYNTHETIC_START_STATUS_STDERR_SENTINEL_73ce");
            Thread.Sleep(delay);
        }
        var exitCode = 0;
        Int32.TryParse(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT"), out exitCode);
        if (exitCode == 0) Console.WriteLine(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON"));
        else Console.Error.WriteLine("SYNTHETIC_START_STATUS_RAW_DIAGNOSTIC_827a");
        return exitCode;
    }
}
'@
  $mockDockerSourcePath = Join-Path $fixtureScripts "docker-fixture.cs"
  [System.IO.File]::WriteAllText($mockDockerSourcePath, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))
  $csharpCompiler = Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  if (!(Test-Path -LiteralPath $csharpCompiler -PathType Leaf)) {
    $csharpCompiler = Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe"
  }
  Assert-StartSelectedFixture (Test-Path -LiteralPath $csharpCompiler -PathType Leaf) "A Windows C# compiler was not available for the synthetic Compose status fixture."
  $compileOutput = @(& $csharpCompiler /nologo /target:exe ("/out:" + $mockDockerPath) $mockDockerSourcePath 2>&1)
  if ($LASTEXITCODE -ne 0) { throw ("The synthetic Docker status fixture could not be compiled: " + [string]::Join("`n", [string[]]$compileOutput)) }
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_LOG = $logPath
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_LOG = $statusLogPath
  $env:PATH = $fixtureScripts + [System.IO.Path]::PathSeparator + $previousPath

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  $customEnvPath = [System.IO.Path]::GetFullPath($customEnv)
  $customComposePath = [System.IO.Path]::GetFullPath($customCompose)

  $selectedServices = @("signaling", "coturn")
  $selectedResult = Invoke-StartSelectedFixture -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
    Service = $selectedServices
  }
  Assert-StartSelectedFixture ($null -eq $selectedResult.Failure) "Starting selected services failed unexpectedly: $($selectedResult.Failure.Exception.Message)"
  Assert-PreflightThenStart $selectedResult.Calls $customEnvPath $customComposePath $selectedServices "Selected services with custom paths" "tenant_one"
  Assert-StartSelectedFixture (([string]::Join("`n", [string[]]$selectedResult.Output) -match "signaling=running/healthy") -and ([string]::Join("`n", [string[]]$selectedResult.Output) -match "coturn=running/healthy")) "Successful start omitted selected-service health confirmation."
  $statusCalls = @(Read-StartSelectedStatusCalls $statusLogPath)
  Assert-StartSelectedFixture ($statusCalls.Count -eq 1) "A healthy start must query Compose status exactly once."
  Assert-HealthQuery $statusCalls[0] $customEnvPath $customComposePath "Selected services with custom paths" "tenant_one"
  Write-Host "PASS selected services become healthy with the same deployment paths and project name"

  $timeoutClock = [System.Diagnostics.Stopwatch]::StartNew()
  $timeoutResult = Invoke-StartSelectedFixture -StatusDelayMilliseconds 60000 -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
    Service = @("coturn")
    HealthTimeoutSeconds = 1
  }
  $timeoutClock.Stop()
  Assert-StartSelectedFixture ($null -ne $timeoutResult.Failure) "A hanging start health query was accepted."
  $timeoutDiagnostic = $timeoutResult.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$timeoutResult.Output)
  Assert-StartSelectedFixture ($timeoutDiagnostic -match '(?i)health|readiness|deadline' -and !$timeoutDiagnostic.Contains("SYNTHETIC_START_STATUS_STDOUT_SENTINEL_27bd") -and !$timeoutDiagnostic.Contains("SYNTHETIC_START_STATUS_STDERR_SENTINEL_73ce")) "The bounded start failure omitted readiness context or leaked Docker output."
  Assert-StartSelectedFixture ($timeoutClock.Elapsed.TotalSeconds -lt 10) "The start health query exceeded its bounded deadline (elapsed $($timeoutClock.Elapsed.TotalSeconds)s)."
  Assert-PreflightThenStart $timeoutResult.Calls $customEnvPath $customComposePath @("coturn") "Timed-out selected service" "tenant_one"
  $statusCalls = @(Read-StartSelectedStatusCalls $statusLogPath)
  Assert-StartSelectedFixture ($statusCalls.Count -eq 1) "A timed-out start must launch exactly one health query."
  Assert-HealthQuery $statusCalls[0] $customEnvPath $customComposePath "Timed-out selected service" "tenant_one"
  Assert-StartSelectedFixture ($null -eq (Get-Process -Id ([int]$statusCalls[0].pid) -ErrorAction SilentlyContinue)) "The timed-out Compose status process remained alive."
  Write-Host "PASS a hanging start health query is bounded, terminated, and redacted"

  foreach ($invalidCase in @(
    @{ Name = "missing service argument"; Parameters = @{} },
    @{ Name = "empty list"; Parameters = @{ Service = @() } },
    @{ Name = "blank service"; Parameters = @{ Service = " " } },
    @{ Name = "duplicate service (case-insensitive)"; Parameters = @{ Service = @("signaling", "SIGNALING") } },
    @{ Name = "unsupported service"; Parameters = @{ Service = "not-a-compose-service" } },
    @{ Name = "one-shot migration service"; Parameters = @{ Service = "signaling-migrate" } }
  )) {
    $invalidResult = Invoke-StartSelectedFixture -Parameters $invalidCase.Parameters
    Assert-StartSelectedFixture ($null -ne $invalidResult.Failure) "Invalid $($invalidCase.Name) was accepted."
    Assert-StartSelectedFixture ($invalidResult.Calls.Count -eq 0) "Docker was invoked before rejecting $($invalidCase.Name)."
  }
  Write-Host "PASS missing, empty, blank, duplicate, unsupported, and migration services fail before Docker"

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidProjectResult = Invoke-StartSelectedFixture -Parameters @{ Service = @("postgres"); ProjectName = $invalidProjectName }
    Assert-StartSelectedFixture ($null -ne $invalidProjectResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-StartSelectedFixture ($invalidProjectResult.Calls.Count -eq 0) "Docker was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before Docker"

  $secondProjectResult = Invoke-StartSelectedFixture -Parameters @{ Service = @("caddy"); ProjectName = "tenant_two" }
  Assert-StartSelectedFixture ($null -eq $secondProjectResult.Failure) "A second explicit project name failed unexpectedly."
  Assert-PreflightThenStart $secondProjectResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Second Compose project" "tenant_two"
  Write-Host "PASS a second project name targets a separate Compose project"

  foreach ($missingCase in @(
    @{ Name = "env file"; Parameter = "EnvFile"; Path = (Join-Path $fixtureDeploy "missing.env") },
    @{ Name = "Compose file"; Parameter = "ComposeFile"; Path = (Join-Path $fixtureDeploy "missing-compose.yml") }
  )) {
    $parameters = @{ Service = @("postgres") }
    $parameters[$missingCase.Parameter] = $missingCase.Path
    $missingResult = Invoke-StartSelectedFixture -Parameters $parameters
    Assert-StartSelectedFixture ($null -ne $missingResult.Failure) "A missing $($missingCase.Name) was accepted."
    Assert-StartSelectedFixture ($missingResult.Failure.Exception.Message.Contains($missingCase.Path)) "The missing $($missingCase.Name) diagnostic omitted its path."
    Assert-StartSelectedFixture ($missingResult.Calls.Count -eq 0) "Docker was invoked before rejecting a missing $($missingCase.Name)."
  }
  Write-Host "PASS missing env and Compose files fail before Docker"

  $invalidConfigResult = Invoke-StartSelectedFixture -VerifyExit 23 -Parameters @{ Service = @("postgres") }
  Assert-StartSelectedFixture ($null -ne $invalidConfigResult.Failure) "A failed deployment configuration validation was accepted."
  Assert-StartSelectedFixture ($invalidConfigResult.Calls.Count -eq 0) "Docker was invoked after deployment configuration validation failed."
  Write-Host "PASS failed deployment configuration validation stops before Docker"

  $unavailableEngineResult = Invoke-StartSelectedFixture -InfoExit 19 -Parameters @{ Service = @("postgres") }
  Assert-EngineFailure $unavailableEngineResult "Nonzero Docker Engine preflight"
  Write-Host "PASS unavailable Docker Engine stops before Compose start"

  $throwingEngineResult = Invoke-StartSelectedFixture -InfoThrows -Parameters @{ Service = @("postgres") }
  Assert-EngineFailure $throwingEngineResult "Throwing Docker Engine preflight"
  Write-Host "PASS thrown Docker Engine preflight stops before Compose start"

  $startFailure = Invoke-StartSelectedFixture -StartExit 37 -Parameters @{ Service = @("caddy") }
  Assert-StartSelectedFixture ($null -ne $startFailure.Failure) "A failing Compose start was accepted."
  Assert-PreflightThenStart $startFailure.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Failed Compose start"
  Assert-StartSelectedFixture ($startFailure.Failure.Exception.Message -match "37") "The start failure diagnostic did not preserve Docker's exit code."
  Write-Host "PASS Compose start failure is reported with its exit code"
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
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-start-selected-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
