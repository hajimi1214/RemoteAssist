param(
  [switch]$SignalingReplicasOnly,
  [switch]$QueryTimeoutOnly,
  [switch]$OomKilledOnly,
  [switch]$CertificateExpiryOnly,
  [switch]$CertificateWarningOnly,
  [switch]$RestartWarningOnly,
  [switch]$RuntimeStateOnly,
  [switch]$UptimeOnly,
  [switch]$BackupFreshnessOnly
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "status-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The self-hosted status entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-status-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$emptyDockerPath = Join-Path $fixtureRoot "empty-path"
$fixtureScript = Join-Path $fixtureScripts "status-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "calls.jsonl"
$secret = "SYNTHETIC_STATUS_SECRET_9f73c1"
$environmentNames = @(
  "REMOTEASSIST_STATUS_SELF_HOSTED_LOG",
  "REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON",
  "REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_SECRET",
  "REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_SCRIPT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_ARGUMENT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_INCLUDE_UPTIME",
  "REMOTEASSIST_STATUS_SELF_HOSTED_INCLUDE_BACKUP_FRESHNESS",
  "REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_DIRECTORY",
  "REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_MAX_AGE_HOURS",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_STATUS",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_BODY",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_FAILURE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_DEBUG",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HANDLER_SOURCE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_WORKER_PATH",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HELPER_PATH",
  "REMOTEASSIST_STATUS_SELF_HOSTED_JSON",
  "REMOTEASSIST_STATUS_SELF_HOSTED_ENV_FILE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_FILE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_PROJECT_NAME",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HIDE_DOCKER",
  "REMOTEASSIST_STATUS_SELF_HOSTED_DOCKER_PATH",
  "REMOTEASSIST_STATUS_SELF_HOSTED_DOCKER_HANG_PHASE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_QUERY_TIMEOUT_SECONDS"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-StatusFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-StatusFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    if ($_ -like "health-mock:*") {
      $fields = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_.Substring("health-mock:".Length)))).Split([char]9)
      [pscustomobject]@{
        kind = "health"
        method = $fields[0]
        uri = $fields[1]
        allowAutoRedirect = [bool]::Parse($fields[2])
        useDefaultCredentials = [bool]::Parse($fields[3])
        credentialsNull = [bool]::Parse($fields[4])
        authorizationPresent = [bool]::Parse($fields[5])
      }
    } else {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    }
  })
}

function Get-StatusFixtureTranscript($Result) {
  $failure = if ($null -ne $Result.Failure) { $Result.Failure.Exception.Message } else { "" }
  return [string]::Join("`n", [string[]]$Result.Output) + "`n" + $failure
}

function Read-StatusFixtureJson($Result, [string]$CaseName) {
  try {
    return ConvertFrom-Json -InputObject $Result.Stdout -ErrorAction Stop
  } catch {
    throw "$CaseName did not emit a single parseable JSON document. stdout=$($Result.Stdout) stderr=$($Result.Stderr)"
  }
}

function Assert-StatusJsonError($Result, [string]$CaseName, [string]$ExpectedCode) {
  $document = Read-StatusFixtureJson $Result $CaseName
  Assert-StatusFixture ($Result.ExitCode -ne 0 -and $document.status -ceq "ERROR" -and $document.healthy -eq $false) "$CaseName did not return a nonzero sanitized ERROR document. exit=$($Result.ExitCode) stdout=$($Result.Stdout) stderr=$($Result.Stderr)"
  Assert-StatusFixture ($document.error -ceq $ExpectedCode) "$CaseName returned error '$($document.error)' instead of '$ExpectedCode'. stdout=$($Result.Stdout)"
  Assert-StatusFixture ($document.services.Count -eq 0 -and $document.healthEndpoint.status -ceq "not_checked" -and $document.healthEndpoint.diagnostic -ceq "not_checked" -and $document.nextAction.code -and $document.nextAction.operation -and $document.nextAction.message -and $document.nextAction.requiresExplicitUserAction -eq $true) "$CaseName changed the stable error-document shape or omitted the explicit nextAction contract. stdout=$($Result.Stdout)"
  Assert-StatusFixture (!$Result.Transcript.Contains($secret) -and $Result.Transcript -notmatch "raw (engine|compose) diagnostic|validator diagnostic") "$CaseName exposed raw diagnostics or the synthetic secret. transcript=$($Result.Transcript)"
  return $document
}

function Assert-BoundedComposeQueryTimeout([string]$PowerShellExecutable, [string]$ComposeJson) {
  $result = Invoke-StatusFixtureProcess -PowerShellExecutable $PowerShellExecutable -ComposeJson $ComposeJson -UseFakeDockerCli -DockerHangPhase "compose" -QueryTimeoutSeconds 2 -Json -ProcessTimeoutMilliseconds 12000
  # The measured harness includes child PowerShell startup and mock validation before the 2-second Docker query window.
  Assert-StatusFixture (!$result.HarnessTimedOut -and $result.ElapsedMilliseconds -lt 5000) "A stuck Docker Compose status query exceeded its configured bounded deadline. Elapsed=$($result.ElapsedMilliseconds)ms"
  $null = Assert-StatusJsonError $result "hung Compose status JSON" "compose_status_query_timeout"
  $phases = ($result.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join ","
  Assert-StatusFixture ($phases -ceq "verify,engine,status") "A timed out Compose status query continued into another Docker phase. phases=$phases"
  $inspectCalls = @($result.Calls | Where-Object {
    $_.kind -ceq "docker" -and @($_.arguments | ForEach-Object { [string]$_ })[0] -ceq "inspect"
  })
  Assert-StatusFixture ($inspectCalls.Count -eq 0) "A timed out Compose status query still ran Docker inspect."
  $statusCalls = @($result.Calls | Where-Object {
    $_.kind -ceq "docker" -and (@($_.arguments | ForEach-Object { [string]$_ }) -contains "ps")
  })
  Assert-StatusFixture ($statusCalls.Count -eq 1) "The hung Compose case did not make exactly one status query."
  Write-Host ("PASS hung Compose status query returns fixed JSON error and exits within deadline ({0:N2}s)" -f ($result.ElapsedMilliseconds / 1000.0))
}

function Invoke-StatusFixture(
  [int]$VerifyExit = 0,
  [int]$EngineExit = 0,
  [int]$ComposeExit = 0,
  [int]$InspectExit = 0,
  [string]$ComposeJson = "[]",
  [string]$InspectOutput = "",
  [hashtable]$Parameters = @{}
) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT = [string]$EngineExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT = [string]$ComposeExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON = $ComposeJson
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_EXIT = [string]$InspectExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT = $InspectOutput
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureScript @Parameters *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Calls = @(Read-StatusFixtureCalls $logPath)
  }
}

function Invoke-StatusFixtureProcess(
  [string]$PowerShellExecutable,
  [int]$VerifyExit = 0,
  [int]$EngineExit = 0,
  [int]$ComposeExit = 0,
  [int]$InspectExit = 0,
  [string]$ComposeJson = "[]",
  [string]$InspectOutput = "",
  [string]$HealthCheckUrl = "",
  [int]$HealthStatus = 200,
  [string]$HealthBody = '{"status":"ok"}',
  [string]$HealthFailure = "",
  [string]$HealthCertificateExpiresUtc = "",
  [string]$HealthWorkerDiagnostic = "",
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName = "",
  [switch]$HideDockerCli,
  [switch]$UseFakeDockerCli,
  [string]$DockerHangPhase = "",
  [int]$QueryTimeoutSeconds = 0,
  [switch]$Json,
  [switch]$RequireHealthy,
  [switch]$IncludeUptime,
  [switch]$IncludeBackupFreshness,
  [string]$BackupDirectory = "",
  [int]$BackupMaxAgeHours = 24,
  [int]$ProcessTimeoutMilliseconds = 12000
) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $healthWorkerSource = @'
$ErrorActionPreference = "Stop"
$decode = { param([string]$value) [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($value)) }
$logPath = & $decode "__LOG__"
$healthStatus = [int](& $decode "__STATUS__")
$healthBody = & $decode "__BODY__"
$healthFailure = & $decode "__FAILURE__"
$healthCertificateExpiresUtc = & $decode "__CERTIFICATE_EXPIRY__"
$healthWorkerDiagnostic = & $decode "__HEALTH_DIAGNOSTIC__"
$url = [Console]::In.ReadLine()
$fields = @("GET", $url, "False", "False", "True", "False")
$record = "health-mock:" + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($fields -join "`t")))
[System.IO.File]::AppendAllText($logPath, $record + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
if ($healthFailure -ceq "hang") { Start-Sleep -Seconds 60; exit 1 }
if ($healthFailure -in @("tls", "timeout")) {
  if (![string]::IsNullOrWhiteSpace($healthWorkerDiagnostic)) { Write-Output $healthWorkerDiagnostic }
  exit 1
}
if ($healthStatus -eq 200 -and $healthBody -match '"status"\s*:\s*"ok"') {
  Write-Output "healthy"
  if (![string]::IsNullOrWhiteSpace($healthCertificateExpiresUtc)) { Write-Output $healthCertificateExpiresUtc }
  exit 0
}
exit 1
'@
  $healthWorkerSource = $healthWorkerSource.Replace("__LOG__", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($logPath)))
  $healthWorkerSource = $healthWorkerSource.Replace("__STATUS__", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$HealthStatus)))
  $healthWorkerSource = $healthWorkerSource.Replace("__BODY__", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($HealthBody)))
  $healthWorkerSource = $healthWorkerSource.Replace("__FAILURE__", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($HealthFailure)))
  $healthWorkerSource = $healthWorkerSource.Replace("__CERTIFICATE_EXPIRY__", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($HealthCertificateExpiresUtc)))
  $healthWorkerSource = $healthWorkerSource.Replace("__HEALTH_DIAGNOSTIC__", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($HealthWorkerDiagnostic)))
  [System.IO.File]::WriteAllText((Join-Path $fixtureScripts "mock-health-worker.ps1"), $healthWorkerSource, [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT = [string]$EngineExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT = [string]$ComposeExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON = $ComposeJson
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_EXIT = [string]$InspectExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT = $InspectOutput
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_SCRIPT = $fixtureScript
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_ARGUMENT = if ($RequireHealthy) { "-RequireHealthy" } else { "" }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_INCLUDE_UPTIME = if ($IncludeUptime) { "true" } else { "false" }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_INCLUDE_BACKUP_FRESHNESS = if ($IncludeBackupFreshness) { "true" } else { "false" }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_DIRECTORY = $BackupDirectory
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_MAX_AGE_HOURS = [string]$BackupMaxAgeHours
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_STATUS = [string]$HealthStatus
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_BODY = $HealthBody
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_FAILURE = $HealthFailure
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL = $HealthCheckUrl
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_JSON = if ($Json) { "true" } else { "false" }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_ENV_FILE = $EnvFile
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_FILE = $ComposeFile
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROJECT_NAME = $ProjectName
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HIDE_DOCKER = if ($HideDockerCli -or $UseFakeDockerCli) { "true" } else { "false" }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_DOCKER_PATH = if ($UseFakeDockerCli) { $fixtureScripts } else { $emptyDockerPath }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_DOCKER_HANG_PHASE = $DockerHangPhase
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_QUERY_TIMEOUT_SECONDS = [string]$QueryTimeoutSeconds

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $PowerShellExecutable
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$processProbeScript`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start the synthetic status fixture process." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit($ProcessTimeoutMilliseconds)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    $clock.Stop()
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      HarnessTimedOut = !$finished
      ElapsedMilliseconds = $clock.ElapsedMilliseconds
      Stdout = $stdout
      Stderr = $stderr
      Transcript = $stdout + "`n" + $stderr
      Calls = @(Read-StatusFixtureCalls $logPath)
    }
  } finally {
    $process.Dispose()
  }
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ kind = "docker"; arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT
    if ($global:LASTEXITCODE -ne 0) { Write-Error -Message "raw engine diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET" -ErrorAction Continue }
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "inspect") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_EXIT
    if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT) {
      $env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT -split '\r?\n' | Where-Object { ![string]::IsNullOrWhiteSpace($_) }
    }
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose") {
    if ($arguments -contains "ps") {
      [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject ([ordered]@{ kind = "compose-stderr"; message = "raw compose diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET" }) -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
      if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT -ne "0") {
        $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT
        Write-Error -Message "raw compose diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET" -ErrorAction Continue
        return
      }
      $global:LASTEXITCODE = 0
      if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON) { Write-Output $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON }
      return
    }
  }
  throw "Unexpected Docker mock command: $($arguments -join ' ')"
}

function Get-StatusFixturePhase($Call) {
  if ($Call.kind -ceq "verify") { return "verify" }
  if ($Call.kind -ceq "compose-stderr") { return "compose-stderr" }
  $arguments = @($Call.arguments | ForEach-Object { [string]$_ })
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") { return "engine" }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "inspect") { return "inspect" }
  if ($arguments -contains "ps") { return "status" }
  return "unexpected"
}

function Assert-StatusQuery([object[]]$Arguments, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  Assert-StatusFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "$CaseName did not use Docker Compose."
  Assert-StatusFixture (($Arguments -contains "--env-file") -and ($Arguments -contains $ExpectedEnvFile)) "$CaseName did not pass the validated env file to Compose."
  Assert-StatusFixture (($Arguments -contains "-f") -and ($Arguments -contains $ExpectedComposeFile)) "$CaseName did not pass the validated Compose file to Compose."
  $projectNameIndex = [Array]::IndexOf([object[]]$Arguments, "--project-name")
  $statusIndex = [Array]::IndexOf([object[]]$Arguments, "ps")
  if ($null -eq $ExpectedProjectName) {
    Assert-StatusFixture ($projectNameIndex -eq -1) "$CaseName unexpectedly overrode the Compose project name."
  } else {
    Assert-StatusFixture ($projectNameIndex -ge 0 -and $projectNameIndex + 1 -lt $statusIndex -and $Arguments[$projectNameIndex + 1] -ceq $ExpectedProjectName) "$CaseName did not select the expected Compose project before ps."
  }
  Assert-StatusFixture ($Arguments -contains "ps") "$CaseName did not query Compose service status."
  Assert-StatusFixture ($Arguments -contains "--all") "$CaseName omitted stopped containers from the read-only status query."
  Assert-StatusFixture (($Arguments -contains "--format") -and ($Arguments -contains "json")) "$CaseName did not request structured JSON status output."
  $mutating = @($Arguments | Where-Object { $_ -in @("up", "down", "start", "stop", "restart", "rm", "kill", "pause", "unpause") })
  Assert-StatusFixture ($mutating.Count -eq 0) "$CaseName issued a mutating Docker Compose command: $($mutating -join ', ')."
}

