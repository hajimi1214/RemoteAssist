[CmdletBinding()]
param([switch]$DockerTimeoutOnly, [switch]$ContainerPreflightOnly)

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
$healthEndpointHelperSource = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
$healthEndpointWorkerSource = Join-Path $PSScriptRoot "self-hosted-health-endpoint-worker.ps1"
$healthEndpointWorkerFixture = Join-Path $fixtureScripts "self-hosted-health-endpoint-worker.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "docker-calls.jsonl"
$statusLogPath = Join-Path $fixtureRoot "docker-status-calls.jsonl"
$healthDebugPath = Join-Path $fixtureRoot "health-worker-debug.txt"
$startMarkerPath = Join-Path $fixtureRoot "start-invoked.marker"
$mockDockerPath = Join-Path $fixtureScripts "docker.exe"
$environmentNames = @(
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_LOG",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_LOG",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_POST_START_STATUS_JSON",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_MARKER",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_DELAY_MS",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_HANG_PHASE",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_THROW",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_HEALTH_EXIT",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_HEALTH_LOG",
  "REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG"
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
    if ($_ -like "health:*") {
      ConvertFrom-Json -InputObject $_.Substring("health:".Length) -ErrorAction Stop
    } else {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    }
  })
}

function Invoke-StartSelectedFixture([int]$VerifyExit = 0, [int]$InfoExit = 0, [int]$StartExit = 0, [int]$StatusExit = 0, [int]$StatusDelayMilliseconds = 0, [int]$HealthExit = 0, [string]$StatusJson = '[{"Service":"postgres","State":"running","Health":"healthy"},{"Service":"signaling","State":"running","Health":"healthy"},{"Service":"coturn","State":"running","Health":"healthy"},{"Service":"caddy","State":"running","Health":"healthy"}]', [string]$PostStartStatusJson = '[{"Service":"postgres","State":"running","Health":"healthy"},{"Service":"signaling","State":"running","Health":"healthy"},{"Service":"coturn","State":"running","Health":"healthy"},{"Service":"caddy","State":"running","Health":"healthy"}]', [switch]$InfoThrows, [string]$HangPhase = "", [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($statusLogPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON = $StatusJson
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_POST_START_STATUS_JSON = $PostStartStatusJson
  Remove-Item -LiteralPath $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_MARKER -Force -ErrorAction SilentlyContinue
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT = [string]$StatusExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_DELAY_MS = [string]$StatusDelayMilliseconds
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_EXIT = [string]$InfoExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_EXIT = [string]$StartExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_HANG_PHASE = $HangPhase
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_INFO_THROW = if ($InfoThrows) { "1" } else { "0" }
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_HEALTH_EXIT = [string]$HealthExit
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_HEALTH_LOG = $statusLogPath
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
    if ($arguments -contains "ps") {
      $global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT
      if ($global:LASTEXITCODE -eq 0) {
        $statusJson = if (Test-Path -LiteralPath $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_MARKER) { $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_POST_START_STATUS_JSON } else { $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON }
        Write-Output $statusJson
      }
      return
    }
    if ($arguments -contains "start") {
      [System.IO.File]::WriteAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_MARKER, "started", [System.Text.UTF8Encoding]::new($false))
      $global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_EXIT
      return
    }
    throw "Unexpected Compose Docker fixture command: $($arguments -join ' ')"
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
  Assert-StartSelectedFixture ($Calls.Count -eq 3) "$CaseName must invoke Docker info, container presence, and start exactly once."
  Assert-EngineInfoCall @($Calls[0].arguments) $CaseName
  Assert-ContainerPresenceQuery $Calls[1] $ExpectedEnvFile $ExpectedComposeFile $CaseName $ExpectedProjectName
  Assert-StartCommand @($Calls[2].arguments) $ExpectedEnvFile $ExpectedComposeFile $ExpectedServices $CaseName $ExpectedProjectName
}

function Assert-ContainerPresenceQuery([object]$Call, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  $expected = @("compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy))
  if ($null -ne $ExpectedProjectName) { $expected += @("--project-name", $ExpectedProjectName) }
  $expected += @("--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "ps", "--all", "--format", "json")
  Assert-StartSelectedFixture (($Call.arguments.Count -eq $expected.Count) -and [string]::Join("`n", $Call.arguments) -ceq [string]::Join("`n", $expected)) "$CaseName queried container presence with different env, Compose, project, or status arguments."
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
  Assert-StartSelectedFixture (Test-Path -LiteralPath $healthEndpointHelperSource -PathType Leaf) "The shared HTTPS endpoint helper is missing."
  Assert-StartSelectedFixture (Test-Path -LiteralPath $healthEndpointWorkerSource -PathType Leaf) "The shared HTTPS endpoint worker is missing."
  $endpointHelperFixture = Join-Path $fixtureScripts "self-hosted-health-endpoint.ps1"
  $endpointHelperText = [System.IO.File]::ReadAllText($healthEndpointHelperSource)
  $workerPathLine = '$workerPath = Get-HealthEndpointWorkerPath'
  Assert-StartSelectedFixture ($endpointHelperText.Contains($workerPathLine)) "The HTTPS probe worker path setup changed unexpectedly."
  $endpointHelperText = $endpointHelperText.Replace($workerPathLine, '$workerPath = Get-HealthEndpointWorkerPath; [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "worker=$workerPath;exists=$(Test-Path -LiteralPath $workerPath);shell=$shellPath;exists=$(Test-Path -LiteralPath $shellPath)" + [Environment]::NewLine)')
  $endpointHelperText = $endpointHelperText.Replace('if (!$process.Start()) { return $false }', 'if (!$process.Start()) { [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "start=false" + [Environment]::NewLine); return $false }; [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "started" + [Environment]::NewLine)')
  $endpointHelperText = $endpointHelperText.Replace('if ($remainingMilliseconds -le 0 -or !$process.WaitForExit($remainingMilliseconds)) {', 'if ($remainingMilliseconds -le 0 -or !$process.WaitForExit($remainingMilliseconds)) { [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "worker-timeout" + [Environment]::NewLine)')
  $stderrResultLine = '$null = $stderrTask.GetAwaiter().GetResult()'
  $endpointHelperText = $endpointHelperText.Replace($stderrResultLine, '$null = $stderrTask.GetAwaiter().GetResult(); [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "worker-exit=$($process.ExitCode);stderr=$($stderrTask.GetAwaiter().GetResult())" + [Environment]::NewLine)')
  $endpointHelperText = $endpointHelperText.Replace('} catch {`r`n    return $false`r`n  }', '} catch {`r`n    [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "caught=$($_.Exception.Message)" + [Environment]::NewLine)`r`n    return $false`r`n  }')
  $fixtureWorkerLiteral = "'" + $healthEndpointWorkerFixture.Replace("'", "''") + "'"
  $healthProbeAnchor = "function Test-HealthEndpoint([Uri]`$Uri) {"
  Assert-StartSelectedFixture ($endpointHelperText.Contains($healthProbeAnchor)) "The HTTPS endpoint helper no longer exposes its health probe for fixture isolation."
  $fixtureWorkerResolver = "function Get-HealthEndpointWorkerPath { return $fixtureWorkerLiteral }`r`n`r`n"
  $endpointHelperText = $endpointHelperText.Replace($healthProbeAnchor, $fixtureWorkerResolver + $healthProbeAnchor)
  [System.IO.File]::WriteAllText($endpointHelperFixture, $endpointHelperText, [System.Text.UTF8Encoding]::new($false))
  $healthWorkerSource = @'
$ErrorActionPreference = "Stop"
[System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "worker-script-started" + [Environment]::NewLine)
$url = [Console]::In.ReadLine()
[System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG, "worker-got-url=$url" + [Environment]::NewLine)
$record = ConvertTo-Json -InputObject ([ordered]@{ kind = "health"; url = $url }) -Compress
[System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_HEALTH_LOG, "health:" + $record + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
$exitCode = [int]$env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_HEALTH_EXIT
if ($exitCode -eq 0) { [Console]::Out.WriteLine("healthy") }
exit $exitCode
'@
  [System.IO.File]::WriteAllText($healthEndpointWorkerFixture, $healthWorkerSource, [System.Text.UTF8Encoding]::new($false))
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
        var record = "{\"kind\":\"docker\",\"pid\":" + Process.GetCurrentProcess().Id + ",\"arguments\":[" + arguments + "]}" + Environment.NewLine;
        File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_LOG"), record, new UTF8Encoding(false));
        var hangPhase = Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_HANG_PHASE");
        var isInfo = args.Length == 1 && args[0] == "info";
        var isStart = Array.IndexOf(args, "start") >= 0;
        if ((hangPhase == "info" && isInfo) || (hangPhase == "start" && isStart))
        {
            Console.WriteLine("SYNTHETIC_START_TIMEOUT_STDOUT_SECRET_72ab");
            Console.Error.WriteLine("SYNTHETIC_START_TIMEOUT_STDERR_SECRET_19df");
            Thread.Sleep(60000);
            return 0;
        }
        if (Array.IndexOf(args, "ps") < 0) return 0;

        var startMarker = Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_MARKER");
        var started = !String.IsNullOrEmpty(startMarker) && File.Exists(startMarker);
        var delay = 0;
        Int32.TryParse(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_DELAY_MS"), out delay);
        var hangPreflight = !started && Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_HANG_PHASE") == "status";
        if (delay > 0 && (started || hangPreflight))
        {
            Console.WriteLine("SYNTHETIC_START_STATUS_STDOUT_SENTINEL_27bd");
            Console.Error.WriteLine("SYNTHETIC_START_STATUS_STDERR_SENTINEL_73ce");
            Thread.Sleep(delay);
        }
        var exitCode = 0;
        Int32.TryParse(Environment.GetEnvironmentVariable("REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_EXIT"), out exitCode);
        var statusJson = Environment.GetEnvironmentVariable(started
            ? "REMOTEASSIST_START_SELECTED_SELF_HOSTED_POST_START_STATUS_JSON"
            : "REMOTEASSIST_START_SELECTED_SELF_HOSTED_STATUS_JSON");
        if (exitCode == 0) Console.WriteLine(statusJson);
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
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_START_MARKER = $startMarkerPath
  $env:REMOTEASSIST_START_SELECTED_SELF_HOSTED_DEBUG_LOG = $healthDebugPath
  $env:PATH = $fixtureScripts + [System.IO.Path]::PathSeparator + $previousPath

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  $customEnvPath = [System.IO.Path]::GetFullPath($customEnv)
  $customComposePath = [System.IO.Path]::GetFullPath($customCompose)

  if ($ContainerPreflightOnly) {
    $selectedServices = @("signaling", "coturn")
    $parameters = @{
      EnvFile = "deploy\operator deployment\custom.env"
      ComposeFile = "deploy\operator deployment\compose override.yml"
      ProjectName = "tenant_preflight"
      Service = $selectedServices
    }
    $stoppedContainers = @'
{"Service":"signaling","State":"exited","Health":"not_reported"}
{"Service":"coturn","State":"stopped","Health":"not_reported"}
'@
    $allPresent = Invoke-StartSelectedFixture -StatusJson $stoppedContainers -Parameters $parameters
    Assert-StartSelectedFixture ($null -eq $allPresent.Failure) "Existing stopped containers were rejected: $($allPresent.Failure.Exception.Message)"
    Assert-StartSelectedFixture ($allPresent.Calls.Count -eq 3) "Existing containers should produce Engine info, presence query, and one start call."
    Assert-EngineInfoCall @($allPresent.Calls[0].arguments) "All containers exist"
    Assert-ContainerPresenceQuery $allPresent.Calls[1] $customEnvPath $customComposePath "All containers exist" "tenant_preflight"
    Assert-StartCommand @($allPresent.Calls[2].arguments) $customEnvPath $customComposePath $selectedServices "All containers exist" "tenant_preflight"
    Assert-StartSelectedFixture (([System.IO.File]::ReadAllText($logPath) -notmatch "SYNTHETIC_STATUS_PRIVATE")) "The all-present fixture leaked its private sentinel."
    Write-Host "PASS all selected containers are allowed when present but stopped, using matching deployment paths"

    $missingContainerSentinel = "unselected-private-service-49cd"
    $oneMissing = Invoke-StartSelectedFixture -StatusJson ('[{"Service":"signaling","State":"exited"},{"Service":"' + $missingContainerSentinel + '","State":"exited"}]') -Parameters $parameters
    $missingText = $oneMissing.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$oneMissing.Output)
    Assert-StartSelectedFixture ($null -ne $oneMissing.Failure) "A missing selected container was allowed to proceed."
    Assert-StartSelectedFixture ($missingText.Contains("selected_container_missing") -and $missingText.Contains("coturn")) "Missing-service failure omitted its fixed code or selected service name: $missingText"
    Assert-StartSelectedFixture (!$missingText.Contains($missingContainerSentinel)) "Missing-service failure exposed raw Compose output."
    Assert-StartSelectedFixture ($oneMissing.Calls.Count -eq 2 -and $oneMissing.Calls[0].arguments[0] -ceq "info") "Missing service did not stop after the read-only Compose status query."
    Assert-ContainerPresenceQuery $oneMissing.Calls[1] $customEnvPath $customComposePath "Missing selected container" "tenant_preflight"
    Assert-StartSelectedFixture (!(Test-Path -LiteralPath $startMarkerPath)) "Compose start ran despite a missing selected container."
    Write-Host "PASS missing selected service fails before any Compose start and omits raw status output"

    foreach ($case in @(
      @{ Name = "status query failure"; Result = (Invoke-StartSelectedFixture -StatusExit 17 -Parameters $parameters); ErrorCode = "selected_container_query_failed"; Raw = "SYNTHETIC_START_STATUS_RAW_DIAGNOSTIC_827a" },
      @{ Name = "invalid status output"; Result = (Invoke-StartSelectedFixture -StatusJson ("not-json " + $missingContainerSentinel) -Parameters $parameters); ErrorCode = "selected_container_status_invalid"; Raw = $missingContainerSentinel }
    )) {
      $failureText = $case.Result.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$case.Result.Output)
      Assert-StartSelectedFixture ($null -ne $case.Result.Failure) "$($case.Name) was accepted."
      Assert-StartSelectedFixture ($failureText.Contains($case.ErrorCode)) "$($case.Name) omitted fixed error code $($case.ErrorCode): $failureText"
      Assert-StartSelectedFixture (!$failureText.Contains($case.Raw)) "$($case.Name) exposed raw Compose output."
      Assert-StartSelectedFixture ($case.Result.Calls.Count -eq 2) "$($case.Name) continued to start after the failed status query."
      Assert-StartSelectedFixture (!(Test-Path -LiteralPath $startMarkerPath)) "$($case.Name) invoked Compose start."
      Write-Host "PASS $($case.Name) fails closed before Compose start with a redacted diagnostic"
    }

    $timeoutResult = Invoke-StartSelectedFixture -HangPhase "status" -StatusDelayMilliseconds 60000 -Parameters ($parameters + @{ DockerTimeoutSeconds = 1 })
    $timeoutText = $timeoutResult.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$timeoutResult.Output)
    Assert-StartSelectedFixture ($null -ne $timeoutResult.Failure) "A hanging container-presence query was accepted."
    Assert-StartSelectedFixture ($timeoutText.Contains("selected_container_query_timeout")) "Presence-query timeout omitted its fixed error code: $timeoutText"
    Assert-StartSelectedFixture (!$timeoutText.Contains("SYNTHETIC_START_TIMEOUT_STDOUT_SECRET_72ab") -and !$timeoutText.Contains("SYNTHETIC_START_TIMEOUT_STDERR_SECRET_19df")) "Presence-query timeout exposed Docker output."
    $timeoutEvents = @(Read-StartSelectedStatusCalls $statusLogPath | Where-Object kind -CEQ "docker")
    Assert-StartSelectedFixture ($timeoutEvents.Count -eq 2) "Presence-query timeout ran an unexpected Docker follow-up command."
    Assert-EngineInfoCall @($timeoutEvents[0].arguments) "Container presence timeout"
    Assert-ContainerPresenceQuery $timeoutEvents[1] $customEnvPath $customComposePath "Container presence timeout" "tenant_preflight"
    Assert-StartSelectedFixture (!(Test-Path -LiteralPath $startMarkerPath)) "Compose start ran after the presence query timed out."
    foreach ($event in $timeoutEvents) {
      Assert-StartSelectedFixture ($null -eq (Get-Process -Id ([int]$event.pid) -ErrorAction SilentlyContinue)) "Container preflight timeout left Docker child process $($event.pid) alive."
    }
    Write-Host "PASS hanging container-presence query is bounded, redacted, and stops before start"
    Write-Host "PASS selected-container preflight focused fixture"
    return
  }

  if ($DockerTimeoutOnly) {
    foreach ($case in @(
      @{ Name = "Docker Engine timeout"; HangPhase = "info"; ExpectedCode = "docker_engine_query_timeout"; ExpectedCalls = 1 },
      @{ Name = "Compose start timeout"; HangPhase = "start"; ExpectedCode = "compose_start_timeout"; ExpectedCalls = 3 }
    )) {
      $timeoutParameters = @{ Service = @("caddy"); DockerTimeoutSeconds = 1 }
      if ($case.HangPhase -eq "start") {
        $timeoutParameters.EnvFile = "deploy\operator deployment\custom.env"
        $timeoutParameters.ComposeFile = "deploy\operator deployment\compose override.yml"
        $timeoutParameters.ProjectName = "tenant_timeout"
      }
      $timeoutClock = [System.Diagnostics.Stopwatch]::StartNew()
      $timeoutResult = Invoke-StartSelectedFixture -HangPhase $case.HangPhase -Parameters $timeoutParameters
      $timeoutClock.Stop()
      Assert-StartSelectedFixture ($null -ne $timeoutResult.Failure) "$($case.Name) was accepted."
      $timeoutDiagnostic = $timeoutResult.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$timeoutResult.Output)
      Assert-StartSelectedFixture ($timeoutDiagnostic.Contains($case.ExpectedCode)) "$($case.Name) omitted fixed error code $($case.ExpectedCode): $timeoutDiagnostic"
      Assert-StartSelectedFixture (!$timeoutDiagnostic.Contains("SYNTHETIC_START_TIMEOUT_STDOUT_SECRET_72ab") -and !$timeoutDiagnostic.Contains("SYNTHETIC_START_TIMEOUT_STDERR_SECRET_19df")) "$($case.Name) exposed Docker stdout/stderr."
      Assert-StartSelectedFixture ($timeoutClock.Elapsed.TotalSeconds -lt 8) "$($case.Name) exceeded its bounded process window ($($timeoutClock.Elapsed.TotalSeconds)s)."
      $events = @(Read-StartSelectedStatusCalls $statusLogPath | Where-Object kind -CEQ "docker")
      Assert-StartSelectedFixture ($events.Count -eq $case.ExpectedCalls) "$($case.Name) launched unexpected Docker follow-up commands: $($events.Count)."
      Assert-EngineInfoCall @($events[0].arguments) $case.Name
      if ($case.HangPhase -eq "start") {
        Assert-ContainerPresenceQuery $events[1] $customEnvPath $customComposePath $case.Name "tenant_timeout"
        Assert-StartCommand @($events[2].arguments) $customEnvPath $customComposePath @("caddy") $case.Name "tenant_timeout"
      }
      foreach ($event in $events) {
        Assert-StartSelectedFixture ($null -eq (Get-Process -Id ([int]$event.pid) -ErrorAction SilentlyContinue)) "$($case.Name) left Docker child process $($event.pid) alive."
      }
      Write-Host "PASS $($case.Name): bounded, redacted, and stopped before follow-up queries"
    }
    Write-Host "PASS 2 selected-service Docker timeout cases"
    return
  }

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
  $statusEvents = @(Read-StartSelectedStatusCalls $statusLogPath)
  $statusCalls = @($statusEvents | Where-Object kind -CEQ "docker")
  Assert-StartSelectedFixture ($statusCalls.Count -eq 1) "A healthy start must query Compose status exactly once."
  Assert-HealthQuery $statusCalls[0] $customEnvPath $customComposePath "Selected services with custom paths" "tenant_one"
  Assert-StartSelectedFixture (@($statusEvents | Where-Object kind -CEQ "health").Count -eq 0) "A start without -HealthCheckUrl must not probe the external endpoint."
  Write-Host "PASS selected services become healthy with the same deployment paths and project name"

  $healthUrl = "https://start-selected.invalid/healthz"
  $healthSuccess = Invoke-StartSelectedFixture -Parameters @{ Service = @("signaling"); HealthCheckUrl = $healthUrl }
  Assert-StartSelectedFixture ($null -eq $healthSuccess.Failure) "Start with a successful external endpoint check failed: $($healthSuccess.Failure.Exception.Message); calls=$(@(Read-StartSelectedStatusCalls $statusLogPath | ConvertTo-Json -Compress -Depth 5)); debug=$(if (Test-Path -LiteralPath $healthDebugPath) { [System.IO.File]::ReadAllText($healthDebugPath) })"
  Assert-PreflightThenStart $healthSuccess.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("signaling") "External health success"
  $healthSuccessText = [string]::Join("`n", [string[]]$healthSuccess.Output)
  Assert-StartSelectedFixture ($healthSuccessText -match "External HTTPS /healthz verification passed" -and !$healthSuccessText.Contains($healthUrl)) "Successful endpoint check omitted confirmation or exposed its URL."
  $healthSuccessEvents = @(Read-StartSelectedStatusCalls $statusLogPath)
  $healthSuccessStatusCalls = @($healthSuccessEvents | Where-Object kind -CEQ "docker")
  $healthSuccessEndpointCalls = @($healthSuccessEvents | Where-Object kind -CEQ "health")
  Assert-StartSelectedFixture ($healthSuccessEvents.Count -eq 2 -and $healthSuccessStatusCalls.Count -eq 1 -and $healthSuccessEndpointCalls.Count -eq 1 -and $healthSuccessEvents[-1].kind -ceq "health" -and $healthSuccessEndpointCalls[0].url -ceq $healthUrl) "The endpoint check did not run exactly once after the bounded Compose health query."
  Assert-HealthQuery $healthSuccessStatusCalls[0] ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "External health success"
  Write-Host "PASS optional HTTPS endpoint is checked after selected Compose services become healthy"

  $healthFailure = Invoke-StartSelectedFixture -HealthExit 1 -Parameters @{ Service = @("signaling"); HealthCheckUrl = $healthUrl }
  Assert-StartSelectedFixture ($null -ne $healthFailure.Failure) "Start accepted a failed external HTTPS endpoint check."
  Assert-PreflightThenStart $healthFailure.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("signaling") "External health failure"
  $healthFailureText = $healthFailure.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$healthFailure.Output)
  Assert-StartSelectedFixture ($healthFailureText -match "not stopped or rolled back" -and !$healthFailureText.Contains($healthUrl)) "Endpoint failure did not report the non-rollback state safely."
  $healthFailureEvents = @(Read-StartSelectedStatusCalls $statusLogPath)
  Assert-StartSelectedFixture ($healthFailureEvents.Count -eq 2 -and $healthFailureEvents[-1].kind -ceq "health") "Endpoint failure triggered an unexpected follow-up operation."
  Write-Host "PASS endpoint failure is reported after start without stopping or rolling back services"

  foreach ($invalidHealthUrl in @("http://start-selected.invalid/healthz", "https://start-selected.invalid/healthz?token=synthetic")) {
    $invalidHealth = Invoke-StartSelectedFixture -Parameters @{ Service = @("signaling"); HealthCheckUrl = $invalidHealthUrl }
    Assert-StartSelectedFixture ($null -ne $invalidHealth.Failure) "Invalid HTTPS endpoint '$invalidHealthUrl' was accepted."
    Assert-StartSelectedFixture ($invalidHealth.Calls.Count -eq 0 -and @(Read-StartSelectedStatusCalls $statusLogPath).Count -eq 0) "Docker ran before rejecting an invalid HTTPS endpoint."
  }
  Write-Host "PASS invalid HTTPS endpoint URLs fail before Docker or service start"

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
  $statusCalls = @(Read-StartSelectedStatusCalls $statusLogPath | Where-Object kind -CEQ "docker")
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
