$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$upgradeSource = Join-Path $PSScriptRoot "upgrade-self-hosted.ps1"
if (!(Test-Path -LiteralPath $upgradeSource -PathType Leaf)) { throw "The self-hosted upgrade entry point is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-upgrade-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureDeployment = Join-Path $fixtureRoot "deploy\operator config"
$fixtureLog = Join-Path $fixtureRoot "upgrade-events.jsonl"
$fixtureUpgrade = Join-Path $fixtureScripts "upgrade-self-hosted.ps1"
$fixtureEnvFile = Join-Path $fixtureDeployment "operator.env"
$fixtureComposeFile = Join-Path $fixtureDeployment "compose override.yml"
$fixtureBackupFile = Join-Path $fixtureRoot "backup output\pre-upgrade.dump"
$mockDockerScript = Join-Path $fixtureBin "docker-mock.ps1"
$mockDockerCommand = Join-Path $fixtureBin "docker.cmd"
$relativeEnvFile = "deploy\operator config\operator.env"
$relativeComposeFile = "deploy\operator config\compose override.yml"
$secretBytes = New-Object byte[] 32
$randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $randomGenerator.GetBytes($secretBytes) } finally { $randomGenerator.Dispose() }
$syntheticSecret = ([BitConverter]::ToString($secretBytes)).Replace("-", "").ToLowerInvariant()
$environmentNames = @("REMOTEASSIST_UPGRADE_TEST_LOG", "REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE", "PATH")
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

function Invoke-UpgradeFixture([string]$FailPhase = "") {
  [System.IO.File]::WriteAllText($fixtureLog, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE = $FailPhase
  $global:LASTEXITCODE = 0
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureUpgrade -EnvFile $relativeEnvFile -ComposeFile $relativeComposeFile -BackupPath $fixtureBackupFile *>&1)
  } catch { $failure = $_ }
  return @{ Failure = $failure; Output = $output; Events = @(Read-UpgradeFixtureEvents $fixtureLog) }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureBin, $fixtureDeployment, (Split-Path -Parent $fixtureBackupFile) -Force | Out-Null
  Copy-Item -LiteralPath $upgradeSource -Destination $fixtureUpgrade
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

  $windowsPowerShell = (Get-Command powershell.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $mockDockerProgram = @'
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)
$ErrorActionPreference = "Stop"
$phase = if ($Arguments -contains "build" -and $Arguments -contains "signaling") { "build" }
  elseif ($Arguments -contains "stop" -and $Arguments -contains "signaling") { "stop" }
  elseif ($Arguments -contains "run" -and $Arguments -contains "signaling-migrate") { "migrate" }
  elseif ($Arguments -contains "up" -and $Arguments -contains "--wait") { "start" }
  else { "unknown" }