function Assert-RestartInspect([object[]]$Calls, [string[]]$ExpectedIds, [string]$CaseName) {
  $inspectCalls = @($Calls | Where-Object {
    $_.kind -ceq "docker" -and @($_.arguments | ForEach-Object { [string]$_ })[0] -ceq "inspect"
  })
  Assert-StatusFixture ($inspectCalls.Count -eq 1) "$CaseName must issue exactly one batched read-only docker inspect call."
  $arguments = @($inspectCalls[0].arguments | ForEach-Object { [string]$_ })
  Assert-StatusFixture ($arguments.Count -eq (4 + $ExpectedIds.Count) -and $arguments[1] -ceq "--type=container" -and $arguments[2] -ceq "--format" -and $arguments[3] -ceq "{{json .RestartCount}}|{{json .State.OOMKilled}}") "$CaseName used an unexpected Docker inspect contract."
  Assert-StatusFixture ([string]::Join("`n", $arguments[4..($arguments.Count - 1)]) -ceq [string]::Join("`n", $ExpectedIds)) "$CaseName did not inspect exactly the Compose container IDs in order."
  $statusIndex = -1
  $inspectIndex = -1
  for ($index = 0; $index -lt $Calls.Count; $index++) {
    if ($Calls[$index].kind -ceq "docker") {
      $callArguments = @($Calls[$index].arguments | ForEach-Object { [string]$_ })
      if ($callArguments -contains "ps") { $statusIndex = $index }
      if ($callArguments.Count -gt 0 -and $callArguments[0] -ceq "inspect") { $inspectIndex = $index }
    }
  }
  Assert-StatusFixture ($statusIndex -ge 0 -and $inspectIndex -gt $statusIndex) "$CaseName ran inspect before the Compose status query."
}

function Assert-UptimeInspect([object[]]$Calls, [string[]]$ExpectedIds, [string]$CaseName) {
  $inspectCalls = @($Calls | Where-Object {
    $_.kind -ceq "docker" -and @($_.arguments | ForEach-Object { [string]$_ })[0] -ceq "inspect"
  })
  Assert-StatusFixture ($inspectCalls.Count -eq 1) "$CaseName must keep uptime in one batched docker inspect call."
  $arguments = @($inspectCalls[0].arguments | ForEach-Object { [string]$_ })
  Assert-StatusFixture ($arguments.Count -eq (4 + $ExpectedIds.Count) -and $arguments[1] -ceq "--type=container" -and
    $arguments[2] -ceq "--format" -and $arguments[3] -match '\{\{json \.RestartCount\}\}.*\{\{json \.State\.OOMKilled\}\}.*\{\{json \.State\.StartedAt\}\}') "$CaseName did not request StartedAt alongside the existing inspect fields."
  Assert-StatusFixture ([string]::Join("`n", $arguments[4..($arguments.Count - 1)]) -ceq [string]::Join("`n", $ExpectedIds)) "$CaseName did not inspect exactly the Compose container IDs in order."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy, $emptyDockerPath -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  $backupFreshnessSource = Join-Path $PSScriptRoot "check-postgres-backup-freshness.ps1"
  if (!(Test-Path -LiteralPath $backupFreshnessSource -PathType Leaf)) { throw "Backup freshness checker is missing: $backupFreshnessSource" }
  Copy-Item -LiteralPath $backupFreshnessSource -Destination (Join-Path $fixtureScripts "check-postgres-backup-freshness.ps1")
  $boundedDockerHelper = Join-Path $PSScriptRoot "self-hosted-health.ps1"
  if (!(Test-Path -LiteralPath $boundedDockerHelper -PathType Leaf)) { throw "Shared bounded Docker helper is missing." }
  Copy-Item -LiteralPath $boundedDockerHelper -Destination (Join-Path $fixtureScripts "self-hosted-health.ps1")
  $fakeDockerSourcePath = Join-Path $fixtureScripts "fake-docker.cs"
  $fakeDockerExecutable = Join-Path $fixtureScripts "docker.exe"
  $fakeDockerSource = @'
using System;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;

internal static class FakeDocker {
  private static bool Contains(string[] args, string value) {
    foreach (string argument in args) if (String.Equals(argument, value, StringComparison.Ordinal)) return true;
    return false;
  }

  private static int Main(string[] args) {
    string logPath = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_LOG");
    string record = new JavaScriptSerializer().Serialize(new { kind = "docker", arguments = args });
    File.AppendAllText(logPath, record + Environment.NewLine, new System.Text.UTF8Encoding(false));

    if (args.Length == 1 && args[0] == "info") return 0;
    if (Contains(args, "ps")) {
      if (Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_DOCKER_HANG_PHASE") == "compose") {
        Console.Error.WriteLine("raw compose diagnostic " + Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_SECRET"));
        Thread.Sleep(TimeSpan.FromMinutes(1));
        return 0;
      }
      Console.WriteLine(Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON") ?? "[]");
      return Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT"));
    }
    if (args.Length > 0 && args[0] == "inspect") {
      string output = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT");
      if (!String.IsNullOrEmpty(output)) Console.WriteLine(output);
      return Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_EXIT"));
    }
    return 97;
  }
}
'@
  [System.IO.File]::WriteAllText($fakeDockerSourcePath, $fakeDockerSource, [System.Text.UTF8Encoding]::new($false))
  $frameworkDirectory = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
  $csharpCompiler = Join-Path $frameworkDirectory "csc.exe"
  $serializerAssembly = Join-Path $frameworkDirectory "System.Web.Extensions.dll"
  if (!(Test-Path -LiteralPath $csharpCompiler -PathType Leaf) -or !(Test-Path -LiteralPath $serializerAssembly -PathType Leaf)) {
    throw "The local .NET Framework C# compiler needed for the fake Docker CLI fixture is unavailable."
  }
  & $csharpCompiler /nologo /target:exe ("/out:{0}" -f $fakeDockerExecutable) ("/reference:{0}" -f $serializerAssembly) $fakeDockerSourcePath
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $fakeDockerExecutable -PathType Leaf)) {
    throw "Could not compile the synthetic Docker CLI executable."
  }
  $processProbeScript = Join-Path $fixtureScripts "invoke-status-process.ps1"
  $healthHandlerSource = @'
using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Authentication;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace RemoteAssist.StatusFixture {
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
      File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_LOG"), record + Environment.NewLine, new UTF8Encoding(false));

      var failure = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_FAILURE");
      if (failure == "tls") {
        throw new HttpRequestException("synthetic TLS validation failure", new AuthenticationException("synthetic certificate chain failure"));
      }
      if (failure == "timeout") {
        throw new TaskCanceledException("synthetic health request timeout");
      }
      if (failure == "hang") Thread.Sleep(TimeSpan.FromMinutes(1));

      var statusText = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_STATUS");
      var status = (HttpStatusCode)Int32.Parse(statusText);
      var body = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_BODY") ?? "";
      var response = new HttpResponseMessage(status) {
        Content = new StringContent(body, Encoding.UTF8, "application/json")
      };
      if ((int)status >= 300 && (int)status < 400) {
        response.Headers.Location = new Uri("https://redirect.invalid/healthz");
      }
      return Task.FromResult(response);
    }
  }
}
'@
  $healthHandlerPath = Join-Path $fixtureScripts "mock-health-handler.cs"
  [System.IO.File]::WriteAllText($healthHandlerPath, $healthHandlerSource, [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HANDLER_SOURCE = Join-Path $fixtureScripts "mock-health-handler.cs"
  $productionHealthWorkerSource = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "self-hosted-health-endpoint-worker.ps1"))
  $healthWorkerSource = @'
$ErrorActionPreference = "Stop"
$source = [System.IO.File]::ReadAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HANDLER_SOURCE)
$parameters = @{ TypeDefinition = $source; ErrorAction = "Stop" }
if ($PSVersionTable.PSEdition -eq "Desktop") { Add-Type -AssemblyName System.Net.Http -ErrorAction Stop; $parameters.ReferencedAssemblies = @([System.Net.Http.HttpMessageHandler].Assembly.Location) }
Add-Type @parameters
'@ + "`r`n" + $productionHealthWorkerSource.Replace("[System.Net.Http.HttpClientHandler]::new()", "[RemoteAssist.StatusFixture.MockHandler]::new()")
  if ($healthWorkerSource -ceq $productionHealthWorkerSource) { throw "The status health fixture did not use the production worker." }
  $healthWorkerFixture = Join-Path $fixtureScripts "mock-health-worker.ps1"
  [System.IO.File]::WriteAllText($healthWorkerFixture, $healthWorkerSource, [System.Text.UTF8Encoding]::new($false))
  $healthHelperSource = Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1"
  if (!(Test-Path -LiteralPath $healthHelperSource -PathType Leaf)) { throw "Shared hard-deadline HTTPS helper is missing." }
  Copy-Item -LiteralPath $healthHelperSource -Destination (Join-Path $fixtureScripts "self-hosted-health-endpoint.ps1")
  $healthSource = [System.IO.File]::ReadAllText($healthHelperSource) + [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "self-hosted-health-endpoint-worker.ps1"))
  $strictCertificateValidation = $healthSource -match '(?s)if \(errors != SslPolicyErrors\.None \|\| certificate == null\) return false;.*?return true;'
  $callbackDefaultFallback = $healthSource -match '(?s)\$certificateCallbackProperty\s*=\s*\$handler\.GetType\(\)\.GetProperty\("ServerCertificateCustomValidationCallback"\).*?if \(\$certificateCallbackProperty\)\s*\{.*?catch\s*\{\s*\$certificateCaptureType\s*=\s*\$null\s*\}\s*\}'
  Assert-StatusFixture ($strictCertificateValidation -and
    $callbackDefaultFallback -and
    $healthSource -match '\$certificateCallbackProperty\.SetValue\(\$handler,\s*\$certificateCallback\)' -and
    $healthSource -notmatch 'DangerousAcceptAnyServerCertificateValidator|SkipCertificateCheck') "The certificate metadata callback must accept only SslPolicyErrors.None and leave the platform default validation in place when unavailable."
  Assert-StatusFixture ($healthSource -match 'AllowAutoRedirect\s*=\s*\$false' -and $healthSource -match 'UseDefaultCredentials\s*=\s*\$false' -and $healthSource -match 'Credentials\s*=\s*\$null') "The production probe must disable redirects and default credentials."
  Write-Host "PASS certificate callback rejects non-None TLS errors and preserves default fallback"
$processProbeSource = @'
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
  function global:Get-HealthEndpointWorkerPath { return '__HEALTH_WORKER_PATH__' }
  . '__HEALTH_HELPER_PATH__'
