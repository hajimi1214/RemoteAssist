param([switch]$PlanOnly, [switch]$DockerTimeoutOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$upgradeSource = Join-Path $PSScriptRoot "upgrade-self-hosted.ps1"
if (!(Test-Path -LiteralPath $upgradeSource -PathType Leaf)) { throw "The self-hosted upgrade entry point is missing." }
$rolePreflightSource = Join-Path $PSScriptRoot "postgres-role-preflight.ps1"
if (!(Test-Path -LiteralPath $rolePreflightSource -PathType Leaf)) { throw "The shared PostgreSQL role-preflight helper is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-upgrade-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureDeployment = Join-Path $fixtureRoot "deploy\operator config"
$fixtureLog = Join-Path $fixtureRoot "upgrade-events.jsonl"
$fixtureUpgrade = Join-Path $fixtureScripts "upgrade-self-hosted.ps1"
$fixtureEnvFile = Join-Path $fixtureDeployment "operator.env"
$fixtureComposeFile = Join-Path $fixtureDeployment "compose override.yml"
$fixtureBackupFile = Join-Path $fixtureRoot "backup output\pre-upgrade.dump"
$mockDockerSource = Join-Path $fixtureBin "docker-mock.go"
$mockDockerExecutable = Join-Path $fixtureBin "docker.exe"
$relativeEnvFile = "deploy\operator config\operator.env"
$relativeComposeFile = "deploy\operator config\compose override.yml"
$secretBytes = New-Object byte[] 32
$randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $randomGenerator.GetBytes($secretBytes) } finally { $randomGenerator.Dispose() }
$syntheticSecret = ([BitConverter]::ToString($secretBytes)).Replace("-", "").ToLowerInvariant()
$environmentNames = @("REMOTEASSIST_UPGRADE_TEST_LOG", "REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE", "REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_RESULT", "REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_SECRET", "REMOTEASSIST_UPGRADE_TEST_HEALTH_FAILURE", "REMOTEASSIST_UPGRADE_TEST_HEALTH_STATUS", "REMOTEASSIST_UPGRADE_TEST_HEALTH_BODY", "REMOTEASSIST_UPGRADE_TEST_HANG_PHASE", "REMOTEASSIST_UPGRADE_TEST_TIMEOUT_MODE", "REMOTEASSIST_UPGRADE_TEST_TIMEOUT_SECRET", "REMOTEASSIST_HEALTH_ENDPOINT_TEST_WORKER_PATH", "REMOTEASSIST_HEALTH_ENDPOINT_TEST_HANDLER_SOURCE", "PATH")
$previousEnvironment = @{}
foreach ($name in $environmentNames) { $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process") }
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$oldWarningFunction = Get-Item Function:\Write-Warning -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$oldHealthWorkerFunction = Get-Item Function:\Get-HealthEndpointWorkerPath -ErrorAction SilentlyContinue

function Assert-UpgradeFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-UpgradeFixtureEvents([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    if ($_ -cmatch '^health-mock:') {
      $fields = [System.Text.UTF8Encoding]::new($false, $true).GetString([Convert]::FromBase64String($_.Substring(12))).Split([char]9)
      [pscustomobject]@{ phase = "health"; arguments = @(); method = $fields[0]; url = $fields[1]; allowAutoRedirect = $fields[2]; useDefaultCredentials = $fields[3]; credentialsNull = $fields[4]; authorizationPresent = $fields[5] }
    } else {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    }
  })
}

function Get-UpgradeFixturePhases([object[]]$Events) {
  return @($Events | Where-Object { $_.phase -cne "warning" } | ForEach-Object { [string]$_.phase })
}

function Assert-UpgradeSessionWarning([object[]]$Events, [bool]$Expected, [string]$CaseName) {
  $warnings = @($Events | Where-Object { $_.phase -ceq "warning" })
  if (!$Expected) {
    Assert-UpgradeFixture ($warnings.Count -eq 0) "$CaseName emitted a session-interruption warning before the upgrade was ready to stop signaling."
    return
  }

  Assert-UpgradeFixture ($warnings.Count -eq 1) "$CaseName did not emit exactly one session-interruption warning."
  $warningIndex = [Array]::IndexOf([object[]]$Events, [object]$warnings[0])
  $buildIndex = -1
  $stopIndex = -1
  for ($index = 0; $index -lt $Events.Count; $index++) {
    if ($Events[$index].phase -ceq "build") { $buildIndex = $index }
    if ($Events[$index].phase -ceq "stop") { $stopIndex = $index }
  }
  Assert-UpgradeFixture ($buildIndex -ge 0 -and $warningIndex -gt $buildIndex -and $stopIndex -gt $warningIndex) "$CaseName warning was not emitted after preflight/build and before Docker Compose stop."
  Assert-UpgradeFixture ($warnings[0].message -match '(?i)interrupts active RemoteAssist sessions' -and $warnings[0].message -match '(?i)create or join a new session') "$CaseName warning omitted the session interruption or client recovery guidance."
}

function Invoke-UpgradeFixture([string]$FailPhase = "", [string]$PreflightResult = "remoteassist_roles_ready", [int]$HealthTimeoutSeconds = 60, [int]$DockerTimeoutSeconds = 300, [string]$HealthCheckUrl = "", [string]$HealthFailure = "", [string]$HealthStatus = "200", [string]$HealthBody = '{"status":"ok"}', [string]$HangPhase = "", [string]$ProjectName = "", [switch]$Plan) {
  [System.IO.File]::WriteAllText($fixtureLog, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE = $FailPhase
  $env:REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_RESULT = $PreflightResult
  $env:REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_SECRET = $syntheticSecret
  $env:REMOTEASSIST_UPGRADE_TEST_HEALTH_FAILURE = $HealthFailure
  $env:REMOTEASSIST_UPGRADE_TEST_HEALTH_STATUS = $HealthStatus
  $env:REMOTEASSIST_UPGRADE_TEST_HEALTH_BODY = $HealthBody
  $env:REMOTEASSIST_UPGRADE_TEST_HANG_PHASE = $HangPhase
  $env:REMOTEASSIST_UPGRADE_TEST_TIMEOUT_MODE = if ([string]::IsNullOrWhiteSpace($HangPhase)) { "0" } else { "1" }
  $env:REMOTEASSIST_UPGRADE_TEST_TIMEOUT_SECRET = "SYNTHETIC_UPGRADE_TIMEOUT_SECRET_5f27"
  $env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_WORKER_PATH = $healthWorkerFixture
  $env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_HANDLER_SOURCE = $healthHandlerFixture
  $global:LASTEXITCODE = 0
  $failure = $null
  $output = @()
  try {
    $arguments = @{ EnvFile = $relativeEnvFile; ComposeFile = $relativeComposeFile; BackupPath = $fixtureBackupFile; HealthTimeoutSeconds = $HealthTimeoutSeconds; DockerTimeoutSeconds = $DockerTimeoutSeconds }
    if (![string]::IsNullOrWhiteSpace($HangPhase)) { $arguments.DockerTimeoutSeconds = 1 }
    if (![string]::IsNullOrEmpty($HealthCheckUrl)) { $arguments.HealthCheckUrl = $HealthCheckUrl }
    if (![string]::IsNullOrWhiteSpace($ProjectName)) { $arguments.ProjectName = $ProjectName }
    if ($Plan) { $arguments.Plan = $true }
    $output = @(& $fixtureUpgrade @arguments *>&1)
  } catch { $failure = $_ }
  return @{ Failure = $failure; Output = $output; Events = @(Read-UpgradeFixtureEvents $fixtureLog) }
}

function global:Write-Warning {
  param([Parameter(Position = 0)][string]$Message)
  $line = ConvertTo-Json -InputObject ([ordered]@{ phase = "warning"; message = $Message }) -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_UPGRADE_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
}

$healthHandlerSource = @'
using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace RemoteAssist.UpgradeFixture {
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
      File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_UPGRADE_TEST_LOG"), record + Environment.NewLine, new UTF8Encoding(false));

      var failure = Environment.GetEnvironmentVariable("REMOTEASSIST_UPGRADE_TEST_HEALTH_FAILURE");
      if (failure == "timeout") throw new TaskCanceledException("synthetic endpoint timeout");
      if (failure == "network") throw new HttpRequestException("synthetic endpoint failure");
      if (failure == "hang") Thread.Sleep(TimeSpan.FromMinutes(1));
      var status = (HttpStatusCode)Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_UPGRADE_TEST_HEALTH_STATUS"));
      var body = Environment.GetEnvironmentVariable("REMOTEASSIST_UPGRADE_TEST_HEALTH_BODY") ?? "";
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
'@ + "`r`n" + $productionHealthWorkerSource.Replace("[System.Net.Http.HttpClientHandler]::new()", "[RemoteAssist.UpgradeFixture.MockHandler]::new()")
if ($healthWorkerSource -ceq $productionHealthWorkerSource) { throw "The upgrade health fixture did not use the production worker." }

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureBin, $fixtureDeployment, (Split-Path -Parent $fixtureBackupFile) -Force | Out-Null
  Copy-Item -LiteralPath $upgradeSource -Destination $fixtureUpgrade
  Copy-Item -LiteralPath $rolePreflightSource -Destination (Join-Path $fixtureScripts "postgres-role-preflight.ps1")
  $dockerHelperSource = Join-Path $PSScriptRoot "self-hosted-health.ps1"
  if (!(Test-Path -LiteralPath $dockerHelperSource -PathType Leaf)) { throw "The bounded Docker process helper is missing." }
  Copy-Item -LiteralPath $dockerHelperSource -Destination (Join-Path $fixtureScripts "self-hosted-health.ps1")
  $healthHelperSource = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
  if (!(Test-Path -LiteralPath $healthHelperSource -PathType Leaf)) { throw "The self-hosted HTTPS health helper is missing." }
  $healthHelperFixture = Join-Path $fixtureScripts "self-hosted-health-endpoint.ps1"
  Copy-Item -LiteralPath $healthHelperSource -Destination $healthHelperFixture
  $healthHandlerFixture = Join-Path $fixtureScripts "mock-health-handler.cs"
  $healthWorkerFixture = Join-Path $fixtureScripts "mock-health-worker.ps1"
  [System.IO.File]::WriteAllText($healthHandlerFixture, $healthHandlerSource, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($healthWorkerFixture, $healthWorkerSource, [System.Text.UTF8Encoding]::new($false))
  function global:Get-HealthEndpointWorkerPath { return $env:REMOTEASSIST_HEALTH_ENDPOINT_TEST_WORKER_PATH }
  [System.IO.File]::WriteAllText($fixtureEnvFile, "POSTGRES_PASSWORD=$syntheticSecret`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($fixtureComposeFile, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($fixtureLog, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_UPGRADE_TEST_LOG = $fixtureLog

  $mockVerifier = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName = "")
$line = ConvertTo-Json -InputObject ([ordered]@{ phase = "verify"; envFile = $EnvFile; composeFile = $ComposeFile; projectName = $ProjectName }) -Compress -Depth 4
[System.IO.File]::AppendAllText($env:REMOTEASSIST_UPGRADE_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
if ($env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE -ceq "verify") { throw "synthetic verifier failure" }
'@
  $mockBackup = @'
param([string]$Output = "", [string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName = "")
$line = ConvertTo-Json -InputObject ([ordered]@{ phase = "backup"; output = $Output; envFile = $EnvFile; composeFile = $ComposeFile; projectName = $ProjectName }) -Compress -Depth 4
[System.IO.File]::AppendAllText($env:REMOTEASSIST_UPGRADE_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
if ($env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE -ceq "backup") { throw "synthetic backup failure" }
[System.IO.File]::WriteAllBytes($Output, [byte[]]@(0x50, 0x47, 0x44, 0x4d, 0x50, 0x01))
'@
  [System.IO.File]::WriteAllText((Join-Path $fixtureScripts "verify-deploy-config.ps1"), $mockVerifier, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText((Join-Path $fixtureScripts "backup-postgres.ps1"), $mockBackup, [System.Text.UTF8Encoding]::new($false))

  $go = Get-Command go.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $mockDockerProgram = @'
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"
)

type event struct {
	Phase     string   `json:"phase"`
	Arguments []string `json:"arguments"`
	PID       int      `json:"pid"`
}

func main() {
	args := os.Args[1:]
	joined := "\n" + strings.Join(args, "\n") + "\n"
	phase := "unknown"
	switch {
	case strings.Contains(joined, "\ninfo\n"):
		phase = "engine"
	case strings.Contains(joined, "\nexec\n") && strings.Contains(joined, "\n-T\n") && strings.Contains(joined, "\npostgres\n"):
		phase = "preflight"
	case strings.Contains(joined, "\nbuild\n") && strings.Contains(joined, "\nsignaling\n"):
		phase = "build"
	case strings.Contains(joined, "\nstop\n") && strings.Contains(joined, "\nsignaling\n"):
		phase = "stop"
	case strings.Contains(joined, "\nrun\n") && strings.Contains(joined, "\nsignaling-migrate\n"):
		phase = "migrate"
	case strings.Contains(joined, "\nup\n") && strings.Contains(joined, "\n--wait\n"):
		phase = "start"
	}

	path := os.Getenv("REMOTEASSIST_UPGRADE_TEST_LOG")
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil { fmt.Fprintln(os.Stderr, "mock event log unavailable"); os.Exit(74) }
	if err := json.NewEncoder(file).Encode(event{Phase: phase, Arguments: args, PID: os.Getpid()}); err != nil { file.Close(); os.Exit(74) }
	if err := file.Close(); err != nil { os.Exit(74) }

	if os.Getenv("REMOTEASSIST_UPGRADE_TEST_HANG_PHASE") == phase && os.Getenv("REMOTEASSIST_UPGRADE_TEST_TIMEOUT_MODE") == "1" {
		secret := os.Getenv("REMOTEASSIST_UPGRADE_TEST_TIMEOUT_SECRET")
		fmt.Println(secret, "stdout diagnostic")
		fmt.Fprintln(os.Stderr, secret, "stderr diagnostic")
		time.Sleep(time.Minute)
		return
	}

	if phase == "preflight" {
		if os.Getenv("REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE") == phase {
			fmt.Fprintln(os.Stderr, "synthetic role probe failed", os.Getenv("REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_SECRET"))
			os.Exit(19)
		}
		fmt.Println(os.Getenv("REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_RESULT"))
		return
	}
	if os.Getenv("REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE") == phase { os.Exit(19) }
}
'@
  [System.IO.File]::WriteAllText($mockDockerSource, $mockDockerProgram, [System.Text.UTF8Encoding]::new($false))
  & $go.Source build -trimpath -o $mockDockerExecutable $mockDockerSource
  if ($LASTEXITCODE -ne 0) { throw "Docker application mock failed to build (exit $LASTEXITCODE)." }
  # Do not allow the production wrapper to resolve a host-installed Docker CLI.
  # The selected PATH contains only this fixture's harmless compiled docker.exe.
  $env:PATH = $fixtureBin

  $expectedEnvFile = [System.IO.Path]::GetFullPath($fixtureEnvFile)
  $expectedComposeFile = [System.IO.Path]::GetFullPath($fixtureComposeFile)
  $expectedProjectDirectory = [System.IO.Path]::GetFullPath((Join-Path $fixtureRoot "deploy"))
  if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
  if ($DockerTimeoutOnly) {
    $timeoutCases = @(
      @{ Phase = "engine"; Through = "verify,engine"; Code = "docker_engine_query_timeout"; Backup = $false; BackupHint = $false },
      @{ Phase = "preflight"; Through = "verify,engine,backup,preflight"; Code = "postgres_role_preflight_timeout"; Backup = $true; BackupHint = $false },
      @{ Phase = "build"; Through = "verify,engine,backup,preflight,build"; Code = "signaling_image_build_timeout"; Backup = $true; BackupHint = $true }
    )
    foreach ($case in $timeoutCases) {
      if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
      $clock = [System.Diagnostics.Stopwatch]::StartNew()
      $result = Invoke-UpgradeFixture -DockerTimeoutSeconds 1 -HangPhase $case.Phase -ProjectName "timeout-fixture"
      $clock.Stop()
      Assert-UpgradeFixture ($null -ne $result.Failure) "The '$($case.Phase)' Docker command did not fail on timeout."
      Assert-UpgradeFixture ($clock.Elapsed.TotalSeconds -lt 8) "The '$($case.Phase)' Docker command exceeded its one-second timeout and cleanup margin ($([math]::Round($clock.Elapsed.TotalSeconds, 2))s)."
      $actualPhases = Get-UpgradeFixturePhases $result.Events
      Assert-UpgradeFixture (($actualPhases -join ",") -ceq $case.Through) "The '$($case.Phase)' timeout did not stop before later upgrade operations. Expected '$($case.Through)'; got '$($actualPhases -join ',')'."
      $failureText = [string]::Join("`n", [string[]]$result.Output) + [string]$result.Failure.Exception.Message
      Assert-UpgradeFixture ($failureText.Contains($case.Code)) "The '$($case.Phase)' timeout omitted its fixed classification '$($case.Code)'."
      Assert-UpgradeFixture (!$failureText.Contains($env:REMOTEASSIST_UPGRADE_TEST_TIMEOUT_SECRET) -and !$failureText.Contains("stdout diagnostic") -and !$failureText.Contains("stderr diagnostic")) "The '$($case.Phase)' timeout exposed Docker stdout or stderr diagnostics."
      Assert-UpgradeFixture ($failureText -notmatch '(?i)automatic rollback|\brollback\b|\bcompose down\b') "The '$($case.Phase)' timeout suggested or performed an automatic rollback."
      Assert-UpgradeFixture ($case.Backup -eq (Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf)) "The '$($case.Phase)' timeout did not preserve the expected backup state."
      if ($case.Backup) {
        Assert-UpgradeFixture ((Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "The '$($case.Phase)' timeout left an invalid backup archive."
        if ($case.BackupHint) { Assert-UpgradeFixture ($failureText.Contains($fixtureBackupFile)) "The '$($case.Phase)' timeout omitted the retained backup path." }
      }
      $hungEvent = @($result.Events | Where-Object phase -CEQ $case.Phase)
      Assert-UpgradeFixture ($hungEvent.Count -eq 1 -and $hungEvent[0].pid -gt 0) "The '$($case.Phase)' mock did not record its real child process."
      $hungProcess = Get-Process -Id ([int]$hungEvent[0].pid) -ErrorAction SilentlyContinue
      Assert-UpgradeFixture ($null -eq $hungProcess) "The timed-out '$($case.Phase)' Docker child process $($hungEvent[0].pid) is still running."
      $dockerEvents = @($result.Events | Where-Object { $_.phase -in @("engine", "preflight", "build", "stop", "migrate", "start") })
      foreach ($event in $dockerEvents) {
        $arguments = @($event.arguments | ForEach-Object { [string]$_ })
        Assert-UpgradeFixture ($arguments -notcontains "down" -and $arguments -notcontains "rm") "The '$($case.Phase)' timeout attempted a Compose rollback."
        if ($event.phase -ceq "engine") {
          Assert-UpgradeFixture (($arguments.Count -eq 1) -and $arguments[0] -ceq "info") "The Engine preflight did not query the expected Docker command."
        } elseif ($event.phase -in @("preflight", "build")) {
          $projectIndex = [Array]::IndexOf($arguments, "--project-directory")
          $envIndex = [Array]::IndexOf($arguments, "--env-file")
          $composeIndex = [Array]::IndexOf($arguments, "-f")
          $nameIndex = [Array]::IndexOf($arguments, "--project-name")
          Assert-UpgradeFixture ($projectIndex -ge 0 -and $projectIndex + 1 -lt $arguments.Count -and $arguments[$projectIndex + 1] -ceq $expectedProjectDirectory) "$($event.phase) lost its Compose project directory."
          Assert-UpgradeFixture ($envIndex -ge 0 -and $envIndex + 1 -lt $arguments.Count -and $arguments[$envIndex + 1] -ceq $expectedEnvFile) "$($event.phase) lost its selected EnvFile."
          Assert-UpgradeFixture ($composeIndex -ge 0 -and $composeIndex + 1 -lt $arguments.Count -and $arguments[$composeIndex + 1] -ceq $expectedComposeFile) "$($event.phase) lost its selected ComposeFile."
          Assert-UpgradeFixture ($nameIndex -ge 0 -and $nameIndex + 1 -lt $arguments.Count -and $arguments[$nameIndex + 1] -ceq "timeout-fixture") "$($event.phase) lost its selected Compose project name."
        }
      }
      foreach ($scriptEvent in @($result.Events | Where-Object phase -in @("verify", "backup"))) {
        Assert-UpgradeFixture ($scriptEvent.envFile -ceq $expectedEnvFile -and $scriptEvent.composeFile -ceq $expectedComposeFile -and $scriptEvent.projectName -ceq "timeout-fixture") "$($scriptEvent.phase) lost a selected deployment path or Compose project name."
      }
      Write-Host ("PASS {0} Docker command is bounded, redacted and fail-fast ({1:N2}s)" -f $case.Phase, $clock.Elapsed.TotalSeconds)
    }
    return
  }
  $planUrl = "https://health.synthetic.invalid/healthz"
  $plan = Invoke-UpgradeFixture -HealthTimeoutSeconds 47 -HealthCheckUrl $planUrl -Plan
  Assert-UpgradeFixture ($null -eq $plan.Failure) "Read-only upgrade plan failed unexpectedly: $($plan.Failure.Exception.Message)"
  $planText = [string]::Join("`n", [string[]]$plan.Output)
  Assert-UpgradeFixture ($planText -match '(?i)PLAN ONLY' -and $planText -match '(?i)no upgrade actions have been executed') "The plan did not clearly state that it is plan-only and executed no upgrade actions."
  Assert-UpgradeFixture ($planText.Contains($fixtureBackupFile) -and $planText.Contains("up to 47 seconds") -and $planText.Contains("configured by HealthCheckUrl")) "The plan omitted its selected backup path, health timeout or optional HTTPS health endpoint configuration."
  Assert-UpgradeFixture (!$planText.Contains($planUrl)) "The plan disclosed the configured health-check URL."
  Assert-UpgradeFixture ($planText -match '(?i)active RemoteAssist sessions will be interrupted' -and $planText -match '(?i)clients must create or join a new session') "The plan omitted the signaling session interruption warning."
  Assert-UpgradeFixture ($planText -notmatch [regex]::Escape($syntheticSecret) -and $planText -notmatch '(?i)POSTGRES_PASSWORD\s*=') "The plan exposed a synthetic deployment secret or environment value."
  $planStages = @(
    "1. Validate the selected deployment configuration.",
    "2. Create and verify a PostgreSQL backup at the target above.",
    "3. Check PostgreSQL migration and runtime roles",
    "4. Build the signaling image.",
    "5. Stop signaling;",
    "6. Apply database migrations.",
    "7. Start services and wait for Compose health checks (up to 47 seconds).",
    "8. Check the external HTTPS /healthz endpoint configured by HealthCheckUrl."
  )
  $lastStageIndex = -1
  foreach ($stage in $planStages) {
    $stageIndex = $planText.IndexOf($stage, $lastStageIndex + 1, [StringComparison]::OrdinalIgnoreCase)
    Assert-UpgradeFixture ($stageIndex -gt $lastStageIndex) "The plan omitted or misordered stage '$stage'."
    $lastStageIndex = $stageIndex
  }
  Assert-UpgradeFixture ($plan.Events.Count -eq 0) "The plan invoked a verifier, Docker operation or health endpoint request."
  Assert-UpgradeFixture (!(Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf)) "The plan created a backup file."
  Write-Host "PASS -Plan lists ordered upgrade actions without reading secrets or changing state"
  if ($PlanOnly) { return }

  $success = Invoke-UpgradeFixture
  Assert-UpgradeFixture ($null -eq $success.Failure) "A successful mocked upgrade failed: $($success.Failure.Exception.Message)"
  $actualPhases = Get-UpgradeFixturePhases $success.Events
  $expectedPhases = @("verify", "engine", "backup", "preflight", "build", "stop", "migrate", "start")
  Assert-UpgradeFixture (($actualPhases -join ",") -ceq ($expectedPhases -join ",")) "Upgrade phases ran out of order. Expected '$($expectedPhases -join ',')'; got '$($actualPhases -join ',')'."
  Assert-UpgradeSessionWarning $success.Events $true "Successful upgrade"
  Assert-UpgradeFixture (@($success.Events | Where-Object phase -CEQ "health").Count -eq 0) "Upgrade unexpectedly probed an HTTPS endpoint when -HealthCheckUrl was omitted."
  Assert-UpgradeFixture ((Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf) -and (Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "The successful upgrade did not produce a verified mock backup."
  foreach ($phase in @("verify", "backup")) {
    $event = @($success.Events | Where-Object phase -CEQ $phase)[0]
    Assert-UpgradeFixture ($event.envFile -ceq $expectedEnvFile -and $event.composeFile -ceq $expectedComposeFile) "$phase did not receive the same resolved custom EnvFile and ComposeFile."
  }
  $composeEvents = @($success.Events | Where-Object { $_.phase -in @("preflight", "build", "stop", "migrate", "start") })
  foreach ($event in $composeEvents) {
    $arguments = @($event.arguments | ForEach-Object { [string]$_ })
    $projectIndex = [Array]::IndexOf($arguments, "--project-directory")
    $envIndex = [Array]::IndexOf($arguments, "--env-file")
    $composeIndex = [Array]::IndexOf($arguments, "-f")
    Assert-UpgradeFixture ($projectIndex -ge 0 -and $projectIndex + 1 -lt $arguments.Count -and $arguments[$projectIndex + 1] -ceq $expectedProjectDirectory) "$($event.phase) did not select the expected Compose project directory."
    Assert-UpgradeFixture ($envIndex -ge 0 -and $envIndex + 1 -lt $arguments.Count -and $arguments[$envIndex + 1] -ceq $expectedEnvFile) "$($event.phase) did not reuse the verified env path."
    Assert-UpgradeFixture ($composeIndex -ge 0 -and $composeIndex + 1 -lt $arguments.Count -and $arguments[$composeIndex + 1] -ceq $expectedComposeFile) "$($event.phase) did not reuse the verified Compose path."
    Assert-UpgradeFixture ($arguments -notcontains "down" -and $arguments -notcontains "rm") "$($event.phase) attempted a destructive Compose rollback."
    $waitTimeoutIndex = [Array]::IndexOf([object[]]$arguments, "--wait-timeout")
    if ($event.phase -ceq "start") {
      Assert-UpgradeFixture (@($arguments | Where-Object { $_ -ceq "--wait-timeout" }).Count -eq 1 -and $waitTimeoutIndex -ge 0 -and $waitTimeoutIndex + 1 -lt $arguments.Count -and $arguments[$waitTimeoutIndex + 1] -ceq "60") "The default upgrade startup did not apply a 60-second Compose health wait."
    } else {
      Assert-UpgradeFixture ($waitTimeoutIndex -eq -1) "$($event.phase) unexpectedly received a Compose health wait timeout."
    }
    if ($event.phase -ceq "preflight") {
      $preflightScript = [string]$arguments[-1]
      Assert-UpgradeFixture (($arguments -contains "exec") -and ($arguments -contains "-T") -and ($arguments -contains "postgres") -and ($arguments -contains "sh") -and ($arguments -contains "-c")) "Role preflight did not execute a non-interactive command in the selected PostgreSQL container."
      Assert-UpgradeFixture ($preflightScript -match "(?i)\bpsql\b" -and $preflightScript -match "(?i)\bpg_roles\b" -and $preflightScript -match "remoteassist_roles_ready" -and $preflightScript -match "remoteassist_roles_missing") "Role preflight did not use the established fixed status tokens and PostgreSQL role query. Actual script: $preflightScript"
      Assert-UpgradeFixture ($preflightScript -match "MIGRATION_DB_USER" -and $preflightScript -match "SIGNALING_DB_USER") "Role preflight did not verify both the migration and runtime roles."
      Assert-UpgradeFixture ($preflightScript -match "PGCONNECT_TIMEOUT" -and $preflightScript -match "statement_timeout" -and $preflightScript -match "default_transaction_read_only=on") "Role preflight omitted bounded, read-only query settings."
      Assert-UpgradeFixture ($preflightScript -match "probe_role" -and $preflightScript -match "MIGRATION_DB_PASSWORD" -and $preflightScript -match "SIGNALING_DB_PASSWORD" -and $preflightScript -match "SELECT 1") "Role preflight omitted a migration/runtime credential login probe."
      Assert-UpgradeFixture ($preflightScript -notmatch "10-remoteassist-roles\.sh|upgrade-postgres-roles|\bcreatedb\b") "Role preflight invoked a role provisioning or database creation script."
      Assert-UpgradeFixture ($preflightScript -notmatch "(?i)\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|CALL)\b") "Role preflight included a database mutation statement."
    }
  }
  $customTimeoutSuccess = Invoke-UpgradeFixture -HealthTimeoutSeconds 37
  Assert-UpgradeFixture ($null -eq $customTimeoutSuccess.Failure) "A custom bounded upgrade health wait failed: $($customTimeoutSuccess.Failure.Exception.Message)"
  $customTimeoutStart = @($customTimeoutSuccess.Events | Where-Object phase -CEQ "start")
  Assert-UpgradeFixture ($customTimeoutStart.Count -eq 1) "The custom health timeout did not reach exactly one upgrade startup stage."
  $customTimeoutArguments = @($customTimeoutStart[0].arguments | ForEach-Object { [string]$_ })
  $customTimeoutIndex = [Array]::IndexOf([object[]]$customTimeoutArguments, "--wait-timeout")
  Assert-UpgradeFixture (@($customTimeoutArguments | Where-Object { $_ -ceq "--wait-timeout" }).Count -eq 1 -and $customTimeoutIndex -ge 0 -and $customTimeoutIndex + 1 -lt $customTimeoutArguments.Count -and $customTimeoutArguments[$customTimeoutIndex + 1] -ceq "37") "The custom 37-second health timeout was not applied exactly once to upgrade startup."
  Write-Host "PASS default and custom health wait limits apply only to the final Compose startup stage"

  foreach ($invalidTimeout in @(0, 301)) {
    if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
    $invalidTimeoutResult = Invoke-UpgradeFixture -HealthTimeoutSeconds $invalidTimeout
    Assert-UpgradeFixture ($null -ne $invalidTimeoutResult.Failure) "The out-of-range health timeout '$invalidTimeout' was accepted."
    Assert-UpgradeFixture ($invalidTimeoutResult.Events.Count -eq 0) "An out-of-range health timeout '$invalidTimeout' reached Docker or a preflight script."
    Assert-UpgradeFixture (!(Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf)) "An out-of-range health timeout '$invalidTimeout' created a backup before rejection."
  }
  Write-Host "PASS health timeout values outside 1-300 seconds fail before backup or Docker"
  $successText = [string]::Join("`n", [string[]]$success.Output) + [System.IO.File]::ReadAllText($fixtureLog)
  Assert-UpgradeFixture (!$successText.Contains($syntheticSecret)) "Successful upgrade output or logs exposed the synthetic deployment secret."
  Write-Host "PASS custom deployment paths stay consistent through ordered validation, backup, role preflight, build, stop, migration and health-gated start"

  foreach ($invalidHealthUrl in @("http://health.synthetic.invalid/healthz", "https://health.synthetic.invalid/healthz?token=synthetic")) {
    if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
    $invalidHealth = Invoke-UpgradeFixture -HealthCheckUrl $invalidHealthUrl
    Assert-UpgradeFixture ($null -ne $invalidHealth.Failure) "Invalid health URL '$invalidHealthUrl' was accepted."
    Assert-UpgradeFixture ($invalidHealth.Events.Count -eq 0) "Invalid health URL reached validation, backup, or Docker before rejection."
    Assert-UpgradeFixture (!(Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf)) "Invalid health URL created a backup before rejection."
    $invalidHealthText = [string]$invalidHealth.Failure.Exception.Message + [string]::Join("`n", [string[]]$invalidHealth.Output)
    Assert-UpgradeFixture (!$invalidHealthText.Contains($invalidHealthUrl) -and !$invalidHealthText.Contains($syntheticSecret)) "Invalid health URL diagnostics leaked the URL or a synthetic secret."
  }
  Write-Host "PASS invalid HTTPS health URLs are rejected before backup or Docker side effects"

  $healthUrl = "https://health.synthetic.invalid/healthz"
  $healthSuccess = Invoke-UpgradeFixture -HealthCheckUrl $healthUrl
  Assert-UpgradeFixture ($null -eq $healthSuccess.Failure) "Upgrade with a successful HTTPS health endpoint failed: $($healthSuccess.Failure.Exception.Message)"
  $healthSuccessPhases = Get-UpgradeFixturePhases $healthSuccess.Events
  Assert-UpgradeFixture (($healthSuccessPhases -join ",") -ceq "verify,engine,backup,preflight,build,stop,migrate,start,health") "The external endpoint was not checked exactly after the final Compose startup phase."
  $healthEvent = @($healthSuccess.Events | Where-Object phase -CEQ "health")
  Assert-UpgradeFixture ($healthEvent.Count -eq 1 -and $healthEvent[0].method -ceq "GET" -and $healthEvent[0].url -ceq $healthUrl) "Upgrade did not make exactly one anonymous HTTPS health GET."
  Assert-UpgradeFixture ($healthEvent[0].allowAutoRedirect -ceq "False" -and $healthEvent[0].useDefaultCredentials -ceq "False" -and $healthEvent[0].credentialsNull -ceq "True" -and $healthEvent[0].authorizationPresent -ceq "False") "The endpoint check followed redirects or sent credentials."
  $healthSuccessText = [string]::Join("`n", [string[]]$healthSuccess.Output)
  Assert-UpgradeFixture ($healthSuccessText -match "External HTTPS /healthz verification passed" -and !$healthSuccessText.Contains($healthUrl) -and !$healthSuccessText.Contains($syntheticSecret)) "Successful endpoint output omitted confirmation or disclosed endpoint/secret data."
  Assert-UpgradeFixture ((Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf) -and (Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "Successful endpoint verification did not retain the verified database backup."
  Write-Host "PASS optional anonymous HTTPS endpoint is checked once after upgrade startup and backup is retained"

  foreach ($failureCase in @(@{ Name = "unhealthy response"; Failure = ""; Status = "503" }, @{ Name = "timeout"; Failure = "timeout"; Status = "200" })) {
    if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
    $failedHealth = Invoke-UpgradeFixture -HealthCheckUrl $healthUrl -HealthFailure $failureCase.Failure -HealthStatus $failureCase.Status
    Assert-UpgradeFixture ($null -ne $failedHealth.Failure) "Upgrade accepted endpoint $($failureCase.Name)."
    $failedHealthPhases = Get-UpgradeFixturePhases $failedHealth.Events
    Assert-UpgradeFixture (($failedHealthPhases -join ",") -ceq "verify,engine,backup,preflight,build,stop,migrate,start,health") "Endpoint $($failureCase.Name) did not fail after startup or issued follow-up operations."
    Assert-UpgradeFixture ((Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf) -and (Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "Endpoint $($failureCase.Name) failure did not retain the verified backup."
    $failedHealthText = [string]::Join("`n", [string[]]$failedHealth.Output) + [string]$failedHealth.Failure.Exception.Message
    Assert-UpgradeFixture ($failedHealthText -match "External HTTPS /healthz verification failed" -and $failedHealthText -match "does not automatically stop or roll back services") "Endpoint $($failureCase.Name) lacked partial-start/no-rollback guidance."
    Assert-UpgradeFixture (!$failedHealthText.Contains($healthUrl) -and !$failedHealthText.Contains($syntheticSecret) -and $failedHealthText -notmatch '(?i)upgrade completed|health checks passed') "Endpoint $($failureCase.Name) output claimed success or leaked endpoint/secret data."
    foreach ($event in @($failedHealth.Events | Where-Object { $_.phase -in @("preflight", "build", "stop", "migrate", "start") })) {
      $arguments = @($event.arguments | ForEach-Object { [string]$_ })
      Assert-UpgradeFixture ($arguments -notcontains "down" -and $arguments -notcontains "rm") "Endpoint $($failureCase.Name) failure attempted a destructive rollback."
    }
    Assert-UpgradeFixture (@($failedHealth.Events | Where-Object phase -CEQ "stop").Count -eq 1) "Endpoint $($failureCase.Name) failure issued an extra stop after the health check."
    Write-Host "PASS endpoint $($failureCase.Name) fails after upgrade without rollback and retains the verified backup"
  }

  if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
  $blockedHealthClock = [System.Diagnostics.Stopwatch]::StartNew()
  $blockedHealth = Invoke-UpgradeFixture -HealthCheckUrl $healthUrl -HealthFailure "hang"
  $blockedHealthClock.Stop()
  Assert-UpgradeFixture ($null -ne $blockedHealth.Failure) "Upgrade accepted an HTTPS worker that never returned."
  Assert-UpgradeFixture ($blockedHealthClock.Elapsed.TotalSeconds -lt 10) "A blocked HTTPS worker exceeded the eight-second hard endpoint deadline plus cleanup margin (elapsed=$([math]::Round($blockedHealthClock.Elapsed.TotalSeconds, 2))s)."
  $blockedHealthPhases = Get-UpgradeFixturePhases $blockedHealth.Events
  Assert-UpgradeFixture (($blockedHealthPhases -join ",") -ceq "verify,engine,backup,preflight,build,stop,migrate,start,health") "A blocked HTTPS worker did not remain the final upgrade action."
  Assert-UpgradeFixture ((Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf) -and (Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "A blocked HTTPS probe did not retain the verified backup."
  $blockedHealthText = [string]::Join("`n", [string[]]$blockedHealth.Output) + [string]$blockedHealth.Failure.Exception.Message
  Assert-UpgradeFixture ($blockedHealthText -match "External HTTPS /healthz verification failed" -and $blockedHealthText -match "does not automatically stop or roll back services") "A blocked HTTPS probe lacked safe no-rollback guidance."
  Assert-UpgradeFixture (!$blockedHealthText.Contains($healthUrl) -and !$blockedHealthText.Contains($syntheticSecret)) "A blocked HTTPS probe exposed its endpoint URL or a synthetic secret."
  Assert-UpgradeFixture (@($blockedHealth.Events | Where-Object phase -CEQ "stop").Count -eq 1) "A blocked HTTPS probe caused an extra stop after the probe."
  Write-Host ("PASS blocked HTTPS worker is terminated within the hard deadline without rollback; backup retained ({0:N2}s)" -f $blockedHealthClock.Elapsed.TotalSeconds)

  $preflightExpectations = @(
    @{ Name = "missing roles"; Result = "remoteassist_roles_missing"; Hint = "existing-volume upgrade procedure" },
    @{ Name = "invalid migration credentials"; Result = "remoteassist_migration_credentials_invalid"; Hint = "MIGRATION_DB_USER" },
    @{ Name = "invalid runtime credentials"; Result = "remoteassist_runtime_credentials_invalid"; Hint = "SIGNALING_DB_USER" },
    @{ Name = "role probe unavailable"; Result = "remoteassist_preflight_unavailable"; Hint = "preflight" },
    @{ Name = "unexpected role status"; Result = "synthetic_unrecognized_status"; Hint = "preflight" }
  )
  foreach ($case in $preflightExpectations) {
    $preflightFailure = Invoke-UpgradeFixture -PreflightResult $case.Result
    Assert-UpgradeFixture ($null -ne $preflightFailure.Failure) "The wrapper accepted the '$($case.Name)' role preflight result."
    $preflightPhases = Get-UpgradeFixturePhases $preflightFailure.Events
    Assert-UpgradeFixture (($preflightPhases -join ",") -ceq "verify,engine,backup,preflight") "The '$($case.Name)' result reached build, stop, migration, or startup."
    Assert-UpgradeSessionWarning $preflightFailure.Events $false "The '$($case.Name)' role-preflight failure"
    $failureText = [string]::Join("`n", [string[]]$preflightFailure.Output) + [string]$preflightFailure.Failure.Exception.Message
    Assert-UpgradeFixture ($failureText -match $case.Hint) "The '$($case.Name)' diagnostic omitted its expected recovery classification."
    Assert-UpgradeFixture (!$failureText.Contains($syntheticSecret) -and ![System.IO.File]::ReadAllText($fixtureLog).Contains($syntheticSecret)) "The '$($case.Name)' preflight exposed a synthetic database credential."
    $preflightScript = [string](@($preflightFailure.Events | Where-Object phase -CEQ "preflight")[0].arguments[-1])
    Assert-UpgradeFixture ($preflightScript -notmatch "(?i)\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|CALL)\b") "The '$($case.Name)' preflight contained database changes."
    Write-Host "PASS '$($case.Name)' fails before build or service changes with redacted recovery guidance"
  }
  $exceptionalPreflight = Invoke-UpgradeFixture -FailPhase "preflight"
  Assert-UpgradeFixture ($null -ne $exceptionalPreflight.Failure) "The wrapper accepted a role-preflight command failure."
  Assert-UpgradeFixture ((Get-UpgradeFixturePhases $exceptionalPreflight.Events) -join "," -ceq "verify,engine,backup,preflight") "A failed role-preflight command reached a later upgrade phase."
  Assert-UpgradeSessionWarning $exceptionalPreflight.Events $false "Exceptional role-preflight failure"
  $exceptionText = [string]::Join("`n", [string[]]$exceptionalPreflight.Output) + [string]$exceptionalPreflight.Failure.Exception.Message
  Assert-UpgradeFixture ($exceptionText -match "preflight|role.*check|inspection") "The role-preflight command failure omitted recovery guidance."
  Assert-UpgradeFixture (!$exceptionText.Contains("synthetic role probe failed") -and !$exceptionText.Contains($syntheticSecret)) "The role-preflight command failure exposed raw diagnostics or credentials."
  Write-Host "PASS exceptional role-preflight failure is redacted and stops before build or service changes"

  $failureExpectations = @(
    @{ Phase = "verify"; Through = "verify"; Hint = "No backup or service changes were attempted" },
    @{ Phase = "backup"; Through = "verify,engine,backup"; Hint = "Signaling was not stopped" },
    @{ Phase = "build"; Through = "verify,engine,backup,preflight,build"; Hint = "The deployment was not stopped" },
    @{ Phase = "stop"; Through = "verify,engine,backup,preflight,build,stop"; Hint = "Do not run migrations yet" },
    @{ Phase = "migrate"; Through = "verify,engine,backup,preflight,build,stop,migrate"; Hint = "No automatic rollback was attempted" },
    @{ Phase = "start"; Through = "verify,engine,backup,preflight,build,stop,migrate,start"; Hint = "does not automatically stop or roll back services" }
  )
  foreach ($case in $failureExpectations) {
    if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
    $failureResult = Invoke-UpgradeFixture -FailPhase $case.Phase
    Assert-UpgradeFixture ($null -ne $failureResult.Failure) "The wrapper accepted a failing '$($case.Phase)' phase."
    $failedPhases = Get-UpgradeFixturePhases $failureResult.Events
    Assert-UpgradeFixture (($failedPhases -join ",") -ceq $case.Through) "The wrapper did not fail fast at '$($case.Phase)'. Expected '$($case.Through)'; got '$($failedPhases -join ',')'."
    if ($case.Phase -in @("verify", "backup", "build")) {
      Assert-UpgradeSessionWarning $failureResult.Events $false "The '$($case.Phase)' failure"
    } elseif ($case.Phase -ceq "stop") {
      Assert-UpgradeSessionWarning $failureResult.Events $true "The failed stop stage"
    }
    $failureText = [string]::Join("`n", [string[]]$failureResult.Output) + [string]$failureResult.Failure.Exception.Message
    Assert-UpgradeFixture ($failureText.Contains($case.Hint)) "The '$($case.Phase)' failure omitted its recovery guidance."
    Assert-UpgradeFixture (!$failureText.Contains($syntheticSecret) -and ![System.IO.File]::ReadAllText($fixtureLog).Contains($syntheticSecret)) "The '$($case.Phase)' failure exposed the synthetic deployment secret."
    if ($case.Phase -ceq "start") {
      Assert-UpgradeFixture ((Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf) -and (Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "A failed final startup did not retain the verified backup."
      Assert-UpgradeFixture ($failureText -match '(?i)may already be running|partially started|partial startup' -and $failureText -match '(?i)no automatic rollback|does not automatically stop or roll back') "A failed final startup omitted partial-start and no-rollback guidance."
      Assert-UpgradeFixture ($failureText -notmatch '(?i)upgrade completed|health checks passed') "A failed final startup claimed the deployment was healthy."
    }
    Write-Host "PASS '$($case.Phase)' failure stops subsequent upgrade phases and gives a redacted recovery hint"
  }
} finally {
  foreach ($name in $environmentNames) {
    if ($null -eq $previousEnvironment[$name]) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
    else { [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process") }
  }
  $global:LASTEXITCODE = $previousLastExitCode
  if ($oldDockerFunction) { Set-Item -LiteralPath Function:\docker -Value $oldDockerFunction.ScriptBlock }
  else { Remove-Item -LiteralPath Function:\docker -ErrorAction SilentlyContinue }
  if ($oldWarningFunction) { Set-Item -LiteralPath Function:\Write-Warning -Value $oldWarningFunction.ScriptBlock }
  else { Remove-Item -LiteralPath Function:\Write-Warning -ErrorAction SilentlyContinue }
  if ($oldHealthWorkerFunction) { Set-Item -LiteralPath Function:\Get-HealthEndpointWorkerPath -Value $oldHealthWorkerFunction.ScriptBlock }
  else { Remove-Item -LiteralPath Function:\Get-HealthEndpointWorkerPath -ErrorAction SilentlyContinue }
  $temporaryRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-upgrade-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
