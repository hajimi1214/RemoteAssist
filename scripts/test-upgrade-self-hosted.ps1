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
$environmentNames = @("REMOTEASSIST_UPGRADE_TEST_LOG", "REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE", "REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_RESULT", "REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_SECRET", "PATH")
$previousEnvironment = @{}
foreach ($name in $environmentNames) { $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process") }
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-UpgradeFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-UpgradeFixtureEvents([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-UpgradeFixture([string]$FailPhase = "", [string]$PreflightResult = "remoteassist_roles_ready", [int]$HealthTimeoutSeconds = 60) {
  [System.IO.File]::WriteAllText($fixtureLog, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE = $FailPhase
  $env:REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_RESULT = $PreflightResult
  $env:REMOTEASSIST_UPGRADE_TEST_PREFLIGHT_SECRET = $syntheticSecret
  $global:LASTEXITCODE = 0
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureUpgrade -EnvFile $relativeEnvFile -ComposeFile $relativeComposeFile -BackupPath $fixtureBackupFile -HealthTimeoutSeconds $HealthTimeoutSeconds *>&1)
  } catch { $failure = $_ }
  return @{ Failure = $failure; Output = $output; Events = @(Read-UpgradeFixtureEvents $fixtureLog) }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureBin, $fixtureDeployment, (Split-Path -Parent $fixtureBackupFile) -Force | Out-Null
  Copy-Item -LiteralPath $upgradeSource -Destination $fixtureUpgrade
  Copy-Item -LiteralPath $rolePreflightSource -Destination (Join-Path $fixtureScripts "postgres-role-preflight.ps1")
  [System.IO.File]::WriteAllText($fixtureEnvFile, "POSTGRES_PASSWORD=$syntheticSecret`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($fixtureComposeFile, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($fixtureLog, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_UPGRADE_TEST_LOG = $fixtureLog

  $mockVerifier = @'
param([string]$EnvFile = "", [string]$ComposeFile = "")
$line = ConvertTo-Json -InputObject ([ordered]@{ phase = "verify"; envFile = $EnvFile; composeFile = $ComposeFile }) -Compress -Depth 4
[System.IO.File]::AppendAllText($env:REMOTEASSIST_UPGRADE_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
if ($env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE -ceq "verify") { throw "synthetic verifier failure" }
'@
  $mockBackup = @'
param([string]$Output = "", [string]$EnvFile = "", [string]$ComposeFile = "")
$line = ConvertTo-Json -InputObject ([ordered]@{ phase = "backup"; output = $Output; envFile = $EnvFile; composeFile = $ComposeFile }) -Compress -Depth 4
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
)

type event struct {
	Phase     string   `json:"phase"`
	Arguments []string `json:"arguments"`
}

func main() {
	args := os.Args[1:]
	joined := "\n" + strings.Join(args, "\n") + "\n"
	phase := "unknown"
	switch {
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
	if err := json.NewEncoder(file).Encode(event{Phase: phase, Arguments: args}); err != nil { file.Close(); os.Exit(74) }
	if err := file.Close(); err != nil { os.Exit(74) }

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
  $success = Invoke-UpgradeFixture
  Assert-UpgradeFixture ($null -eq $success.Failure) "A successful mocked upgrade failed: $($success.Failure.Exception.Message)"
  $actualPhases = @($success.Events | ForEach-Object { [string]$_.phase })
  $expectedPhases = @("verify", "backup", "preflight", "build", "stop", "migrate", "start")
  Assert-UpgradeFixture (($actualPhases -join ",") -ceq ($expectedPhases -join ",")) "Upgrade phases ran out of order. Expected '$($expectedPhases -join ',')'; got '$($actualPhases -join ',')'."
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
    $preflightPhases = @($preflightFailure.Events | ForEach-Object { [string]$_.phase })
    Assert-UpgradeFixture (($preflightPhases -join ",") -ceq "verify,backup,preflight") "The '$($case.Name)' result reached build, stop, migration, or startup."
    $failureText = [string]::Join("`n", [string[]]$preflightFailure.Output) + [string]$preflightFailure.Failure.Exception.Message
    Assert-UpgradeFixture ($failureText -match $case.Hint) "The '$($case.Name)' diagnostic omitted its expected recovery classification."
    Assert-UpgradeFixture (!$failureText.Contains($syntheticSecret) -and ![System.IO.File]::ReadAllText($fixtureLog).Contains($syntheticSecret)) "The '$($case.Name)' preflight exposed a synthetic database credential."
    $preflightScript = [string](@($preflightFailure.Events | Where-Object phase -CEQ "preflight")[0].arguments[-1])
    Assert-UpgradeFixture ($preflightScript -notmatch "(?i)\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|CALL)\b") "The '$($case.Name)' preflight contained database changes."
    Write-Host "PASS '$($case.Name)' fails before build or service changes with redacted recovery guidance"
  }
  $exceptionalPreflight = Invoke-UpgradeFixture -FailPhase "preflight"
  Assert-UpgradeFixture ($null -ne $exceptionalPreflight.Failure) "The wrapper accepted a role-preflight command failure."
  Assert-UpgradeFixture ((@($exceptionalPreflight.Events | ForEach-Object { [string]$_.phase }) -join ",") -ceq "verify,backup,preflight") "A failed role-preflight command reached a later upgrade phase."
  $exceptionText = [string]::Join("`n", [string[]]$exceptionalPreflight.Output) + [string]$exceptionalPreflight.Failure.Exception.Message
  Assert-UpgradeFixture ($exceptionText -match "preflight|role.*check|inspection") "The role-preflight command failure omitted recovery guidance."
  Assert-UpgradeFixture (!$exceptionText.Contains("synthetic role probe failed") -and !$exceptionText.Contains($syntheticSecret)) "The role-preflight command failure exposed raw diagnostics or credentials."
  Write-Host "PASS exceptional role-preflight failure is redacted and stops before build or service changes"

  $failureExpectations = @(
    @{ Phase = "verify"; Through = "verify"; Hint = "No backup or service changes were attempted" },
    @{ Phase = "backup"; Through = "verify,backup"; Hint = "Signaling was not stopped" },
    @{ Phase = "build"; Through = "verify,backup,preflight,build"; Hint = "The deployment was not stopped" },
    @{ Phase = "stop"; Through = "verify,backup,preflight,build,stop"; Hint = "Do not run migrations yet" },
    @{ Phase = "migrate"; Through = "verify,backup,preflight,build,stop,migrate"; Hint = "No automatic rollback was attempted" },
    @{ Phase = "start"; Through = "verify,backup,preflight,build,stop,migrate,start"; Hint = "does not automatically stop or roll back services" }
  )
  foreach ($case in $failureExpectations) {
    if (Test-Path -LiteralPath $fixtureBackupFile) { Remove-Item -LiteralPath $fixtureBackupFile -Force }
    $failureResult = Invoke-UpgradeFixture -FailPhase $case.Phase
    Assert-UpgradeFixture ($null -ne $failureResult.Failure) "The wrapper accepted a failing '$($case.Phase)' phase."
    $failedPhases = @($failureResult.Events | ForEach-Object { [string]$_.phase })
    Assert-UpgradeFixture (($failedPhases -join ",") -ceq $case.Through) "The wrapper did not fail fast at '$($case.Phase)'. Expected '$($case.Through)'; got '$($failedPhases -join ',')'."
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
  $temporaryRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-upgrade-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