function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $line = ConvertTo-Json -InputObject ([ordered]@{ kind = "docker"; arguments = $arguments }) -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "inspect") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_EXIT
    if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT) {
      $env:REMOTEASSIST_STATUS_SELF_HOSTED_INSPECT_OUTPUT -split '\r?\n' | Where-Object { ![string]::IsNullOrWhiteSpace($_) }
    }
    return
  }
  if ($arguments -contains "ps") {
    [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject ([ordered]@{ kind = "compose-stderr"; message = "synthetic diagnostic" }) -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT
    if ($global:LASTEXITCODE -eq 0 -and $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON) {
      Write-Output $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON
    }
    return
  }
  throw "Unexpected synthetic Docker command: $($arguments -join ' ')"
}
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_HIDE_DOCKER -ceq "true") {
  Remove-Item -LiteralPath Function:\docker -ErrorAction SilentlyContinue
  $env:PATH = $env:REMOTEASSIST_STATUS_SELF_HOSTED_DOCKER_PATH
}
$scriptArguments = @{}
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_ARGUMENT -ceq "-RequireHealthy") { $scriptArguments.RequireHealthy = $true }
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_INCLUDE_UPTIME -ceq "true") { $scriptArguments.IncludeUptime = $true }
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_INCLUDE_BACKUP_FRESHNESS -ceq "true") { $scriptArguments.IncludeBackupFreshness = $true }
if (![string]::IsNullOrWhiteSpace($env:REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_DIRECTORY)) { $scriptArguments.BackupDirectory = $env:REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_DIRECTORY }
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_MAX_AGE_HOURS -match '\A[1-9][0-9]*\z') { $scriptArguments.BackupMaxAgeHours = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_BACKUP_MAX_AGE_HOURS }
if (![string]::IsNullOrWhiteSpace($env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL)) { $scriptArguments.HealthCheckUrl = $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL }
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_JSON -ceq "true") { $scriptArguments.Json = $true }
if (![string]::IsNullOrWhiteSpace($env:REMOTEASSIST_STATUS_SELF_HOSTED_ENV_FILE)) { $scriptArguments.EnvFile = $env:REMOTEASSIST_STATUS_SELF_HOSTED_ENV_FILE }
if (![string]::IsNullOrWhiteSpace($env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_FILE)) { $scriptArguments.ComposeFile = $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_FILE }
if (![string]::IsNullOrWhiteSpace($env:REMOTEASSIST_STATUS_SELF_HOSTED_PROJECT_NAME)) { $scriptArguments.ProjectName = $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROJECT_NAME }
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_QUERY_TIMEOUT_SECONDS -match '\A[1-9][0-9]*\z') { $scriptArguments.QueryTimeoutSeconds = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_QUERY_TIMEOUT_SECONDS }
& $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_SCRIPT @scriptArguments
$scriptExitCode = $LASTEXITCODE
if ($scriptExitCode -ne 0) { exit $scriptExitCode }
exit 0
'@
  $processProbeSource = $processProbeSource.Replace('__HEALTH_WORKER_PATH__', (Join-Path $fixtureScripts "mock-health-worker.ps1").Replace("'", "''"))
  $processProbeSource = $processProbeSource.Replace('__HEALTH_HELPER_PATH__', (Join-Path $fixtureScripts "self-hosted-health-endpoint.ps1").Replace("'", "''"))
  [System.IO.File]::WriteAllText($processProbeScript, $processProbeSource, [System.Text.UTF8Encoding]::new($false))
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG = $logPath
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET = $secret

  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$record = [ordered]@{ kind = "verify"; envFile = $EnvFile; composeFile = $ComposeFile; projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName"); projectName = $ProjectName }
[System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject $record -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
Write-Output "validator diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET"
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))

  $statusJson = @(
    [ordered]@{ ID = "456789abcdef"; Name = "fixture-postgres-1"; Service = "postgres"; State = "running"; Health = "healthy"; Secret = $secret },
    [ordered]@{ ID = "56789abcdef0"; Name = "fixture-signaling-1"; Service = "signaling"; State = "running"; Health = "unhealthy"; Secret = $secret },
    [ordered]@{ ID = "6789abcdef01"; Name = "fixture-coturn-1"; Service = "coturn"; State = "exited"; Health = ""; Secret = $secret }
  ) | ConvertTo-Json -Compress -Depth 4
  $powerShellExecutable = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq "Core") { "pwsh.exe" } else { "powershell.exe" })
  $timeoutComposeJson = @(
    [ordered]@{ ID = "0123456789ab"; Name = "fixture-postgres-1"; Service = "postgres"; State = "running"; Health = "healthy" },
    [ordered]@{ ID = "123456789abc"; Name = "fixture-signaling-1"; Service = "signaling"; State = "running"; Health = "healthy" },
    [ordered]@{ ID = "23456789abcd"; Name = "fixture-coturn-1"; Service = "coturn"; State = "running"; Health = "healthy" },
    [ordered]@{ ID = "3456789abcde"; Name = "fixture-caddy-1"; Service = "caddy"; State = "running"; Health = "healthy" }
  ) | ConvertTo-Json -Compress -Depth 4
  $allHealthyJson = @(
    [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
  ) | ConvertTo-Json -Compress -Depth 4
  if ($BackupFreshnessOnly) {
    function New-StatusBackupFixture([string]$Directory, [DateTime]$TimestampUtc) {
      New-Item -ItemType Directory -Path $Directory -Force | Out-Null
      $name = "remoteassist-backup-{0}-{1}.dump" -f $TimestampUtc.ToUniversalTime().ToString("yyyyMMdd'T'HHmmssfff'Z'", [Globalization.CultureInfo]::InvariantCulture), [Guid]::NewGuid().ToString("N")
      $path = Join-Path $Directory $name
      [System.IO.File]::WriteAllBytes($path, [System.Text.Encoding]::ASCII.GetBytes("PGDMP synthetic fixture archive"))
      $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
      [System.IO.File]::WriteAllText("$path.sha256", $hash + "`n", [System.Text.UTF8Encoding]::new($false))
      return @{ Directory = $Directory; Archive = $path; Name = $name }
    }

    $backupRoot = Join-Path $fixtureRoot "synthetic-backups"
    $freshDirectory = Join-Path $backupRoot "fresh private directory"
    $freshBackup = New-StatusBackupFixture $freshDirectory ([DateTime]::UtcNow.AddMinutes(-15))
    $staleDirectory = Join-Path $backupRoot "stale private directory"
    $staleBackup = New-StatusBackupFixture $staleDirectory ([DateTime]::UtcNow.AddHours(-48))
    $emptyDirectory = Join-Path $backupRoot "empty private directory"
    New-Item -ItemType Directory -Path $emptyDirectory -Force | Out-Null
    $missingDirectory = Join-Path $backupRoot "missing private directory"

    $defaultResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json -RequireHealthy
    $defaultDocument = Read-StatusFixtureJson $defaultResult "default backup freshness compatibility"
    Assert-StatusFixture ($defaultResult.ExitCode -eq 0 -and $defaultDocument.status -ceq "HEALTHY" -and $null -eq $defaultDocument.PSObject.Properties["backupFreshness"] -and $defaultResult.Transcript -notmatch '(?i)backup freshness') "Default status unexpectedly added backup freshness checks or fields. stdout=$($defaultResult.Stdout); stderr=$($defaultResult.Stderr)"
    Assert-StatusFixture (@($defaultResult.Calls | Where-Object kind -CEQ "docker").Count -eq 2) "Default status changed the existing Docker operation count for service rows without container IDs."
    Write-Host "PASS default status omits backup freshness work and keeps its existing JSON schema"

    $freshJsonResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json -RequireHealthy -IncludeBackupFreshness -BackupDirectory $freshBackup.Directory
    $freshJson = Read-StatusFixtureJson $freshJsonResult "fresh backup status"
    Assert-StatusFixture ($freshJsonResult.ExitCode -eq 0 -and $freshJson.status -ceq "HEALTHY" -and $freshJson.healthy -eq $true) "A fresh backup changed healthy status or -RequireHealthy exit. stdout=$($freshJsonResult.Stdout); stderr=$($freshJsonResult.Stderr)"
    Assert-StatusFixture ($freshJson.backupFreshness.status -ceq "HEALTHY" -and $freshJson.backupFreshness.healthy -eq $true) "Fresh backup was not reflected in JSON. stdout=$($freshJsonResult.Stdout)"
    Assert-StatusFixture ($freshJsonResult.Stdout -match '"lastBackupUtc":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"') "Fresh JSON did not preserve canonical UTC backup time. stdout=$($freshJsonResult.Stdout)"
    Assert-StatusFixture (!$freshJsonResult.Transcript.Contains($freshBackup.Directory) -and !$freshJsonResult.Transcript.Contains($freshBackup.Name)) "Fresh JSON status exposed a backup path or filename."
    Write-Host "PASS JSON status reports a valid recent synthetic backup without changing service health"

    $freshTextResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -RequireHealthy -IncludeBackupFreshness -BackupDirectory $freshBackup.Directory
    Assert-StatusFixture ($freshTextResult.ExitCode -eq 0 -and $freshTextResult.Transcript -match '(?i)backup freshness' -and $freshTextResult.Transcript -match '(?i)HEALTHY') "Text status did not show fresh backup state while remaining healthy. output=$($freshTextResult.Transcript)"
    Assert-StatusFixture (!$freshTextResult.Transcript.Contains($freshBackup.Directory) -and !$freshTextResult.Transcript.Contains($freshBackup.Name)) "Fresh text status exposed a backup path or filename."
    Write-Host "PASS text status displays the healthy backup freshness summary without path leakage"

    $staleJsonResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json -RequireHealthy -IncludeBackupFreshness -BackupDirectory $staleBackup.Directory
    $staleJson = Read-StatusFixtureJson $staleJsonResult "stale backup status"
    Assert-StatusFixture ($staleJsonResult.ExitCode -eq 0 -and $staleJson.status -ceq "HEALTHY" -and $staleJson.healthy -eq $true -and $staleJson.backupFreshness.status -ceq "STALE") "A stale backup changed service HEALTHY/exit semantics or was not reported as STALE. stdout=$($staleJsonResult.Stdout); stderr=$($staleJsonResult.Stderr)"
    Assert-StatusFixture (!$staleJsonResult.Transcript.Contains($staleBackup.Directory) -and !$staleJsonResult.Transcript.Contains($staleBackup.Name)) "Stale JSON status exposed a backup path or filename."
    Write-Host "PASS stale backup remains advisory and does not fail healthy required-service status"

    $staleTextResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -RequireHealthy -IncludeBackupFreshness -BackupDirectory $staleBackup.Directory
    Assert-StatusFixture ($staleTextResult.ExitCode -eq 0 -and $staleTextResult.Stdout -match '(?i)backup freshness.*STALE' -and $staleTextResult.Stdout -match 'Deployment runtime services: HEALTHY') "Text status did not report stale backup as advisory while keeping services healthy. output=$($staleTextResult.Transcript)"
    Assert-StatusFixture (!$staleTextResult.Transcript.Contains($staleBackup.Directory) -and !$staleTextResult.Transcript.Contains($staleBackup.Name)) "Stale text status exposed a backup path or filename."
    Write-Host "PASS text status displays stale backup advisory without changing healthy exit behavior"

    foreach ($case in @(
      @{ Name = "empty backup directory"; Directory = $emptyDirectory; ExpectedStatus = "ERROR" },
      @{ Name = "missing backup directory"; Directory = $missingDirectory; ExpectedStatus = "ERROR" }
    )) {
      $result = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json -RequireHealthy -IncludeBackupFreshness -BackupDirectory $case.Directory
      $document = Read-StatusFixtureJson $result $case.Name
      Assert-StatusFixture ($result.ExitCode -eq 0 -and $document.status -ceq "HEALTHY" -and $document.healthy -eq $true -and $document.backupFreshness.status -ceq $case.ExpectedStatus) "$($case.Name) changed service HEALTHY/exit semantics or was not reported as an advisory ERROR. stdout=$($result.Stdout); stderr=$($result.Stderr)"
      Assert-StatusFixture (!$result.Transcript.Contains($case.Directory) -and !$result.Transcript.Contains($backupRoot)) "$($case.Name) exposed a backup path."
      Write-Host "PASS $($case.Name) is reported as backup ERROR without changing service health or exit code"
    }

    $emptyTextResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -RequireHealthy -IncludeBackupFreshness -BackupDirectory $emptyDirectory
    Assert-StatusFixture ($emptyTextResult.ExitCode -eq 0 -and $emptyTextResult.Stdout -match '(?i)backup freshness.*ERROR' -and $emptyTextResult.Stdout -match 'Deployment runtime services: HEALTHY') "Text status did not report an empty backup directory as advisory while keeping services healthy. output=$($emptyTextResult.Transcript)"
    Assert-StatusFixture (!$emptyTextResult.Transcript.Contains($emptyDirectory) -and !$emptyTextResult.Transcript.Contains($backupRoot)) "Empty-directory text status exposed a backup path."
    Write-Host "PASS text status displays empty-backup advisory without changing healthy exit behavior"

    $degradedResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $statusJson -Json -RequireHealthy -IncludeBackupFreshness -BackupDirectory $freshBackup.Directory
    $degradedJson = Read-StatusFixtureJson $degradedResult "degraded service with fresh backup"
    Assert-StatusFixture ($degradedResult.ExitCode -ne 0 -and $degradedJson.status -ceq "DEGRADED" -and $degradedJson.healthy -eq $false -and $degradedJson.backupFreshness.status -ceq "HEALTHY") "Backup freshness hid an existing degraded-service failure. stdout=$($degradedResult.Stdout); stderr=$($degradedResult.Stderr)"
    Write-Host "PASS healthy backup does not mask a degraded required service"
    return
  }
  if ($RuntimeStateOnly) {
    $allStoppedRuntimeJson = @(
      [ordered]@{ Service = "postgres"; State = "exited"; Health = "" },
      [ordered]@{ Service = "signaling"; State = "exited"; Health = "" },
      [ordered]@{ Service = "coturn"; State = "exited"; Health = "" },
      [ordered]@{ Service = "caddy"; State = "exited"; Health = "" }
    ) | ConvertTo-Json -Compress -Depth 4
    $stoppedJsonResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allStoppedRuntimeJson -Json -RequireHealthy
    $stoppedJsonDocument = Read-StatusFixtureJson $stoppedJsonResult "all required services stopped JSON status"
    Assert-StatusFixture ($stoppedJsonResult.ExitCode -ne 0 -and $stoppedJsonDocument.runtimeState -ceq "STOPPED" -and $stoppedJsonDocument.status -ceq "DEGRADED" -and $stoppedJsonDocument.healthy -eq $false -and $stoppedJsonDocument.nextAction.code -ceq "start_services" -and $stoppedJsonDocument.nextAction.operation -ceq "start" -and $stoppedJsonDocument.nextAction.requiresExplicitUserAction -eq $true) "All present, stopped runtime services must report STOPPED while retaining DEGRADED health, nonzero -RequireHealthy behavior, and an explicit start action. stdout=$($stoppedJsonResult.Stdout); stderr=$($stoppedJsonResult.Stderr)"
    $stoppedTextResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allStoppedRuntimeJson -RequireHealthy
    Assert-StatusFixture ($stoppedTextResult.ExitCode -ne 0 -and $stoppedTextResult.Transcript -match 'Runtime state: STOPPED' -and $stoppedTextResult.Transcript -match 'Deployment runtime services: DEGRADED' -and $stoppedTextResult.Transcript -match 'Next action [[]start; manual action required[]]') "Human-readable all-stopped status must show STOPPED independently of DEGRADED health, keep -RequireHealthy nonzero, and expose the explicit start action. output=$($stoppedTextResult.Transcript)"
    Write-Host "PASS all present stopped services report STOPPED without changing degraded health or required-health failure"

    $oneRunningRuntimeJson = @(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "exited"; Health = "" },
      [ordered]@{ Service = "coturn"; State = "exited"; Health = "" },
      [ordered]@{ Service = "caddy"; State = "exited"; Health = "" }
    ) | ConvertTo-Json -Compress -Depth 4
    $oneRunningResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $oneRunningRuntimeJson -Json
    $oneRunningDocument = Read-StatusFixtureJson $oneRunningResult "one required service running JSON status"
    Assert-StatusFixture ($oneRunningResult.ExitCode -eq 0 -and $oneRunningDocument.runtimeState -ceq "RUNNING" -and $oneRunningDocument.status -ceq "DEGRADED" -and $oneRunningDocument.healthy -eq $false -and $oneRunningDocument.nextAction.code -ceq "diagnose_deployment" -and $oneRunningDocument.nextAction.operation -ceq "diagnose" -and $oneRunningDocument.nextAction.requiresExplicitUserAction -eq $true) "A required service running must report runtimeState=RUNNING, not STOPPED, while preserving DEGRADED health and an explicit diagnosis action. stdout=$($oneRunningResult.Stdout)"
    Write-Host "PASS at least one running required service reports RUNNING, not STOPPED"

    $missingRuntimeServiceJson = @(
      [ordered]@{ Service = "postgres"; State = "exited"; Health = "" },
      [ordered]@{ Service = "signaling"; State = "exited"; Health = "" },
      [ordered]@{ Service = "coturn"; State = "exited"; Health = "" }
    ) | ConvertTo-Json -Compress -Depth 4
    $missingRuntimeServiceResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $missingRuntimeServiceJson -Json
    $missingRuntimeServiceDocument = Read-StatusFixtureJson $missingRuntimeServiceResult "missing required service runtime state"
    Assert-StatusFixture ($missingRuntimeServiceDocument.runtimeState -ceq "PARTIAL" -and $missingRuntimeServiceDocument.status -ceq "DEGRADED" -and $missingRuntimeServiceDocument.healthy -eq $false -and $missingRuntimeServiceDocument.nextAction.code -ceq "diagnose_deployment") "A missing required service must report PARTIAL rather than STOPPED and expose a diagnosis action. stdout=$($missingRuntimeServiceResult.Stdout)"
    Write-Host "PASS missing required service reports PARTIAL rather than STOPPED"

    $unknownRuntimeServiceJson = @(
      [ordered]@{ Service = "postgres"; State = "exited"; Health = "" },
      [ordered]@{ Service = "signaling"; State = "exited"; Health = "" },
      [ordered]@{ Service = "coturn"; State = "exited"; Health = "" },
      [ordered]@{ Service = "caddy"; State = "starting"; Health = "" }
    ) | ConvertTo-Json -Compress -Depth 4
    $unknownRuntimeServiceResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $unknownRuntimeServiceJson -Json
    $unknownRuntimeServiceDocument = Read-StatusFixtureJson $unknownRuntimeServiceResult "unknown required service runtime state"
    Assert-StatusFixture ($unknownRuntimeServiceDocument.runtimeState -ceq "PARTIAL" -and $unknownRuntimeServiceDocument.status -ceq "DEGRADED" -and $unknownRuntimeServiceDocument.healthy -eq $false) "An unconfirmed required service state must report PARTIAL rather than STOPPED. stdout=$($unknownRuntimeServiceResult.Stdout)"
    Write-Host "PASS unconfirmed required service state reports PARTIAL rather than STOPPED"
    return
  }
  if ($RestartWarningOnly) {
    $restartIds = @("0123456789ab", "123456789abc", "23456789abcd", "3456789abcde")
    $restartServices = @("postgres", "signaling", "coturn", "caddy")
    $makeRestartCompose = {
      param([string[]]$states)
      $rows = for ($index = 0; $index -lt $restartIds.Count; $index++) {
        [ordered]@{
          ID = $restartIds[$index]
          Service = $restartServices[$index]
          State = $states[$index]
          Health = if ($states[$index] -ceq "running") { "healthy" } else { "" }
        }
      }
      ConvertTo-Json -InputObject @($rows) -Compress -Depth 4
    }
    $runningRestartStates = @("running", "running", "running", "running")
    $healthyRestartComposeJson = & $makeRestartCompose $runningRestartStates
    $warningMessage = "Core service container has restarted repeatedly since creation; investigate recent instability."

    foreach ($case in @(
      @{ Count = 2; ShouldWarn = $false },
      @{ Count = 3; ShouldWarn = $true },
      @{ Count = 4; ShouldWarn = $true }
    )) {
      $inspectOutput = (@("$($case.Count)|false", "0|false", "0|false", "0|false") -join "`n")
      $result = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $healthyRestartComposeJson -InspectOutput $inspectOutput -Json -RequireHealthy
      $document = Read-StatusFixtureJson $result "$($case.Count)-restart-count status"
      $warnings = @($document.warnings | Where-Object code -CEQ "container_restart_count_high")
      Assert-StatusFixture ($result.ExitCode -eq 0 -and $document.status -ceq "HEALTHY" -and $document.healthy -eq $true) "$($case.Count) restarts changed healthy status or required-health exit behavior. stdout=$($result.Stdout); stderr=$($result.Stderr)"
      if ($case.ShouldWarn) {
        Assert-StatusFixture ($warnings.Count -eq 1 -and $warnings[0].service -ceq "postgres" -and $warnings[0].restartCount -eq $case.Count -and $warnings[0].message -ceq $warningMessage) "$($case.Count) restarts must add one fixed warning with a safe service name and numeric count. stdout=$($result.Stdout)"
      } else {
        Assert-StatusFixture ($warnings.Count -eq 0) "Two restarts must not emit a high-restart warning. stdout=$($result.Stdout)"
      }
      Assert-StatusFixture (!$result.Transcript.Contains($secret)) "$($case.Count)-restart-count warning exposed synthetic secret data."
      Write-Host "PASS restart count $($case.Count) applies the warning threshold without changing healthy status"
    }

    $multipleInspectOutput = "3|false`n4|false`n2|false`n3|false"
    $multipleResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $healthyRestartComposeJson -InspectOutput $multipleInspectOutput -Json -RequireHealthy
    $multipleDocument = Read-StatusFixtureJson $multipleResult "multiple high restart counts"
    $multipleWarnings = @($multipleDocument.warnings | Where-Object code -CEQ "container_restart_count_high")
    Assert-StatusFixture ($multipleResult.ExitCode -eq 0 -and $multipleDocument.status -ceq "HEALTHY" -and $multipleDocument.healthy -eq $true) "Multiple restart warnings changed healthy status or required-health exit behavior. stdout=$($multipleResult.Stdout)"
    Assert-StatusFixture ($multipleWarnings.Count -eq 3) "Each running core service with at least three restarts must have its own warning. stdout=$($multipleResult.Stdout)"
    foreach ($expected in @(@{ Service = "postgres"; Count = 3 }, @{ Service = "signaling"; Count = 4 }, @{ Service = "caddy"; Count = 3 })) {
      $warning = @($multipleWarnings | Where-Object service -CEQ $expected.Service)
      Assert-StatusFixture ($warning.Count -eq 1 -and $warning[0].restartCount -eq $expected.Count -and $warning[0].message -ceq $warningMessage) "Missing or unsafe restart warning for $($expected.Service). stdout=$($multipleResult.Stdout)"
    }
    Assert-StatusFixture (@($multipleWarnings | Where-Object service -CEQ "coturn").Count -eq 0) "A core service below the warning threshold emitted a warning."
    Write-Host "PASS each running core service at or above three restarts receives its own warning"

    $missingCountResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $healthyRestartComposeJson -InspectExit 37 -InspectOutput "3|false`n0|false`n0|false`n0|false" -Json -RequireHealthy
    $missingCountDocument = Read-StatusFixtureJson $missingCountResult "missing restart count"
    $postgresRow = @($missingCountDocument.services | Where-Object name -CEQ "postgres")
    Assert-StatusFixture ($missingCountResult.ExitCode -eq 0 -and $missingCountDocument.status -ceq "HEALTHY" -and $missingCountDocument.healthy -eq $true -and $postgresRow.Count -eq 1 -and $null -eq $postgresRow[0].restartCount) "A missing restart count must remain unknown without warning or changing healthy status/exit. stdout=$($missingCountResult.Stdout)"
    Assert-StatusFixture (@($missingCountDocument.warnings | Where-Object code -CEQ "container_restart_count_high").Count -eq 0) "A missing restart count emitted a warning. stdout=$($missingCountResult.Stdout)"
    Write-Host "PASS missing restart count remains unknown without warning"

    $stoppedRestartStates = @("exited", "running", "running", "running")
    $stoppedComposeJson = & $makeRestartCompose $stoppedRestartStates
    $stoppedResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $stoppedComposeJson -InspectOutput "4|false`n0|false`n0|false`n0|false" -Json -RequireHealthy
    $stoppedDocument = Read-StatusFixtureJson $stoppedResult "stopped container restart count"
    Assert-StatusFixture ($stoppedResult.ExitCode -ne 0 -and $stoppedDocument.status -ceq "DEGRADED" -and $stoppedDocument.healthy -eq $false) "Stopped core service health/required-health exit semantics changed. stdout=$($stoppedResult.Stdout)"
    Assert-StatusFixture (@($stoppedDocument.warnings | Where-Object code -CEQ "container_restart_count_high").Count -eq 0) "A stopped core service must not emit a high-restart warning. stdout=$($stoppedResult.Stdout)"
    Write-Host "PASS stopped core service retains degraded status without restart warning"

    $textResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $healthyRestartComposeJson -InspectOutput "3|false`n0|false`n0|false`n0|false" -RequireHealthy
    Assert-StatusFixture ($textResult.ExitCode -eq 0 -and $textResult.Stdout -match "WARNING: postgres container has restarted 3 times since creation" -and $textResult.Stdout -match "Deployment runtime services: HEALTHY") "Text output must show the restart warning without changing healthy status/exit. stdout=$($textResult.Stdout); stderr=$($textResult.Stderr)"
    Write-Host "PASS text status displays restart warning while remaining healthy"
    return
  }
  if ($CertificateWarningOnly) {
    $healthProbeUrl = "https://health.example.test/healthz"
    $warningMessage = "The HTTPS health endpoint certificate expires within 30 days. Renew it before expiry."
    foreach ($case in @(
      @{ Days = 29; ShouldWarn = $true },
      @{ Days = 30; ShouldWarn = $true },
      @{ Days = 31; ShouldWarn = $false }
    )) {
      $expiry = [DateTime]::UtcNow.AddDays($case.Days).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
      $result = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthCertificateExpiresUtc $expiry -Json -RequireHealthy
      $document = Read-StatusFixtureJson $result "$($case.Days)-day certificate warning status"
      $warnings = @($document.warnings | Where-Object code -CEQ "https_certificate_expiring")
      Assert-StatusFixture ($result.ExitCode -eq 0 -and $document.status -ceq "HEALTHY" -and $document.healthy -eq $true -and $document.healthEndpoint.status -ceq "healthy") "$($case.Days)-day certificate metadata changed the healthy result or exit behavior. stdout=$($result.Stdout); stderr=$($result.Stderr)"
      if ($case.ShouldWarn) {
        Assert-StatusFixture ($warnings.Count -eq 1 -and $warnings[0].message -ceq $warningMessage -and $warnings[0].daysRemaining -is [double] -and $warnings[0].daysRemaining -le 30) "$($case.Days)-day certificate expiry must add one safe warning with daysRemaining. stdout=$($result.Stdout)"
      } else {
        Assert-StatusFixture ($warnings.Count -eq 0) "$($case.Days)-day certificate expiry must not add an expiring warning. stdout=$($result.Stdout)"
      }
      Write-Host "PASS $($case.Days)-day certificate expiry warning boundary preserves healthy status and exit"
    }

    $textExpiry = [DateTime]::UtcNow.AddDays(30).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
    $textResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthCertificateExpiresUtc $textExpiry -RequireHealthy
    Assert-StatusFixture ($textResult.ExitCode -eq 0 -and $textResult.Stdout -match "WARNING: HTTPS health endpoint certificate expires within 30 days" -and $textResult.Stdout -match "Deployment runtime services: HEALTHY") "Text output must show the expiry warning without changing the healthy result or exit behavior. stdout=$($textResult.Stdout); stderr=$($textResult.Stderr)"
    Write-Host "PASS text status displays the certificate warning while remaining healthy"

    $unknownResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -Json -RequireHealthy
    $unknownDocument = Read-StatusFixtureJson $unknownResult "unknown certificate warning status"
    Assert-StatusFixture ($unknownResult.ExitCode -eq 0 -and $unknownDocument.status -ceq "HEALTHY" -and $unknownDocument.healthy -eq $true -and $null -eq $unknownDocument.healthEndpoint.certificateDaysRemaining -and @($unknownDocument.warnings | Where-Object code -CEQ "https_certificate_expiring").Count -eq 0) "Missing certificate metadata must not warn or change healthy status/exit. stdout=$($unknownResult.Stdout)"
    Write-Host "PASS missing certificate metadata produces no expiry warning and remains healthy"

    $tlsResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthFailure "tls" -HealthWorkerDiagnostic "tls_validation" -Json -RequireHealthy
    $tlsDocument = Read-StatusFixtureJson $tlsResult "TLS certificate warning status"
    Assert-StatusFixture ($tlsResult.ExitCode -ne 0 -and $tlsDocument.status -ceq "DEGRADED" -and $tlsDocument.healthy -eq $false -and $tlsDocument.healthEndpoint.status -ceq "unhealthy" -and $tlsDocument.healthEndpoint.diagnostic -ceq "tls_validation") "TLS validation failure must retain its unhealthy result and nonzero required-health exit. stdout=$($tlsResult.Stdout); stderr=$($tlsResult.Stderr)"
    Assert-StatusFixture (@($tlsDocument.warnings | Where-Object code -CEQ "https_certificate_expiring").Count -eq 0 -and $null -eq $tlsDocument.healthEndpoint.certificateDaysRemaining) "TLS failure must not emit a certificate expiry warning or remaining-days metadata. stdout=$($tlsResult.Stdout)"
    Write-Host "PASS TLS failure stays unhealthy without certificate expiry warning"
    return
  }
  if ($CertificateExpiryOnly) {
    $healthProbeUrl = "https://health.example.test/healthz"
    $certificateExpiry = "2035-06-01T12:34:56Z"
    $certificateResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthCertificateExpiresUtc $certificateExpiry -Json -RequireHealthy
    $certificateDocument = Read-StatusFixtureJson $certificateResult "certificate expiry status"
    $certificateMetadata = $certificateDocument.healthEndpoint
    Assert-StatusFixture ($certificateResult.ExitCode -eq 0 -and $certificateDocument.status -ceq "HEALTHY" -and $certificateDocument.healthy -eq $true -and $certificateMetadata.status -ceq "healthy") "Certificate metadata changed the successful health result or exit behavior. stdout=$($certificateResult.Stdout); stderr=$($certificateResult.Stderr)"
    Assert-StatusFixture ($certificateMetadata.status -ceq "healthy") "Certificate metadata changed the health endpoint status. stdout=$($certificateResult.Stdout)"
    Assert-StatusFixture ($certificateResult.Stdout -match ('"certificateExpiresUtc"\s*:\s*"' + [regex]::Escape($certificateExpiry) + '"')) "Status JSON did not preserve the exact UTC expiry string. stdout=$($certificateResult.Stdout)"
    Assert-StatusFixture ($certificateMetadata.certificateDaysRemaining -is [double]) "Status JSON did not provide the remaining days as a number. stdout=$($certificateResult.Stdout)"
    Assert-StatusFixture ($certificateMetadata.certificateDaysRemaining -gt 0) "Status JSON did not provide positive remaining days for a future expiry. stdout=$($certificateResult.Stdout)"
    Assert-StatusFixture (!$certificateResult.Stdout.Contains($healthProbeUrl) -and !$certificateResult.Transcript.Contains("synthetic-private-certificate") -and !$certificateResult.Transcript.Contains("synthetic-private-key")) "Status JSON leaked the URL or synthetic certificate material."
    $certificateCalls = @($certificateResult.Calls | Where-Object kind -CEQ "health")
    Assert-StatusFixture ($certificateCalls.Count -eq 1 -and $certificateCalls[0].method -ceq "GET") "Certificate metadata caused more than the existing single health request."
    $utcStyles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    Assert-StatusFixture ([Math]::Abs([double]$certificateMetadata.certificateDaysRemaining - (([DateTime]::ParseExact($certificateExpiry, "yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture, $utcStyles) - [DateTime]::UtcNow).TotalDays)) -lt 0.02) "Remaining days do not match the public certificate expiry timestamp."
    Write-Host "PASS status JSON exposes only certificate expiry metadata from the existing successful request"

    $missingCertificateResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -Json -RequireHealthy
    $missingCertificateDocument = Read-StatusFixtureJson $missingCertificateResult "missing certificate expiry status"
    Assert-StatusFixture ($missingCertificateResult.ExitCode -eq 0 -and $missingCertificateDocument.status -ceq "HEALTHY" -and $missingCertificateDocument.healthEndpoint.status -ceq "healthy" -and $null -eq $missingCertificateDocument.healthEndpoint.certificateExpiresUtc -and $null -eq $missingCertificateDocument.healthEndpoint.certificateDaysRemaining) "Missing optional certificate metadata changed healthy status or was not null in JSON. stdout=$($missingCertificateResult.Stdout)"
    Assert-StatusFixture (@($missingCertificateResult.Calls | Where-Object kind -CEQ "health").Count -eq 1 -and !$missingCertificateResult.Transcript.Contains($healthProbeUrl)) "Missing certificate metadata caused extra requests or exposed the endpoint URL."
    Write-Host "PASS missing optional certificate metadata remains unknown without changing healthy status"

    $unknownCertificateResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthCertificateExpiresUtc "not-a-utc-date synthetic-private-certificate synthetic-private-key" -Json -RequireHealthy
    $unknownCertificateDocument = Read-StatusFixtureJson $unknownCertificateResult "unknown certificate expiry status"
    Assert-StatusFixture ($unknownCertificateResult.ExitCode -eq 0 -and $unknownCertificateDocument.status -ceq "HEALTHY" -and $unknownCertificateDocument.healthEndpoint.status -ceq "healthy" -and $null -eq $unknownCertificateDocument.healthEndpoint.certificateExpiresUtc -and $null -eq $unknownCertificateDocument.healthEndpoint.certificateDaysRemaining) "Invalid optional certificate metadata changed healthy status or was not null in JSON. stdout=$($unknownCertificateResult.Stdout)"
    Assert-StatusFixture (@($unknownCertificateResult.Calls | Where-Object kind -CEQ "health").Count -eq 1 -and !$unknownCertificateResult.Transcript.Contains("synthetic-private-certificate") -and !$unknownCertificateResult.Transcript.Contains("synthetic-private-key")) "Invalid certificate metadata caused extra requests or exposed synthetic certificate/private-key content."
    Write-Host "PASS invalid optional certificate metadata remains unknown without changing health"

    $tlsCertificateResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthFailure "tls" -HealthWorkerDiagnostic "tls_validation" -Json
    $tlsCertificateDocument = Read-StatusFixtureJson $tlsCertificateResult "TLS certificate validation status"
    Assert-StatusFixture ($tlsCertificateResult.ExitCode -eq 0 -and $tlsCertificateDocument.status -ceq "DEGRADED" -and $tlsCertificateDocument.healthEndpoint.status -ceq "unhealthy" -and $tlsCertificateDocument.healthEndpoint.diagnostic -ceq "tls_validation" -and $null -eq $tlsCertificateDocument.healthEndpoint.certificateExpiresUtc -and $null -eq $tlsCertificateDocument.healthEndpoint.certificateDaysRemaining) "TLS failure changed its existing diagnostic/status or exposed certificate expiry. stdout=$($tlsCertificateResult.Stdout)"
    Assert-StatusFixture (@($tlsCertificateResult.Calls | Where-Object kind -CEQ "health").Count -eq 1 -and !$tlsCertificateResult.Transcript.Contains($healthProbeUrl)) "TLS failure issued extra requests or leaked the endpoint URL."
    Write-Host "PASS TLS validation failure keeps fixed semantics and unknown certificate metadata"
    return
  }
  if ($UptimeOnly) {
    $uptimeIds = @("0123456789ab", "123456789abc", "23456789abcd", "3456789abcde")
    $uptimeRows = @(
      [ordered]@{ ID = $uptimeIds[0]; Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ ID = $uptimeIds[1]; Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ ID = $uptimeIds[2]; Service = "coturn"; State = "running"; Health = "healthy" },
      [ordered]@{ ID = $uptimeIds[3]; Service = "caddy"; State = "running"; Health = "healthy" }
    )
    $uptimeComposeJson = ConvertTo-Json -InputObject $uptimeRows -Compress -Depth 4

    $defaultResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $uptimeComposeJson -InspectOutput "0|false`n0|false`n0|false`n0|false" -Json -RequireHealthy
    $defaultDocument = Read-StatusFixtureJson $defaultResult "default status uptime compatibility"
    Assert-StatusFixture ($defaultResult.ExitCode -eq 0 -and $defaultDocument.status -ceq "HEALTHY" -and $defaultDocument.healthy -eq $true) "Default status behavior changed without -IncludeUptime. stdout=$($defaultResult.Stdout); stderr=$($defaultResult.Stderr)"
    foreach ($serviceName in @("postgres", "signaling", "coturn", "caddy")) {
      $row = @($defaultDocument.services | Where-Object { $_.name -ceq $serviceName })
      Assert-StatusFixture ($row.Count -eq 1 -and !$row[0].PSObject.Properties["startedAtUtc"] -and !$row[0].PSObject.Properties["uptimeSeconds"]) "Default JSON schema gained uptime fields for $serviceName without -IncludeUptime. stdout=$($defaultResult.Stdout)"
    }
    Assert-RestartInspect $defaultResult.Calls $uptimeIds "Default status uptime compatibility"
    Assert-StatusFixture ((@($defaultResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "inspect" }).Count) -eq 1) "Default uptime compatibility added another inspect call."
    $defaultTextResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $uptimeComposeJson -InspectOutput "0|false`n0|false`n0|false`n0|false" -RequireHealthy
    Assert-StatusFixture ($defaultTextResult.ExitCode -eq 0 -and $defaultTextResult.Transcript -match "Deployment runtime services: HEALTHY" -and
      $defaultTextResult.Transcript -notmatch "startedAtUtc|uptimeSeconds") "Default human-readable status fields changed without -IncludeUptime. output=$($defaultTextResult.Transcript)"
    Assert-RestartInspect $defaultTextResult.Calls $uptimeIds "Default text status uptime compatibility"
    Write-Host "PASS default JSON/text fields and single inspect remain unchanged without -IncludeUptime"

    $startedAt = [DateTime]::UtcNow.AddMinutes(-30)
    $startedAtText = $startedAt.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", [Globalization.CultureInfo]::InvariantCulture)
    $expectedStartedAtUtc = [DateTimeOffset]::ParseExact($startedAtText, "yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
    $uptimeInspect = @(
      ('0|false|"{0}"' -f $startedAtText),
      ('2|false|"{0}"' -f $startedAtText),
      ('0|false|"{0}"' -f $startedAtText),
      '4|false|"not-a-date"'
    ) -join "`n"
    $uptimeResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $uptimeComposeJson -InspectOutput $uptimeInspect -Json -RequireHealthy -IncludeUptime
    $uptimeDocument = Read-StatusFixtureJson $uptimeResult "enabled status uptime"
    Assert-StatusFixture ($uptimeResult.ExitCode -eq 0 -and $uptimeDocument.status -ceq "HEALTHY" -and $uptimeDocument.healthy -eq $true) "Uptime diagnostics changed healthy status or -RequireHealthy exit behavior. stdout=$($uptimeResult.Stdout); stderr=$($uptimeResult.Stderr)"
    foreach ($serviceName in @("postgres", "signaling", "coturn")) {
      $row = @($uptimeDocument.services | Where-Object { $_.name -ceq $serviceName })
      $actualStartedAtUtc = if ($row.Count -eq 1 -and $row[0].startedAtUtc -is [DateTime]) {
        $row[0].startedAtUtc.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
      } elseif ($row.Count -eq 1) { [string]$row[0].startedAtUtc } else { "" }
      Assert-StatusFixture ($row.Count -eq 1 -and $actualStartedAtUtc -ceq $expectedStartedAtUtc -and
        $row[0].uptimeSeconds -is [System.ValueType] -and $row[0].uptimeSeconds -ge 1770 -and $row[0].uptimeSeconds -le 1830) "Running $serviceName uptime was missing or outside the synthetic 30-minute window. stdout=$($uptimeResult.Stdout)"
    }
    $invalidDateRow = @($uptimeDocument.services | Where-Object { $_.name -ceq "caddy" })
    Assert-StatusFixture ($invalidDateRow.Count -eq 1 -and $null -eq $invalidDateRow[0].startedAtUtc -and $null -eq $invalidDateRow[0].uptimeSeconds) "Invalid StartedAt was not reported as unknown. stdout=$($uptimeResult.Stdout)"
    Assert-UptimeInspect $uptimeResult.Calls $uptimeIds "Enabled status uptime"
    Assert-StatusFixture (!$uptimeResult.Transcript.Contains($secret) -and !$uptimeResult.Transcript.Contains("not-a-date")) "Uptime status leaked a raw timestamp or synthetic secret."
    Write-Host "PASS running uptime is reported from one inspect and invalid time stays unknown without changing health"

    $stoppedRows = @($uptimeRows)
    $stoppedRows[2] = [ordered]@{ ID = $uptimeIds[2]; Service = "coturn"; State = "exited"; Health = "" }
    $stoppedComposeJson = ConvertTo-Json -InputObject $stoppedRows -Compress -Depth 4
    $stoppedResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $stoppedComposeJson -InspectOutput $uptimeInspect -Json -IncludeUptime
    $stoppedDocument = Read-StatusFixtureJson $stoppedResult "stopped status uptime"
    $stoppedRow = @($stoppedDocument.services | Where-Object { $_.name -ceq "coturn" })
    Assert-StatusFixture ($stoppedResult.ExitCode -eq 0 -and $stoppedDocument.status -ceq "DEGRADED" -and $stoppedDocument.healthy -eq $false -and
      $stoppedRow.Count -eq 1 -and $null -eq $stoppedRow[0].startedAtUtc -and $null -eq $stoppedRow[0].uptimeSeconds) "Stopped-service uptime must be unknown while preserving the existing informational degraded result. stdout=$($stoppedResult.Stdout)"
    Assert-UptimeInspect $stoppedResult.Calls $uptimeIds "Stopped status uptime"
    Write-Host "PASS stopped service uptime is unknown and existing informational health behavior remains"
    return
  }
  if ($QueryTimeoutOnly) {
    Assert-BoundedComposeQueryTimeout $powerShellExecutable $timeoutComposeJson
    return
  }
  if ($OomKilledOnly) {
    $oomKilledIds = @("0123456789ab", "123456789abc", "23456789abcd", "3456789abcde")
    $oomKilledComposeJson = @(
      [ordered]@{ ID = $oomKilledIds[0]; Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ ID = $oomKilledIds[1]; Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ ID = $oomKilledIds[2]; Service = "coturn"; State = "running"; Health = "healthy" },
      [ordered]@{ ID = $oomKilledIds[3]; Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4
    $inspectOutput = "0|true`n3|false`n12|invalid`n99"

    $textResult = Invoke-StatusFixture -ComposeJson $oomKilledComposeJson -InspectOutput $inspectOutput -Parameters @{ RequireHealthy = $true }
    Assert-StatusFixture ($null -eq $textResult.Failure -and (Get-StatusFixtureTranscript $textResult) -match "Deployment runtime services: HEALTHY") "Text status with OOM metadata must preserve the existing healthy exit behavior. Output=$(Get-StatusFixtureTranscript $textResult)"
    $textOomWarnings = @((Get-StatusFixtureTranscript $textResult) -split "`n" | Where-Object { $_ -match '^WARNING: .*out-of-memory killer' })
    Assert-StatusFixture ($textOomWarnings.Count -eq 1 -and $textOomWarnings[0] -match '^WARNING: postgres container was previously killed by the out-of-memory killer') "Text status must warn once for the running OOM-killed postgres service, without warnings for false or unknown metadata. Output=$(Get-StatusFixtureTranscript $textResult)"
    foreach ($expected in @(
      "postgres: state=running; health=healthy; status=not reported; restartCount=0; oomKilled=True",
      "signaling: state=running; health=healthy; status=not reported; restartCount=3; oomKilled=False",
      "coturn: state=running; health=healthy; status=not reported; restartCount=12; oomKilled=unknown",
      "caddy: state=running; health=healthy; status=not reported; restartCount=99; oomKilled=unknown"
    )) {
      Assert-StatusFixture ((Get-StatusFixtureTranscript $textResult).Contains($expected)) "Text OOM status omitted or misreported '$expected'. Output=$(Get-StatusFixtureTranscript $textResult)"
    }
    Assert-StatusFixture (($textResult.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr,inspect") "Text OOM status changed the Docker call sequence."
    Assert-RestartInspect $textResult.Calls $oomKilledIds "Text OOM status"
    Write-Host "PASS text status reports true, false, and unknown OOM metadata without changing health"

    $jsonResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $oomKilledComposeJson -InspectOutput $inspectOutput -Json -RequireHealthy
    $jsonDocument = Read-StatusFixtureJson $jsonResult "OOM-killed JSON status"
    Assert-StatusFixture ($jsonResult.ExitCode -eq 0 -and $jsonDocument.status -ceq "HEALTHY" -and $jsonDocument.healthy -eq $true) "Invalid or missing OOM metadata changed the healthy JSON gate. stdout=$($jsonResult.Stdout); stderr=$($jsonResult.Stderr)"
    $jsonOomWarnings = @($jsonDocument.warnings | Where-Object { $_.code -ceq "container_oom_killed" })
    Assert-StatusFixture ($jsonOomWarnings.Count -eq 1 -and $jsonOomWarnings[0].service -ceq "postgres") "JSON status must warn once for the running OOM-killed postgres service, without warnings for false or unknown metadata. stdout=$($jsonResult.Stdout)"
    foreach ($expected in @(
      @{ Name = "postgres"; Value = $true; IsNull = $false },
      @{ Name = "signaling"; Value = $false; IsNull = $false },
      @{ Name = "coturn"; Value = $null; IsNull = $true },
      @{ Name = "caddy"; Value = $null; IsNull = $true }
    )) {
      $row = @($jsonDocument.services | Where-Object { $_.name -ceq $expected.Name })
      $property = if ($row.Count -eq 1) { $row[0].PSObject.Properties["oomKilled"] } else { $null }
      Assert-StatusFixture ($null -ne $property) "JSON OOM status omitted the oomKilled field for $($expected.Name). stdout=$($jsonResult.Stdout)"
      if ($expected.IsNull) {
        Assert-StatusFixture ($null -eq $property.Value) "JSON OOM status did not use null for unknown $($expected.Name) metadata. stdout=$($jsonResult.Stdout)"
      } else {
        Assert-StatusFixture ($property.Value -is [bool] -and $property.Value -eq $expected.Value) "JSON OOM status returned the wrong boolean for $($expected.Name). stdout=$($jsonResult.Stdout)"
      }
    }
    Assert-StatusFixture (($jsonResult.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr,inspect") "JSON OOM status changed the Docker call sequence."
    Assert-RestartInspect $jsonResult.Calls $oomKilledIds "JSON OOM status"
    Write-Host "PASS JSON status emits boolean/null OOM metadata and keeps HEALTHY/exit-0 semantics"
    return
  }

  $statusResult = Invoke-StatusFixture -ComposeJson $statusJson -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
  }
  Assert-StatusFixture ($null -eq $statusResult.Failure) "A valid status query failed unexpectedly: $($statusResult.Failure.Exception.Message)"
  Assert-StatusFixture (($statusResult.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr,inspect") "Status phases must validate config, probe Docker Engine, query Compose, then inspect container restart counts exactly in order."
  $validatedEnv = [System.IO.Path]::GetFullPath($customEnv)
  $validatedCompose = [System.IO.Path]::GetFullPath($customCompose)
  $verifierCall = @($statusResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StatusFixture ($verifierCall.Count -eq 1 -and $verifierCall[0].envFile -ceq $validatedEnv -and $verifierCall[0].composeFile -ceq $validatedCompose -and $verifierCall[0].projectNameSpecified -and $verifierCall[0].projectName -ceq "tenant_one") "The validator did not receive the resolved custom paths and selected project name."
  $statusCall = @($statusResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($statusCall.Count -eq 1) "The entry point did not issue exactly one status query."
  Assert-StatusQuery @($statusCall[0].arguments) $validatedEnv $validatedCompose "Custom-path status query" "tenant_one"
  Assert-RestartInspect $statusResult.Calls @("456789abcdef", "56789abcdef0", "6789abcdef01") "Custom-path status restart counts"
  $transcript = Get-StatusFixtureTranscript $statusResult
  foreach ($expected in @("postgres", "signaling", "coturn", "running", "healthy", "unhealthy", "exited")) {
    Assert-StatusFixture ($transcript -match [regex]::Escape($expected)) "Service status output omitted '$expected'."
  }
  Assert-StatusFixture (!$transcript.Contains("services are healthy") -and !$transcript.Contains("Deployment: HEALTHY")) "The output claimed the deployment was healthy despite an unhealthy/stopped service."
  Assert-StatusFixture (!$transcript.Contains($secret)) "The status path exposed a secret from validation output, Compose stderr, or status JSON."
  Write-Host "PASS custom config paths flow through validation and read-only Compose ps; unhealthy/stopped services are shown without an overall healthy claim or secret leakage"

  $jsonLines = @(
    '{"Service":"postgres","State":"running","Health":"healthy"}',
    '{"Service":"signaling","State":"running","Health":"healthy"}',
    '{"Service":"coturn","State":"running","Health":"healthy"}',
    '{"Service":"caddy","State":"running","Health":"healthy"}'
  ) -join "`n"
  $healthyResult = Invoke-StatusFixture -ComposeJson $jsonLines
  Assert-StatusFixture ($null -eq $healthyResult.Failure) "Newline-delimited Compose JSON status failed unexpectedly: $($healthyResult.Failure.Exception.Message)"
  Assert-StatusFixture (([string]::Join("`n", [string[]]$healthyResult.Output)) -match "Deployment runtime services: HEALTHY") "All four running and healthy services were not recognized."
  Write-Host "PASS newline-delimited Compose JSON status records are parsed"

  $defaultResult = Invoke-StatusFixture -ComposeJson $statusJson
  Assert-StatusFixture ($null -eq $defaultResult.Failure) "Default deployment paths failed unexpectedly: $($defaultResult.Failure.Exception.Message)"
  Assert-StatusFixture (($defaultResult.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr,inspect") "Default deployment status phases ran out of order."
  $defaultEnvPath = [System.IO.Path]::GetFullPath($defaultEnv)
  $defaultComposePath = [System.IO.Path]::GetFullPath($defaultCompose)
  $defaultVerifierCall = @($defaultResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StatusFixture ($defaultVerifierCall.Count -eq 1 -and $defaultVerifierCall[0].envFile -ceq $defaultEnvPath -and $defaultVerifierCall[0].composeFile -ceq $defaultComposePath) "The validator did not receive the default deployment paths."
  $defaultStatusCall = @($defaultResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($defaultStatusCall.Count -eq 1) "The default entry point did not issue exactly one status query."
  Assert-StatusQuery @($defaultStatusCall[0].arguments) $defaultEnvPath $defaultComposePath "Default-path status query"
  Assert-RestartInspect $defaultResult.Calls @("456789abcdef", "56789abcdef0", "6789abcdef01") "Default-path status restart counts"

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidProjectResult = Invoke-StatusFixture -Parameters @{ ProjectName = $invalidProjectName }
    Assert-StatusFixture ($null -ne $invalidProjectResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-StatusFixture ($invalidProjectResult.Calls.Count -eq 0) "Docker or config validation was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before verifier or Docker"

  $secondProjectResult = Invoke-StatusFixture -ComposeJson $statusJson -Parameters @{ ProjectName = "tenant_two" }
  Assert-StatusFixture ($null -eq $secondProjectResult.Failure) "A second explicit project name failed unexpectedly."
  $secondVerifier = @($secondProjectResult.Calls | Where-Object kind -CEQ "verify")
  $secondStatus = @($secondProjectResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($secondVerifier.Count -eq 1 -and $secondVerifier[0].projectNameSpecified -and $secondVerifier[0].projectName -ceq "tenant_two") "The second project name did not reach config validation."
  Assert-StatusQuery @($secondStatus[0].arguments) $defaultEnvPath $defaultComposePath "Second Compose project" "tenant_two"
  Assert-RestartInspect $secondProjectResult.Calls @("456789abcdef", "56789abcdef0", "6789abcdef01") "Second project status restart counts"
  Write-Host "PASS a second project name selects a separate Compose status project"
  Write-Host "PASS default paths reach validation and the read-only status query"

  $engineFailure = Invoke-StatusFixture -EngineExit 19
  Assert-StatusFixture ($null -ne $engineFailure.Failure) "An unavailable Docker Engine was accepted."
  Assert-StatusFixture (($engineFailure.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine") "The status query continued after Docker Engine preflight failed."
  $engineTranscript = Get-StatusFixtureTranscript $engineFailure
  Assert-StatusFixture (!$engineTranscript.Contains($secret) -and $engineTranscript -match "(?i)Docker Desktop" -and $engineTranscript -match "(?i)context") "The Engine failure did not provide a sanitized actionable hint."
  Write-Host "PASS Docker Engine failure is actionable, redacted, and stops before Compose ps"

  $validationFailure = Invoke-StatusFixture -VerifyExit 23
  Assert-StatusFixture ($null -ne $validationFailure.Failure) "Invalid deployment configuration was accepted."
  Assert-StatusFixture (($validationFailure.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify") "Docker was invoked after deployment validation failed."
  Assert-StatusFixture (!(Get-StatusFixtureTranscript $validationFailure).Contains($secret)) "Validation failure output exposed its synthetic secret diagnostic."
  Write-Host "PASS deployment configuration validation failure stops before Docker"

  $composeFailure = Invoke-StatusFixture -ComposeExit 37 -ComposeJson $statusJson
  Assert-StatusFixture ($null -ne $composeFailure.Failure) "A failed Compose status query was accepted."
  Assert-StatusFixture (($composeFailure.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr") "Compose status failure ran unexpected follow-up phases."
  $composeTranscript = Get-StatusFixtureTranscript $composeFailure
  Assert-StatusFixture ($composeTranscript -match "(?i)(37|status query failed|could not read)") "Compose failure did not provide a fixed failure hint or exit code."
  Assert-StatusFixture (!$composeTranscript.Contains($secret)) "Compose stderr leaked a synthetic credential."
  Write-Host "PASS Compose status errors are nonzero, sanitized, and non-mutating"

  if ($SignalingReplicasOnly) {
    $healthyReplicas = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json -RequireHealthy
    $healthyReplicasDocument = Read-StatusFixtureJson $healthyReplicas "single signaling replica JSON status"
    Assert-StatusFixture ($healthyReplicas.ExitCode -eq 0 -and $healthyReplicasDocument.status -ceq "HEALTHY" -and $healthyReplicasDocument.healthy -eq $true) "One running signaling instance with healthy required services must remain HEALTHY. stdout=$($healthyReplicas.Stdout)"
    Assert-StatusFixture ($null -ne $healthyReplicasDocument.PSObject.Properties["warnings"] -and @($healthyReplicasDocument.warnings).Count -eq 0) "One signaling instance must emit an empty warnings array. stdout=$($healthyReplicas.Stdout)"
    $healthyReplicaStatusCall = @($healthyReplicas.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
    Assert-StatusFixture ($healthyReplicaStatusCall.Count -eq 1) "Single-replica status must make one Compose status query."
    Assert-StatusQuery @($healthyReplicaStatusCall[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Single-replica status query"
    Write-Host "PASS one healthy running signaling instance has no replica warning and passes -RequireHealthy"

    $multipleReplicasJson = @(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4
    $multipleReplicas = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $multipleReplicasJson -Json
    $multipleReplicasDocument = Read-StatusFixtureJson $multipleReplicas "multiple signaling replica JSON status"
    $replicaWarnings = @($multipleReplicasDocument.warnings | Where-Object { $_.code -ceq "multiple_signaling_replicas" })
    Assert-StatusFixture ($multipleReplicas.ExitCode -eq 0 -and $multipleReplicasDocument.status -ceq "DEGRADED" -and $multipleReplicasDocument.healthy -eq $false) "Multiple running signaling instances must be informational DEGRADED without -RequireHealthy. stdout=$($multipleReplicas.Stdout)"
    Assert-StatusFixture ($replicaWarnings.Count -eq 1 -and $replicaWarnings[0].message -match "active sessions are held in process memory" -and $replicaWarnings[0].message -match "single signaling instance") "Multiple running signaling instances must return the fixed memory-session warning. stdout=$($multipleReplicas.Stdout)"
    Write-Host "PASS multiple running signaling instances add a stable warning and mark JSON status DEGRADED"

    $requiredMultipleReplicas = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $multipleReplicasJson -Json -RequireHealthy
    $requiredMultipleReplicasDocument = Read-StatusFixtureJson $requiredMultipleReplicas "required multiple signaling replica JSON status"
    $requiredReplicaWarnings = @($requiredMultipleReplicasDocument.warnings | Where-Object { $_.code -ceq "multiple_signaling_replicas" })
    Assert-StatusFixture ($requiredMultipleReplicas.ExitCode -ne 0 -and $requiredMultipleReplicasDocument.status -ceq "DEGRADED" -and $requiredMultipleReplicasDocument.healthy -eq $false) "-Json -RequireHealthy must reject multiple running signaling instances. stdout=$($requiredMultipleReplicas.Stdout)"
    Assert-StatusFixture ($requiredReplicaWarnings.Count -eq 1) "-Json -RequireHealthy must preserve the multiple-replica warning in its JSON result. stdout=$($requiredMultipleReplicas.Stdout)"
    Write-Host "PASS -Json -RequireHealthy rejects multiple running signaling instances and retains the warning"

    $humanMultipleReplicas = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $multipleReplicasJson
    Assert-StatusFixture ($humanMultipleReplicas.ExitCode -eq 0 -and $humanMultipleReplicas.Transcript -match "Deployment runtime services: DEGRADED") "Human-readable multiple-replica status should remain informational and DEGRADED. output=$($humanMultipleReplicas.Transcript)"
    Assert-StatusFixture ($humanMultipleReplicas.Transcript -match "WARNING: More than one signaling container is running; active sessions are held in process memory\. Use a single signaling instance\.") "Human-readable status omitted the fixed multiple-replica warning. output=$($humanMultipleReplicas.Transcript)"
    Write-Host "PASS human-readable status shows the multiple-replica warning"

    $stoppedExtraReplicasJson = @(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "exited"; Health = "" },
      [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4
    $stoppedExtraReplicas = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $stoppedExtraReplicasJson -Json
    $stoppedExtraDocument = Read-StatusFixtureJson $stoppedExtraReplicas "stopped extra signaling replica JSON status"
    $stoppedExtraWarnings = @($stoppedExtraDocument.warnings | Where-Object { $_.code -ceq "multiple_signaling_replicas" })
    Assert-StatusFixture ($stoppedExtraReplicas.ExitCode -eq 0 -and $stoppedExtraDocument.status -ceq "DEGRADED" -and $stoppedExtraDocument.healthy -eq $false) "The stopped extra signaling instance should retain the existing informational DEGRADED result. stdout=$($stoppedExtraReplicas.Stdout)"
    Assert-StatusFixture ($stoppedExtraWarnings.Count -eq 0) "A stopped extra signaling instance must not trigger the multiple-running-replicas warning. stdout=$($stoppedExtraReplicas.Stdout)"
    Write-Host "PASS one running and one stopped signaling instance does not trigger a multiple-running-replica warning"

    return
  }

  $healthyGate = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -RequireHealthy
  Assert-StatusFixture ($healthyGate.ExitCode -eq 0 -and $healthyGate.Transcript -match "Deployment runtime services: HEALTHY") "-RequireHealthy must succeed when every required service is healthy. Exit=$($healthyGate.ExitCode); output=$($healthyGate.Transcript)"
  Assert-StatusFixture ($healthyGate.Transcript -notmatch '(?i)\bexitCode\s*=') "Human-readable status invented an exitCode when Compose omitted it. Output=$($healthyGate.Transcript)"
  $healthyGateStatusCall = @($healthyGate.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($healthyGateStatusCall.Count -eq 1) "-RequireHealthy did not issue exactly one Compose status query."
  Assert-StatusQuery @($healthyGateStatusCall[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Healthy gate status query"
  Write-Host "PASS -RequireHealthy succeeds for all healthy runtime services"

  $gateCases = @(
    @{ Name = "missing required service"; Json = (@(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4) },
    @{ Name = "stopped required service"; Json = (@(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "coturn"; State = "exited"; Health = "" },
      [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4) },
    @{ Name = "unhealthy required service"; Json = (@(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "unhealthy" },
      [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4) }
  )
  foreach ($gateCase in $gateCases) {
    $gateResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCase.Json -RequireHealthy
    Assert-StatusFixture ($gateResult.ExitCode -ne 0 -and $gateResult.Transcript -match "Deployment runtime services: DEGRADED") "-RequireHealthy must report DEGRADED and exit nonzero for $($gateCase.Name). Exit=$($gateResult.ExitCode); output=$($gateResult.Transcript)"
    $statusCall = @($gateResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
    Assert-StatusFixture ($statusCall.Count -eq 1) "The $($gateCase.Name) health gate did not issue exactly one status query."
    Assert-StatusQuery @($statusCall[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "The $($gateCase.Name) health gate"
    Write-Host "PASS -RequireHealthy rejects $($gateCase.Name) as DEGRADED without mutating services"
  }

  $informationalDegraded = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCases[0].Json
  Assert-StatusFixture ($informationalDegraded.ExitCode -eq 0 -and $informationalDegraded.Transcript -match "Deployment runtime services: DEGRADED") "A degraded status without -RequireHealthy must remain informational. Exit=$($informationalDegraded.ExitCode); output=$($informationalDegraded.Transcript)"
  Write-Host "PASS degraded status remains informational without -RequireHealthy"

  $jsonHealthy = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json
  $jsonHealthyDocument = Read-StatusFixtureJson $jsonHealthy "healthy JSON status"
  Assert-StatusFixture ($jsonHealthy.ExitCode -eq 0) "Healthy JSON status exited nonzero: $($jsonHealthy.ExitCode); stderr=$($jsonHealthy.Stderr)"
  Assert-StatusFixture ($jsonHealthyDocument.status -ceq "HEALTHY" -and $jsonHealthyDocument.healthy -eq $true -and $jsonHealthyDocument.nextAction.code -ceq "none" -and $jsonHealthyDocument.nextAction.operation -ceq "none" -and $jsonHealthyDocument.nextAction.requiresExplicitUserAction -eq $false) "Healthy JSON status did not report HEALTHY/healthy=true with no required next action. stdout=$($jsonHealthy.Stdout)"
  Assert-StatusFixture ($jsonHealthyDocument.healthEndpoint.status -ceq "not_checked") "JSON status without an endpoint did not report healthEndpoint.status=not_checked. stdout=$($jsonHealthy.Stdout)"
  $jsonExpectedServices = @("postgres", "signaling", "coturn", "caddy")
  foreach ($serviceName in $jsonExpectedServices) {
    $serviceRow = @($jsonHealthyDocument.services | Where-Object { $_.name -ceq $serviceName })
    Assert-StatusFixture ($serviceRow.Count -eq 1 -and $serviceRow[0].required -eq $true -and $serviceRow[0].present -eq $true -and $serviceRow[0].state -ceq "running" -and $serviceRow[0].health -ceq "healthy") "Healthy JSON status omitted or misreported required service '$serviceName'. stdout=$($jsonHealthy.Stdout)"
    Assert-StatusFixture ($null -eq $serviceRow[0].PSObject.Properties["exitCode"]) "JSON status invented an exitCode for '$serviceName' when Compose omitted it. stdout=$($jsonHealthy.Stdout)"
  }
  Assert-StatusFixture (!$jsonHealthy.Stdout.Contains($secret) -and !$jsonHealthy.Stdout.Contains("synthetic diagnostic")) "Healthy JSON status exposed synthetic secrets or diagnostics. stdout=$($jsonHealthy.Stdout)"
  Write-Host "PASS -Json emits parseable healthy service state with endpoint not_checked"

  $exitCodeComposeJson = @(
    [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "coturn"; State = "exited"; Health = ""; ExitCode = 137 },
    [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
  ) | ConvertTo-Json -Compress -Depth 4
  $humanExitCode = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $exitCodeComposeJson
  Assert-StatusFixture ($humanExitCode.ExitCode -eq 0 -and $humanExitCode.Transcript -match "Deployment runtime services: DEGRADED") "A non-required-health status with an exited service must remain informational and DEGRADED. Exit=$($humanExitCode.ExitCode); output=$($humanExitCode.Transcript)"
  Assert-StatusFixture ($humanExitCode.Transcript -match '(?im)^\s*coturn:.*\bexitCode=137\b') "Human-readable status did not display Compose ExitCode 137 for coturn. Output=$($humanExitCode.Transcript)"
  Write-Host "PASS human-readable status shows an observed exit code and does not invent missing values"

  $jsonExitCode = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $exitCodeComposeJson -Json
  $jsonExitCodeDocument = Read-StatusFixtureJson $jsonExitCode "exit-code JSON status"
  Assert-StatusFixture ($jsonExitCode.ExitCode -eq 0 -and $jsonExitCodeDocument.status -ceq "DEGRADED" -and $jsonExitCodeDocument.healthy -eq $false) "Including an exit code changed the existing degraded health classification or informational exit behavior. stdout=$($jsonExitCode.Stdout)"
  $coturnExitCodeRow = @($jsonExitCodeDocument.services | Where-Object { $_.name -ceq "coturn" })
  $coturnExitCodeProperty = if ($coturnExitCodeRow.Count -eq 1) { $coturnExitCodeRow[0].PSObject.Properties["exitCode"] } else { $null }
  Assert-StatusFixture ($null -ne $coturnExitCodeProperty -and $coturnExitCodeProperty.Value -is [System.ValueType] -and $coturnExitCodeProperty.Value -eq 137) "JSON status did not preserve Compose ExitCode 137 as a number. stdout=$($jsonExitCode.Stdout)"
  foreach ($serviceName in @("postgres", "signaling", "caddy")) {
    $serviceRow = @($jsonExitCodeDocument.services | Where-Object { $_.name -ceq $serviceName })
    Assert-StatusFixture ($serviceRow.Count -eq 1 -and $null -eq $serviceRow[0].PSObject.Properties["exitCode"]) "JSON status fabricated an exitCode for '$serviceName' when Compose omitted it. stdout=$($jsonExitCode.Stdout)"
  }
  Write-Host "PASS -Json includes numeric Compose exitCode and preserves service health classification"

  $restartCountIds = @("0123456789ab", "123456789abc", "23456789abcd", "3456789abcde")
  $restartCountComposeJson = @(
    [ordered]@{ ID = $restartCountIds[0]; Service = "postgres"; State = "running"; Health = "healthy" },
    [ordered]@{ ID = $restartCountIds[1]; Service = "signaling"; State = "running"; Health = "healthy" },
    [ordered]@{ ID = $restartCountIds[2]; Service = "coturn"; State = "running"; Health = "healthy" },
    [ordered]@{ ID = $restartCountIds[3]; Service = "caddy"; State = "running"; Health = "healthy" }
  ) | ConvertTo-Json -Compress -Depth 4
  $restartCountOutput = "0`n3`n12`n99"
  $restartCountHuman = Invoke-StatusFixture -ComposeJson $restartCountComposeJson -InspectOutput $restartCountOutput -Parameters @{ RequireHealthy = $true }
  Assert-StatusFixture ($null -eq $restartCountHuman.Failure) "Healthy services with restart counts failed the existing -RequireHealthy gate. Output=$(Get-StatusFixtureTranscript $restartCountHuman)"
  Assert-RestartInspect $restartCountHuman.Calls $restartCountIds "Text restart counts"
  $restartCountTranscript = Get-StatusFixtureTranscript $restartCountHuman
  foreach ($expectedCount in @("postgres: state=running; health=healthy; status=not reported; restartCount=0", "signaling: state=running; health=healthy; status=not reported; restartCount=3", "coturn: state=running; health=healthy; status=not reported; restartCount=12", "caddy: state=running; health=healthy; status=not reported; restartCount=99")) {
    Assert-StatusFixture ($restartCountTranscript.Contains($expectedCount)) "Text status omitted or misreported a container restart count: '$expectedCount'. Output=$restartCountTranscript"
  }
  Write-Host "PASS text status displays numeric restart counts from one batched read-only inspect without changing health classification"

  $restartCountJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $restartCountComposeJson -InspectOutput $restartCountOutput -Json -RequireHealthy
  $restartCountJsonDocument = Read-StatusFixtureJson $restartCountJson "restart-count JSON status"
  Assert-StatusFixture ($restartCountJson.ExitCode -eq 0 -and $restartCountJsonDocument.status -ceq "HEALTHY" -and $restartCountJsonDocument.healthy -eq $true) "Nonzero restart counts changed the healthy JSON gate. stdout=$($restartCountJson.Stdout)"
  foreach ($expected in @(@{ Name = "postgres"; Count = 0 }, @{ Name = "signaling"; Count = 3 }, @{ Name = "coturn"; Count = 12 }, @{ Name = "caddy"; Count = 99 })) {
    $row = @($restartCountJsonDocument.services | Where-Object { $_.name -ceq $expected.Name })
    $countProperty = if ($row.Count -eq 1) { $row[0].PSObject.Properties["restartCount"] } else { $null }
    Assert-StatusFixture ($null -ne $countProperty -and $countProperty.Value -is [System.ValueType] -and $countProperty.Value -eq $expected.Count) "JSON did not preserve numeric restartCount=$($expected.Count) for $($expected.Name). stdout=$($restartCountJson.Stdout)"
  }
  Assert-RestartInspect $restartCountJson.Calls $restartCountIds "JSON restart counts"
  Write-Host "PASS -Json emits numeric restartCount values and keeps the existing healthy exit behavior"

  $restartCountMismatch = Invoke-StatusFixture -ComposeJson $restartCountComposeJson -InspectOutput "0`n3`n12" -Parameters @{ RequireHealthy = $true }
  Assert-StatusFixture ($null -eq $restartCountMismatch.Failure -and (Get-StatusFixtureTranscript $restartCountMismatch) -match "Deployment runtime services: HEALTHY") "A restart-count/ID count mismatch changed the healthy gate. Output=$(Get-StatusFixtureTranscript $restartCountMismatch)"
  Assert-StatusFixture ((Get-StatusFixtureTranscript $restartCountMismatch) -match '(?im)^\s*postgres:.*restartCount=unknown' -and (Get-StatusFixtureTranscript $restartCountMismatch) -match '(?im)^\s*signaling:.*restartCount=unknown') "A mismatched inspect result did not report unknown restart counts. Output=$(Get-StatusFixtureTranscript $restartCountMismatch)"
  Assert-RestartInspect $restartCountMismatch.Calls $restartCountIds "Mismatched restart counts"
  Write-Host "PASS mismatched inspect result reports unknown without affecting -RequireHealthy"

  $restartCountInspectFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $restartCountComposeJson -InspectExit 37 -InspectOutput $restartCountOutput -Json -RequireHealthy
  $restartCountInspectFailureDocument = Read-StatusFixtureJson $restartCountInspectFailure "failed restart-count inspect JSON status"
  Assert-StatusFixture ($restartCountInspectFailure.ExitCode -eq 0 -and $restartCountInspectFailureDocument.status -ceq "HEALTHY" -and $restartCountInspectFailureDocument.healthy -eq $true) "A failed read-only inspect changed the existing healthy JSON gate. stdout=$($restartCountInspectFailure.Stdout); stderr=$($restartCountInspectFailure.Stderr)"
  foreach ($serviceName in @("postgres", "signaling", "coturn", "caddy")) {
    $row = @($restartCountInspectFailureDocument.services | Where-Object { $_.name -ceq $serviceName })
    $countProperty = if ($row.Count -eq 1) { $row[0].PSObject.Properties["restartCount"] } else { $null }
    Assert-StatusFixture ($null -ne $countProperty -and $null -eq $countProperty.Value) "Failed inspect did not report an unknown JSON restartCount for $serviceName. stdout=$($restartCountInspectFailure.Stdout)"
  }
  Assert-RestartInspect $restartCountInspectFailure.Calls $restartCountIds "Failed restart-count inspect"
  Write-Host "PASS failed inspect reports unknown counts without changing the healthy JSON gate"

  $jsonDegraded = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCases[0].Json -Json
  $jsonDegradedDocument = Read-StatusFixtureJson $jsonDegraded "degraded JSON status"
  Assert-StatusFixture ($jsonDegraded.ExitCode -eq 0) "Degraded JSON status without -RequireHealthy exited nonzero: $($jsonDegraded.ExitCode); stderr=$($jsonDegraded.Stderr)"
  Assert-StatusFixture ($jsonDegradedDocument.status -ceq "DEGRADED" -and $jsonDegradedDocument.healthy -eq $false) "Degraded JSON status did not report DEGRADED/healthy=false. stdout=$($jsonDegraded.Stdout)"
  $missingServiceRow = @($jsonDegradedDocument.services | Where-Object { $_.name -ceq "caddy" })
  Assert-StatusFixture ($missingServiceRow.Count -eq 1 -and $missingServiceRow[0].required -eq $true -and $missingServiceRow[0].present -eq $false) "Degraded JSON status did not represent the missing required caddy service. stdout=$($jsonDegraded.Stdout)"
  Assert-StatusFixture ($jsonDegradedDocument.healthEndpoint.status -ceq "not_checked") "Degraded JSON status without an endpoint did not report not_checked. stdout=$($jsonDegraded.Stdout)"
  Assert-StatusFixture (!$jsonDegraded.Stdout.Contains($secret) -and !$jsonDegraded.Stdout.Contains("synthetic diagnostic")) "Degraded JSON status exposed synthetic secrets or diagnostics. stdout=$($jsonDegraded.Stdout)"
  Write-Host "PASS -Json emits parseable degraded service state without changing default exit behavior"

  $jsonRequiredDegraded = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCases[0].Json -Json -RequireHealthy
  $jsonRequiredDegradedDocument = Read-StatusFixtureJson $jsonRequiredDegraded "required degraded JSON status"
  Assert-StatusFixture ($jsonRequiredDegraded.ExitCode -ne 0) "-Json -RequireHealthy accepted degraded services. stdout=$($jsonRequiredDegraded.Stdout)"
  Assert-StatusFixture ($jsonRequiredDegradedDocument.status -ceq "DEGRADED" -and $jsonRequiredDegradedDocument.healthy -eq $false) "-Json -RequireHealthy did not emit the degraded document before failing. stdout=$($jsonRequiredDegraded.Stdout)"
  Write-Host "PASS -Json -RequireHealthy emits degraded JSON before nonzero exit"

  $jsonHealthProbeUrl = "https://health.example.test/healthz"
  $jsonEndpointHealthy = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $jsonHealthProbeUrl -Json -RequireHealthy
  $jsonEndpointHealthyDocument = Read-StatusFixtureJson $jsonEndpointHealthy "healthy endpoint JSON status"
  Assert-StatusFixture ($jsonEndpointHealthy.ExitCode -eq 0 -and $jsonEndpointHealthyDocument.status -ceq "HEALTHY" -and $jsonEndpointHealthyDocument.healthy -eq $true -and $jsonEndpointHealthyDocument.healthEndpoint.status -ceq "healthy" -and $jsonEndpointHealthyDocument.healthEndpoint.diagnostic -ceq "healthy") "-Json did not include a healthy HTTPS endpoint result. stdout=$($jsonEndpointHealthy.Stdout)"
  Write-Host "PASS -Json includes healthy HTTPS endpoint result"

  $jsonEndpointFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $jsonHealthProbeUrl -HealthStatus 503 -HealthBody '{"status":"unavailable"}' -Json -RequireHealthy
  $jsonEndpointFailureDocument = Read-StatusFixtureJson $jsonEndpointFailure "failed endpoint JSON status"
  Assert-StatusFixture ($jsonEndpointFailure.ExitCode -ne 0 -and $jsonEndpointFailureDocument.status -ceq "DEGRADED" -and $jsonEndpointFailureDocument.healthy -eq $false -and $jsonEndpointFailureDocument.healthEndpoint.status -ceq "unhealthy") "-Json -RequireHealthy did not represent the failed endpoint as DEGRADED/unhealthy. stdout=$($jsonEndpointFailure.Stdout)"
  Assert-StatusFixture (!$jsonEndpointFailure.Stdout.Contains($secret) -and !$jsonEndpointFailure.Stdout.Contains("unavailable")) "Failed endpoint JSON exposed response content or secrets. stdout=$($jsonEndpointFailure.Stdout)"
  Write-Host "PASS -Json -RequireHealthy emits unhealthy endpoint JSON before nonzero exit"

  $jsonEngineFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -EngineExit 19 -Json
  $jsonEngineFailureDocument = Read-StatusFixtureJson $jsonEngineFailure "Docker engine error JSON status"
  Assert-StatusFixture ($jsonEngineFailure.ExitCode -ne 0 -and $jsonEngineFailureDocument.status -ceq "ERROR" -and $jsonEngineFailureDocument.healthy -eq $false) "JSON Docker engine failure did not emit ERROR/healthy=false with nonzero exit. stdout=$($jsonEngineFailure.Stdout)"
  Assert-StatusFixture (!$jsonEngineFailure.Stdout.Contains($secret) -and !$jsonEngineFailure.Stdout.Contains("raw engine diagnostic")) "JSON Docker engine error exposed raw diagnostics. stdout=$($jsonEngineFailure.Stdout)"
  Write-Host "PASS -Json sanitizes Docker engine errors"

  $jsonComposeFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeExit 37 -ComposeJson $statusJson -Json
  $jsonComposeFailureDocument = Read-StatusFixtureJson $jsonComposeFailure "Compose query error JSON status"
  Assert-StatusFixture ($jsonComposeFailure.ExitCode -ne 0 -and $jsonComposeFailureDocument.status -ceq "ERROR" -and $jsonComposeFailureDocument.healthy -eq $false) "JSON Compose query failure did not emit ERROR/healthy=false with nonzero exit. stdout=$($jsonComposeFailure.Stdout)"
  Assert-StatusFixture (!$jsonComposeFailure.Stdout.Contains($secret) -and !$jsonComposeFailure.Stdout.Contains("raw compose diagnostic")) "JSON Compose query error exposed raw diagnostics. stdout=$($jsonComposeFailure.Stdout)"
  Write-Host "PASS -Json sanitizes Compose query errors"

  $missingEnvJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -EnvFile "missing.env" -Json
  Assert-StatusJsonError $missingEnvJson "missing env JSON status" "env_file_not_found"
  Assert-StatusFixture ($missingEnvJson.Calls.Count -eq 0) "Missing env JSON status called the validator or Docker before rejecting the file."
  Write-Host "PASS -Json classifies a missing env file before external operations"

  $missingComposeJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeFile "missing-compose.yml" -Json
  Assert-StatusJsonError $missingComposeJson "missing Compose JSON status" "compose_file_not_found"
  Assert-StatusFixture ($missingComposeJson.Calls.Count -eq 0) "Missing Compose JSON status called the validator or Docker before rejecting the file."
  Write-Host "PASS -Json classifies a missing Compose file before external operations"

  $dockerCliMissingJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -HideDockerCli -Json
  Assert-StatusJsonError $dockerCliMissingJson "missing Docker CLI JSON status" "docker_cli_not_found"
  $dockerCliMissingPhases = ($dockerCliMissingJson.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join ","
  Assert-StatusFixture ([string]::IsNullOrEmpty($dockerCliMissingPhases)) "Missing Docker CLI JSON status called the validator or Docker. phases=$dockerCliMissingPhases"
  Write-Host "PASS -Json classifies an unavailable Docker CLI before validation or Docker calls"

  $configFailureJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -VerifyExit 23 -Json
  Assert-StatusJsonError $configFailureJson "config validation JSON status" "config_validation_failed"
  $configFailurePhases = ($configFailureJson.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join ","
  Assert-StatusFixture ($configFailurePhases -ceq "verify") "Config validation JSON status called Docker after validation failed. phases=$configFailurePhases"
  Write-Host "PASS -Json classifies configuration validation failure without Docker"

  $engineFailureJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -EngineExit 19 -Json
  Assert-StatusJsonError $engineFailureJson "Docker Engine JSON status" "docker_engine_unavailable"
  $engineFailurePhases = ($engineFailureJson.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join ","
  Assert-StatusFixture ($engineFailurePhases -ceq "verify,engine") "Docker Engine JSON status continued after the read-only engine probe failed. phases=$engineFailurePhases"
  Write-Host "PASS -Json classifies Docker Engine unavailability"

  $composeFailureJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeExit 37 -ComposeJson $statusJson -Json
  Assert-StatusJsonError $composeFailureJson "Compose query JSON status" "compose_status_query_failed"
  $composeFailurePhases = ($composeFailureJson.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join ","
  Assert-StatusFixture ($composeFailurePhases -ceq "verify,engine,status,compose-stderr") "Compose query JSON status issued an unexpected follow-up phase. phases=$composeFailurePhases"
  Write-Host "PASS -Json classifies a failed Compose status query"

  Assert-BoundedComposeQueryTimeout $powerShellExecutable $timeoutComposeJson

  foreach ($invalidComposeOutput in @(
    @{ Name = "malformed JSON"; Value = "not-json" },
    @{ Name = "missing required state"; Value = '{"Service":"postgres","Health":"healthy"}' }
  )) {
    $invalidComposeJson = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $invalidComposeOutput.Value -Json
    Assert-StatusJsonError $invalidComposeJson "$($invalidComposeOutput.Name) Compose JSON status" "compose_status_invalid_json"
    $invalidComposePhases = ($invalidComposeJson.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join ","
    Assert-StatusFixture ($invalidComposePhases -ceq "verify,engine,status,compose-stderr") "$($invalidComposeOutput.Name) Compose JSON status issued an unexpected follow-up phase. phases=$invalidComposePhases"
    Write-Host "PASS -Json classifies $($invalidComposeOutput.Name) Compose output"
  }

  $healthSource = [System.IO.File]::ReadAllText($healthHelperSource) + [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "self-hosted-health-endpoint-worker.ps1"))
  $healthProbeUrl = "https://health.example.test/healthz"
  $healthProbeHealthy = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -RequireHealthy
  Assert-StatusFixture ($healthProbeHealthy.ExitCode -eq 0 -and $healthProbeHealthy.Transcript -match "HTTPS /healthz endpoint: HEALTHY" -and $healthProbeHealthy.Transcript -match "Deployment runtime services: HEALTHY") "HTTP 200 with the expected JSON status must pass the health gate. Exit=$($healthProbeHealthy.ExitCode); output=$($healthProbeHealthy.Transcript)"
  $healthCall = @($healthProbeHealthy.Calls | Where-Object kind -CEQ "health")
  Assert-StatusFixture ($healthCall.Count -eq 1 -and $healthCall[0].method -ceq "GET" -and $healthCall[0].uri -ceq $healthProbeUrl) "The supplied health URL was not queried exactly once with GET."
  Assert-StatusFixture (!$healthCall[0].allowAutoRedirect -and !$healthCall[0].useDefaultCredentials -and $healthCall[0].credentialsNull -and !$healthCall[0].authorizationPresent) "The health request enabled redirects or sent credentials."
  Assert-StatusFixture (!$healthProbeHealthy.Transcript.Contains($secret)) "A successful probe leaked synthetic sensitive text."
  Write-Host "PASS HTTPS health endpoint accepts only the expected anonymous GET response"

  $healthFailures = @(
    @{ Name = "non-200 response"; Status = 503; Body = '{"status":"unavailable"}'; Failure = "" },
    @{ Name = "malformed JSON response"; Status = 200; Body = "not-json"; Failure = "" },
    @{ Name = "unexpected JSON status"; Status = 200; Body = '{"status":"unavailable"}'; Failure = "" },
    @{ Name = "redirect response"; Status = 302; Body = '{"status":"ok"}'; Failure = "" },
    @{ Name = "TLS validation failure"; Status = 200; Body = '{"status":"ok"}'; Failure = "tls" },
    @{ Name = "request timeout"; Status = 200; Body = '{"status":"ok"}'; Failure = "timeout" }
  )
  foreach ($healthFailureCase in $healthFailures) {
    $failedProbe = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthStatus $healthFailureCase.Status -HealthBody $healthFailureCase.Body -HealthFailure $healthFailureCase.Failure -RequireHealthy
    $failedTranscript = $failedProbe.Transcript
    Assert-StatusFixture ($failedProbe.ExitCode -ne 0 -and $failedTranscript -match "HTTPS /healthz endpoint: UNHEALTHY" -and $failedTranscript -match "Deployment runtime services: DEGRADED") "-RequireHealthy must reject $($healthFailureCase.Name) as DEGRADED. Exit=$($failedProbe.ExitCode); output=$failedTranscript"
    Assert-StatusFixture (!$failedTranscript.Contains($secret) -and $failedTranscript -notmatch "synthetic TLS validation failure|synthetic certificate chain failure|synthetic health request timeout") "The failed probe exposed raw response or transport diagnostics for $($healthFailureCase.Name)."
    $failedCall = @($failedProbe.Calls | Where-Object kind -CEQ "health")
    Assert-StatusFixture ($failedCall.Count -eq 1 -and !$failedCall[0].allowAutoRedirect -and !$failedCall[0].useDefaultCredentials -and $failedCall[0].credentialsNull -and !$failedCall[0].authorizationPresent) "The $($healthFailureCase.Name) case violated request security settings."
    Write-Host "PASS -RequireHealthy rejects $($healthFailureCase.Name) without exposing diagnostics"
  }

  $blockedHealthClock = [System.Diagnostics.Stopwatch]::StartNew()
  $blockedHealth = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthFailure "hang" -RequireHealthy
  $blockedHealthClock.Stop()
  # Windows PowerShell 5.1 can take a small additional interval to reap the
  # killed worker after the production helper's eight-second endpoint deadline.
  # The fixture process itself already has a twelve-second hard timeout.
  Assert-StatusFixture (!$blockedHealth.HarnessTimedOut -and $blockedHealth.ElapsedMilliseconds -lt 12000) "A stuck HTTPS health worker exceeded the bounded status-script process window. Elapsed=$($blockedHealth.ElapsedMilliseconds)ms"
  Assert-StatusFixture ($blockedHealth.ExitCode -ne 0 -and $blockedHealth.Transcript -match "HTTPS /healthz endpoint: UNHEALTHY" -and $blockedHealth.Transcript -match "Deployment runtime services: DEGRADED") "A stuck HTTPS health worker did not produce bounded degraded status and a nonzero -RequireHealthy result. Exit=$($blockedHealth.ExitCode); output=$($blockedHealth.Transcript)"
  Assert-StatusFixture (!$blockedHealth.Transcript.Contains($healthProbeUrl) -and !$blockedHealth.Transcript.Contains($secret)) "A stuck HTTPS health worker exposed the endpoint URL or a synthetic secret."
  Write-Host ("PASS stuck HTTPS worker returns DEGRADED within the hard deadline ({0:N2}s)" -f $blockedHealthClock.Elapsed.TotalSeconds)

  $informationalBlockedHealth = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthFailure "hang"
  Assert-StatusFixture (!$informationalBlockedHealth.HarnessTimedOut -and $informationalBlockedHealth.ExitCode -eq 0 -and $informationalBlockedHealth.Transcript -match "Deployment runtime services: DEGRADED") "A stuck endpoint without -RequireHealthy did not remain bounded and informational. Exit=$($informationalBlockedHealth.ExitCode); output=$($informationalBlockedHealth.Transcript)"
  Write-Host "PASS stuck HTTPS worker remains informational without -RequireHealthy"

  $informationalHealthFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthStatus 503 -HealthBody '{"status":"unavailable"}'
  Assert-StatusFixture ($informationalHealthFailure.ExitCode -eq 0 -and $informationalHealthFailure.Transcript -match "HTTPS /healthz endpoint: UNHEALTHY" -and $informationalHealthFailure.Transcript -match "Deployment runtime services: DEGRADED") "A failed endpoint without -RequireHealthy must remain informational. Exit=$($informationalHealthFailure.ExitCode); output=$($informationalHealthFailure.Transcript)"
  Write-Host "PASS endpoint failure remains informational without -RequireHealthy"

  $noHealthProbe = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson
  Assert-StatusFixture ($noHealthProbe.ExitCode -eq 0 -and $noHealthProbe.Transcript -notmatch "HTTPS /healthz endpoint") "The default status command unexpectedly performed or reported an HTTPS request."
  Assert-StatusFixture (@($noHealthProbe.Calls | Where-Object kind -CEQ "health").Count -eq 0) "The default status command issued an HTTPS request without an explicit URL."
  Write-Host "PASS omitted URL performs no HTTP request"

  $invalidHealthUrl = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl "http://health.example.test/healthz"
  Assert-StatusFixture ($invalidHealthUrl.ExitCode -ne 0 -and $invalidHealthUrl.Transcript -match "absolute HTTPS URL") "A non-HTTPS health URL must be rejected. Exit=$($invalidHealthUrl.ExitCode); output=$($invalidHealthUrl.Transcript)"
  Assert-StatusFixture ($invalidHealthUrl.Calls.Count -eq 0) "An invalid health URL must fail before querying services or making HTTP requests."
  Write-Host "PASS HTTP health URL is rejected before any external operation"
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
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-status-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