$record = [ordered]@{ phase = $phase; arguments = @($Arguments) }
$line = ConvertTo-Json -InputObject $record -Compress -Depth 5
[System.IO.File]::AppendAllText($env:REMOTEASSIST_UPGRADE_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
if ($env:REMOTEASSIST_UPGRADE_TEST_FAIL_PHASE -ceq $phase) { exit 19 }
exit 0
'@
  [System.IO.File]::WriteAllText($mockDockerScript, $mockDockerProgram, [System.Text.UTF8Encoding]::new($false))
  $mockDockerBatch = @(
    "@echo off",
    "`"$windowsPowerShell`" -NoLogo -NoProfile -NonInteractive -File `"%~dp0docker-mock.ps1`" %*",
    "exit /b %ERRORLEVEL%"
  )
  [System.IO.File]::WriteAllLines($mockDockerCommand, $mockDockerBatch, [System.Text.Encoding]::ASCII)
  # Do not allow the production wrapper to resolve a host-installed Docker CLI.
  # The selected PATH contains only this fixture's harmless docker.cmd shim.
  $env:PATH = $fixtureBin

  $expectedEnvFile = [System.IO.Path]::GetFullPath($fixtureEnvFile)
  $expectedComposeFile = [System.IO.Path]::GetFullPath($fixtureComposeFile)
  $expectedProjectDirectory = [System.IO.Path]::GetFullPath((Join-Path $fixtureRoot "deploy"))
  $success = Invoke-UpgradeFixture
  Assert-UpgradeFixture ($null -eq $success.Failure) "A successful mocked upgrade failed: $($success.Failure.Exception.Message)"
  $actualPhases = @($success.Events | ForEach-Object { [string]$_.phase })
  $expectedPhases = @("verify", "backup", "build", "stop", "migrate", "start")
  Assert-UpgradeFixture (($actualPhases -join ",") -ceq ($expectedPhases -join ",")) "Upgrade phases ran out of order. Expected '$($expectedPhases -join ',')'; got '$($actualPhases -join ',')'."
  Assert-UpgradeFixture ((Test-Path -LiteralPath $fixtureBackupFile -PathType Leaf) -and (Get-Item -LiteralPath $fixtureBackupFile).Length -ge 5) "The successful upgrade did not produce a verified mock backup."
  foreach ($phase in @("verify", "backup")) {
    $event = @($success.Events | Where-Object phase -CEQ $phase)[0]
    Assert-UpgradeFixture ($event.envFile -ceq $expectedEnvFile -and $event.composeFile -ceq $expectedComposeFile) "$phase did not receive the same resolved custom EnvFile and ComposeFile."
  }
  $composeEvents = @($success.Events | Where-Object { $_.phase -in @("build", "stop", "migrate", "start") })
  foreach ($event in $composeEvents) {
    $arguments = @($event.arguments | ForEach-Object { [string]$_ })
    $projectIndex = [Array]::IndexOf($arguments, "--project-directory")
    $envIndex = [Array]::IndexOf($arguments, "--env-file")
    $composeIndex = [Array]::IndexOf($arguments, "-f")
    Assert-UpgradeFixture ($projectIndex -ge 0 -and $projectIndex + 1 -lt $arguments.Count -and $arguments[$projectIndex + 1] -ceq $expectedProjectDirectory) "$($event.phase) did not select the expected Compose project directory."
    Assert-UpgradeFixture ($envIndex -ge 0 -and $envIndex + 1 -lt $arguments.Count -and $arguments[$envIndex + 1] -ceq $expectedEnvFile) "$($event.phase) did not reuse the verified env path."
    Assert-UpgradeFixture ($composeIndex -ge 0 -and $composeIndex + 1 -lt $arguments.Count -and $arguments[$composeIndex + 1] -ceq $expectedComposeFile) "$($event.phase) did not reuse the verified Compose path."
    Assert-UpgradeFixture ($arguments -notcontains "down" -and $arguments -notcontains "rm") "$($event.phase) attempted a destructive Compose rollback."
  }
  $successText = [string]::Join("`n", [string[]]$success.Output) + [System.IO.File]::ReadAllText($fixtureLog)
  Assert-UpgradeFixture (!$successText.Contains($syntheticSecret)) "Successful upgrade output or logs exposed the synthetic deployment secret."
  Write-Host "PASS custom deployment paths stay consistent through ordered validation, backup, build, stop, migration and health-gated start"

  $failureExpectations = @(
    @{ Phase = "verify"; Through = "verify"; Hint = "No backup or service changes were attempted" },
    @{ Phase = "backup"; Through = "verify,backup"; Hint = "Signaling was not stopped" },
    @{ Phase = "build"; Through = "verify,backup,build"; Hint = "The deployment was not stopped" },
    @{ Phase = "stop"; Through = "verify,backup,build,stop"; Hint = "Do not run migrations yet" },
    @{ Phase = "migrate"; Through = "verify,backup,build,stop,migrate"; Hint = "No automatic rollback was attempted" },
    @{ Phase = "start"; Through = "verify,backup,build,stop,migrate,start"; Hint = "no automatic rollback was attempted" }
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
