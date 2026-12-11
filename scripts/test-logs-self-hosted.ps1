param([switch]$DockerTimeoutOnly, [switch]$NativeOutputOnly, [switch]$TimestampsOnly, [switch]$NoColorOnly, [switch]$UntilOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "logs-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The self-hosted logs entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-logs-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "logs-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "calls.jsonl"
$environmentNames = @(
  "REMOTEASSIST_LOGS_SELF_HOSTED_LOG",
  "REMOTEASSIST_LOGS_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_LOGS_SELF_HOSTED_ENGINE_EXIT",
  "REMOTEASSIST_LOGS_SELF_HOSTED_COMPOSE_EXIT",
  "REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG",
  "REMOTEASSIST_LOGS_SELF_HOSTED_HANG_PHASE",
  "REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET",
  "REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_DELAY_SECONDS"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-LogsFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Assert-LogsJsonRecords([object[]]$Output, [string]$CaseName) {
  Assert-LogsFixture ($Output.Count -gt 0) "$CaseName emitted no JSON log records."
  $records = @()
  foreach ($item in $Output) {
    $jsonLine = [string]$item
    try {
      $record = ConvertFrom-Json -InputObject $jsonLine -ErrorAction Stop
    } catch {
      throw "$CaseName emitted a non-JSON output line: $jsonLine"
    }
    Assert-LogsFixture ($record -and $record.PSObject.Properties.Name -contains "line" -and $record.line -is [string]) "$CaseName JSON output must contain a string line property."
    $records += $record
  }
  return $records
}

function Read-LogsFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-LogsFixture([int]$EngineExit = 0, [int]$ComposeExit = 0, [hashtable]$Parameters = @{}, [int]$VerifyExit = 0) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_LOGS_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_LOGS_SELF_HOSTED_ENGINE_EXIT = [string]$EngineExit
  $env:REMOTEASSIST_LOGS_SELF_HOSTED_COMPOSE_EXIT = [string]$ComposeExit
  $failure = $null
  $output = New-Object 'System.Collections.Generic.List[object]'
  try {
    & $fixtureScript @Parameters *>&1 | ForEach-Object { [void]$output.Add($_) }
  } catch {
    $failure = $_
  }
  return @{ Failure = $failure; Output = $output.ToArray(); Calls = @(Read-LogsFixtureCalls $logPath) }
}

function Get-LogsFixturePhase($Call) {
  if ($Call.kind -ceq "verify") { return "verify" }
  $arguments = @($Call.arguments | ForEach-Object { [string]$_ })
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") { return "engine" }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose" -and $arguments -contains "logs") { return "logs" }
  return "unexpected"
}

function Get-LogsOptionValue([object[]]$Arguments, [string]$Option, [string]$CaseName) {
  $positions = @()
  for ($i = 0; $i -lt $Arguments.Count; $i++) {
    if ([string]$Arguments[$i] -ceq $Option) { $positions += $i }
  }
  Assert-LogsFixture ($positions.Count -eq 1) "$CaseName must contain $Option exactly once."
  $position = [int]$positions[0]
  Assert-LogsFixture ($position + 1 -lt $Arguments.Count) "$CaseName omitted the value for $Option."
  return [string]$Arguments[$position + 1]
}

function Read-LogsTimeoutFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-LogsDockerTimeoutFixture([string]$HangPhase, [string]$ExecutablePath, [string]$HarnessPath, [string]$EnvPath, [string]$ComposePath, [bool]$Follow = $false, [bool]$Json = $false, [int]$ComposeExit = 0) {
  [System.IO.File]::WriteAllText($env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG, "", [System.Text.UTF8Encoding]::new($false))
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
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SCRIPT"] = $fixtureScript
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_ENV"] = $EnvPath
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_COMPOSE"] = $ComposePath
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG"] = $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_HANG_PHASE"] = $HangPhase
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET"] = $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_DELAY_SECONDS"] = $env:REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_DELAY_SECONDS
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_MODE"] = [string]$Follow
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_JSON_MODE"] = [string]$Json
  $startInfo.EnvironmentVariables["REMOTEASSIST_LOGS_SELF_HOSTED_COMPOSE_EXIT"] = [string]$ComposeExit

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start the bounded logs timeout fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(12000)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $clock.Stop()
    $stdout = if ($stdoutTask.Wait(1000)) { $stdoutTask.GetAwaiter().GetResult().Trim() } else { "" }
    $stderr = if ($stderrTask.Wait(1000)) { $stderrTask.GetAwaiter().GetResult().Trim() } else { "" }
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      ElapsedMilliseconds = $clock.ElapsedMilliseconds
      Stdout = $stdout
      Stderr = $stderr
      Calls = @(Read-LogsTimeoutFixtureCalls $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG)
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-LogsCommand(
  [object[]]$Arguments,
  [string]$ExpectedEnvFile,
  [string]$ExpectedComposeFile,
  [string]$ExpectedTail,
  [bool]$ExpectedFollow,
  [string[]]$ExpectedServices,
  [string]$CaseName,
  [object]$ExpectedSince = $null,
  [object]$ExpectedProjectName = $null,
  [object]$ExpectedTimestamps = $null,
  [object]$ExpectedNoColor = $null,
  [object]$ExpectedUntil = $null
) {
  Assert-LogsFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "$CaseName did not invoke Docker Compose."
  Assert-LogsFixture ((Get-LogsOptionValue $Arguments "--env-file" $CaseName) -ceq $ExpectedEnvFile) "$CaseName did not use the expected env file."
  Assert-LogsFixture ((Get-LogsOptionValue $Arguments "-f" $CaseName) -ceq $ExpectedComposeFile) "$CaseName did not use the expected Compose file."

  $logsPositions = @()
  for ($i = 0; $i -lt $Arguments.Count; $i++) {
    if ([string]$Arguments[$i] -ceq "logs") { $logsPositions += $i }
  }
  Assert-LogsFixture ($logsPositions.Count -eq 1) "$CaseName must issue exactly one Compose logs operation."
  $logsIndex = [int]$logsPositions[0]
  $projectNameIndex = [Array]::IndexOf([object[]]$Arguments, "--project-name")
  if ($null -eq $ExpectedProjectName) {
    Assert-LogsFixture ($projectNameIndex -eq -1) "$CaseName unexpectedly overrode the Compose project name."
  } else {
    Assert-LogsFixture ($projectNameIndex -ge 0 -and $projectNameIndex + 1 -lt $logsIndex -and $Arguments[$projectNameIndex + 1] -ceq $ExpectedProjectName) "$CaseName did not select the expected Compose project before logs."
  }
  Assert-LogsFixture ((Get-LogsOptionValue $Arguments "--tail" $CaseName) -ceq $ExpectedTail) "$CaseName did not pass the requested log tail count."
  Assert-LogsFixture ((@($Arguments | Where-Object { [string]$_ -ceq "--follow" }).Count -eq [int]$ExpectedFollow)) "$CaseName used the wrong follow-mode setting."

  $sincePositions = @()
  for ($i = 0; $i -lt $Arguments.Count; $i++) {
    if ([string]$Arguments[$i] -ceq "--since") { $sincePositions += $i }
  }
  if ($null -eq $ExpectedSince) {
    Assert-LogsFixture ($sincePositions.Count -eq 0) "$CaseName unexpectedly added a log time filter."
  } else {
    Assert-LogsFixture ($sincePositions.Count -eq 1) "$CaseName must contain --since exactly once."
    Assert-LogsFixture ((Get-LogsOptionValue $Arguments "--since" $CaseName) -ceq [string]$ExpectedSince) "$CaseName did not pass the requested log time filter."
  }

  $untilPositions = @()
  for ($i = 0; $i -lt $Arguments.Count; $i++) {
    if ([string]$Arguments[$i] -ceq "--until") { $untilPositions += $i }
  }
  if ($null -eq $ExpectedUntil) {
    Assert-LogsFixture ($untilPositions.Count -eq 0) "$CaseName unexpectedly added an upper log time filter."
  } else {
    Assert-LogsFixture ($untilPositions.Count -eq 1) "$CaseName must contain --until exactly once."
    Assert-LogsFixture ((Get-LogsOptionValue $Arguments "--until" $CaseName) -ceq [string]$ExpectedUntil) "$CaseName did not pass the requested upper log time filter."
  }

  $timestampPositions = @()
  for ($i = 0; $i -lt $Arguments.Count; $i++) {
    if ([string]$Arguments[$i] -ceq "--timestamps") { $timestampPositions += $i }
  }
  if ($null -ne $ExpectedTimestamps) {
    $expectedTimestampCount = if ([bool]$ExpectedTimestamps) { 1 } else { 0 }
    Assert-LogsFixture ($timestampPositions.Count -eq $expectedTimestampCount) "$CaseName used the wrong --timestamps setting."
    if ([bool]$ExpectedTimestamps) {
      $timestampIndex = [int]$timestampPositions[0]
      Assert-LogsFixture ($timestampIndex -gt $logsIndex) "$CaseName placed --timestamps before the Compose logs operation."
    }
  }

  $noColorPositions = @()
  for ($i = 0; $i -lt $Arguments.Count; $i++) {
    if ([string]$Arguments[$i] -ceq "--no-color") { $noColorPositions += $i }
  }
  if ($null -ne $ExpectedNoColor) {
    $expectedNoColorCount = if ([bool]$ExpectedNoColor) { 1 } else { 0 }
    Assert-LogsFixture ($noColorPositions.Count -eq $expectedNoColorCount) "$CaseName used the wrong --no-color setting."
    if ([bool]$ExpectedNoColor) {
      Assert-LogsFixture ([int]$noColorPositions[0] -gt $logsIndex) "$CaseName placed --no-color before the Compose logs operation."
    }
  }

  $tailIndex = [Array]::IndexOf([object[]]$Arguments, "--tail")
  Assert-LogsFixture ($tailIndex -gt $logsIndex) "$CaseName placed the tail limit before the logs operation."
  $tailValueIndex = $tailIndex + 1
  Assert-LogsFixture ($tailValueIndex -lt $Arguments.Count) "$CaseName omitted the tail value."
  $actualServices = @()
  if (($logsIndex + 1) -lt $Arguments.Count) {
    $composeLogArguments = @($Arguments[($logsIndex + 1)..($Arguments.Count - 1)] | ForEach-Object { [string]$_ })
    for ($i = 0; $i -lt $composeLogArguments.Count; $i++) {
      switch ($composeLogArguments[$i]) {
        "--tail" { $i++ }
        "--follow" { }
        "--since" { $i++ }
        "--until" { $i++ }
        "--timestamps" { }
        "--no-color" { }
        default { $actualServices += $composeLogArguments[$i] }
      }
    }
  }
  Assert-LogsFixture (($actualServices -join "`n") -ceq ($ExpectedServices -join "`n")) "$CaseName passed the wrong service list."

  $readOnlyOperations = @("logs")
  $composeVerbIndex = $logsIndex
  Assert-LogsFixture ($Arguments[$composeVerbIndex] -in $readOnlyOperations) "$CaseName issued a non-read-only Compose operation."
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ kind = "docker"; arguments = $arguments }
  [System.IO.File]::AppendAllText(
    $env:REMOTEASSIST_LOGS_SELF_HOSTED_LOG,
    (ConvertTo-Json -InputObject $record -Compress -Depth 4) + [Environment]::NewLine,
    [System.Text.UTF8Encoding]::new($false)
  )
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_LOGS_SELF_HOSTED_ENGINE_EXIT
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose" -and $arguments -contains "logs") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_LOGS_SELF_HOSTED_COMPOSE_EXIT
    @(
      "2026-12-10T00:00:00Z service=signaling event=started synthetic-log-line"
      "DATABASE_URL=postgres://dbuser:mock_db_pw_Q8m2N7v5@database:5432/remoteassist"
      "TURN_SECRET=mock_turn_secret_C4p9W2h6"
      "JWT_SECRET=mock_jwt_secret_X7n3K5r8"
      "REFRESH_TOKEN=mock_refresh_token_M2v6J9q4"
      "https://loguser:mock_url_pw_A5k8R1t3@logs.example.test/healthz"
    ) | ForEach-Object { Write-Output $_ }
    if ($global:LASTEXITCODE -ne 0) {
      Write-Error -Message "synthetic compose failure token=mock_stderr_token_P3s7L0w2" -ErrorAction Continue
    }
    return
  }
  throw "Unexpected Docker mock command."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  $boundedDockerHelper = Join-Path $PSScriptRoot "self-hosted-health.ps1"
  if (!(Test-Path -LiteralPath $boundedDockerHelper -PathType Leaf)) { throw "The shared bounded Docker helper is missing." }
  Copy-Item -LiteralPath $boundedDockerHelper -Destination (Join-Path $fixtureScripts "self-hosted-health.ps1")
$verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$record = [ordered]@{ kind = "verify"; envFile = $EnvFile; composeFile = $ComposeFile; projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName"); projectName = $ProjectName }
[System.IO.File]::AppendAllText(
  $env:REMOTEASSIST_LOGS_SELF_HOSTED_LOG,
  (ConvertTo-Json -InputObject $record -Compress -Depth 4) + [Environment]::NewLine,
  [System.Text.UTF8Encoding]::new($false)
)
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_LOGS_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_LOGS_SELF_HOSTED_LOG = $logPath

  $defaultEnvPath = [System.IO.Path]::GetFullPath($defaultEnv)
  $defaultComposePath = [System.IO.Path]::GetFullPath($defaultCompose)

  if ($NoColorOnly) {
    $defaultNoColorResult = Invoke-LogsFixture
    Assert-LogsFixture ($null -eq $defaultNoColorResult.Failure) "Default logs failed unexpectedly during the no-color fixture."
    $defaultNoColorCall = @($defaultNoColorResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($defaultNoColorCall.Count -eq 1) "Default no-color fixture did not issue exactly one logs operation."
    Assert-LogsCommand @($defaultNoColorCall[0].arguments) $defaultEnvPath $defaultComposePath "200" $false @() "Default logs omit no-color" $null $null $null $false
    Write-Host "PASS default logs omit --no-color"

    $noColorResult = Invoke-LogsFixture -Parameters @{
      NoColor = $true
      Follow = $true
      Json = $true
      Service = @("signaling")
      Tail = 17
    }
    Assert-LogsFixture ($null -eq $noColorResult.Failure) "No-color followed JSON logs failed unexpectedly."
    $noColorCall = @($noColorResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($noColorCall.Count -eq 1) "No-color logs did not issue exactly one logs operation."
    $noColorArguments = @($noColorCall[0].arguments | ForEach-Object { [string]$_ })
    Assert-LogsCommand $noColorArguments $defaultEnvPath $defaultComposePath "17" $true @("signaling") "No-color followed JSON logs" $null $null $null $true
    $noColorPositions = @()
    for ($index = 0; $index -lt $noColorArguments.Count; $index++) {
      if ($noColorArguments[$index] -ceq "--no-color") { $noColorPositions += $index }
    }
    $logsIndex = [Array]::IndexOf([object[]]$noColorArguments, "logs")
    $serviceIndex = [Array]::IndexOf([object[]]$noColorArguments, "signaling")
    Assert-LogsFixture ($noColorPositions.Count -eq 1 -and [int]$noColorPositions[0] -gt $logsIndex -and [int]$noColorPositions[0] -lt $serviceIndex) "--no-color was not placed once between logs and service selection."
    $noColorRecords = @(Assert-LogsJsonRecords @($noColorResult.Output) "No-color followed JSON logs")
    $noColorText = [string]::Join("`n", [string[]]@($noColorRecords | ForEach-Object { $_.line }))
    Assert-LogsFixture ($noColorText.Contains("event=started synthetic-log-line") -and
      !$noColorText.Contains("mock_turn_secret_C4p9W2h6") -and
      !$noColorText.Contains("mock_jwt_secret_X7n3K5r8") -and
      !$noColorText.Contains("mock_refresh_token_M2v6J9q4")) "No-color JSON logs lost ordinary output or leaked a synthetic credential."
    Write-Host "PASS -NoColor reaches followed JSON logs once before services, with JSON output and redaction intact"
    return
  }

  if ($TimestampsOnly) {
    $defaultTimestampResult = Invoke-LogsFixture
    Assert-LogsFixture ($null -eq $defaultTimestampResult.Failure) "Default logs failed unexpectedly during the timestamps fixture."
    $defaultTimestampCall = @($defaultTimestampResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($defaultTimestampCall.Count -eq 1) "Default timestamps fixture did not issue exactly one logs operation."
    Assert-LogsCommand @($defaultTimestampCall[0].arguments) $defaultEnvPath $defaultComposePath "200" $false @() "Default logs omit timestamps" $null $null $false
    $defaultTimestampOutput = [string]::Join("`n", [string[]]$defaultTimestampResult.Output)
    Assert-LogsFixture ($defaultTimestampOutput.Contains("event=started synthetic-log-line") -and
      !$defaultTimestampOutput.Contains("mock_turn_secret_C4p9W2h6")) "Default timestamps fixture changed normal output or leaked a synthetic secret."
    Write-Host "PASS default logs omit --timestamps and preserve redaction"

    $timestampResult = Invoke-LogsFixture -Parameters @{
      Timestamps = $true
      Follow = $true
      Json = $true
      Service = @("signaling")
      Tail = 23
    }
    Assert-LogsFixture ($null -eq $timestampResult.Failure) "Timestamped followed JSON logs failed unexpectedly."
    $timestampCall = @($timestampResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($timestampCall.Count -eq 1) "Timestamped logs did not issue exactly one logs operation."
    $timestampArguments = @($timestampCall[0].arguments | ForEach-Object { [string]$_ })
    Assert-LogsCommand $timestampArguments $defaultEnvPath $defaultComposePath "23" $true @("signaling") "Timestamped followed JSON logs" $null $null $true
    $timestampRecords = @(Assert-LogsJsonRecords @($timestampResult.Output) "Timestamped followed JSON logs")
    $timestampText = [string]::Join("`n", [string[]]@($timestampRecords | ForEach-Object { $_.line }))
    Assert-LogsFixture ($timestampText.Contains("event=started synthetic-log-line") -and
      !$timestampText.Contains("mock_turn_secret_C4p9W2h6") -and
      !$timestampText.Contains("mock_jwt_secret_X7n3K5r8") -and
      !$timestampText.Contains("mock_refresh_token_M2v6J9q4")) "Timestamped JSON logs lost ordinary output or leaked a synthetic credential."
    $timestampsIndex = [Array]::IndexOf([object[]]$timestampArguments, "--timestamps")
    $signalingIndex = [Array]::IndexOf([object[]]$timestampArguments, "signaling")
    Assert-LogsFixture ($timestampsIndex -ge 0 -and $signalingIndex -gt $timestampsIndex) "--timestamps was not placed before the requested service."
    Write-Host "PASS -Timestamps reaches followed JSON logs once, before services, with redaction intact"
    return
  }

  if ($UntilOnly) {
    $defaultUntilResult = Invoke-LogsFixture
    Assert-LogsFixture ($null -eq $defaultUntilResult.Failure) "Default logs failed unexpectedly during the until fixture."
    $defaultUntilCall = @($defaultUntilResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($defaultUntilCall.Count -eq 1) "Default until fixture did not issue exactly one logs operation."
    Assert-LogsCommand @($defaultUntilCall[0].arguments) $defaultEnvPath $defaultComposePath "200" $false @() "Default logs omit until"
    Write-Host "PASS default logs omit --until"

    $untilResult = Invoke-LogsFixture -Parameters @{
      Since = "2h"
      Until = "30m"
      Follow = $true
      Json = $true
      Service = @("signaling")
      Tail = 19
    }
    Assert-LogsFixture ($null -eq $untilResult.Failure) "Logs with both -Since and -Until failed unexpectedly."
    $untilCall = @($untilResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($untilCall.Count -eq 1) "Since/until logs did not issue exactly one Compose logs operation."
    $untilArguments = @($untilCall[0].arguments | ForEach-Object { [string]$_ })
    Assert-LogsCommand $untilArguments $defaultEnvPath $defaultComposePath "19" $true @("signaling") "Follow JSON logs with since and until" "2h" $null $null $null "30m"
    $logsIndex = [Array]::IndexOf([object[]]$untilArguments, "logs")
    $untilIndex = [Array]::IndexOf([object[]]$untilArguments, "--until")
    $serviceIndex = [Array]::IndexOf([object[]]$untilArguments, "signaling")
    Assert-LogsFixture ($untilIndex -gt $logsIndex -and $serviceIndex -gt ($untilIndex + 1)) "--until was not passed once between logs and the selected service."
    $untilRecords = @(Assert-LogsJsonRecords @($untilResult.Output) "Follow JSON logs with since and until")
    $untilText = [string]::Join("`n", [string[]]@($untilRecords | ForEach-Object { $_.line }))
    Assert-LogsFixture ($untilText.Contains("event=started synthetic-log-line") -and
      !$untilText.Contains("mock_turn_secret_C4p9W2h6") -and
      !$untilText.Contains("mock_jwt_secret_X7n3K5r8") -and
      !$untilText.Contains("mock_refresh_token_M2v6J9q4")) "Upper-filtered JSON logs lost ordinary output or leaked a synthetic credential."
    Write-Host "PASS -Until 30m combines with -Since 2h for followed JSON logs and preserves redaction"

    foreach ($rangeCase in @(
      @{ Name = "reversed"; Since = "30m"; Until = "2h"; Json = $false },
      @{ Name = "equal across units"; Since = "60m"; Until = "1h"; Json = $true }
    )) {
      $invalidRangeResult = Invoke-LogsFixture -Parameters @{ Since = $rangeCase.Since; Until = $rangeCase.Until; Json = $rangeCase.Json }
      Assert-LogsFixture ($null -ne $invalidRangeResult.Failure) "The $($rangeCase.Name) log time range was accepted."
      Assert-LogsFixture ($invalidRangeResult.Failure.Exception.Message -ceq "Invalid log time range. Since must be greater than Until so the start precedes the end.") "The $($rangeCase.Name) log time range did not return the fixed validation error."
      Assert-LogsFixture ($invalidRangeResult.Calls.Count -eq 0) "The $($rangeCase.Name) log time range reached configuration validation or Docker."
      Assert-LogsFixture ($invalidRangeResult.Output.Count -eq 0) "The $($rangeCase.Name) log time range emitted log records before rejecting the input."
      Write-Host "PASS $($rangeCase.Name) log time range fails before validation or Docker"
    }

    foreach ($singleFilter in @("Since", "Until")) {
      $singleParameters = @{}
      $singleParameters[$singleFilter] = "30m"
      $singleResult = Invoke-LogsFixture -Parameters $singleParameters
      Assert-LogsFixture ($null -eq $singleResult.Failure) "A single -$singleFilter time filter failed unexpectedly."
      $singleCall = @($singleResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
      Assert-LogsFixture ($singleCall.Count -eq 1) "A single -$singleFilter filter did not issue exactly one Compose logs operation."
      $expectedSince = if ($singleFilter -ceq "Since") { "30m" } else { $null }
      $expectedUntil = if ($singleFilter -ceq "Until") { "30m" } else { $null }
      Assert-LogsCommand @($singleCall[0].arguments) $defaultEnvPath $defaultComposePath "200" $false @() "Single -$singleFilter filter" $expectedSince $null $null $null $expectedUntil
      Write-Host "PASS single -$singleFilter filter remains compatible"
    }

    foreach ($invalidUntil in @("0m", "30d")) {
      $invalidResult = Invoke-LogsFixture -Parameters @{ Until = $invalidUntil }
      Assert-LogsFixture ($null -ne $invalidResult.Failure) "Invalid -Until '$invalidUntil' was accepted."
      Assert-LogsFixture ($invalidResult.Calls.Count -eq 0) "Docker was called for invalid -Until '$invalidUntil'."
      Write-Host "PASS invalid -Until $invalidUntil fails before Docker"
    }
    return
  }

  if ($DockerTimeoutOnly -or $NativeOutputOnly) {
    $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG = Join-Path $fixtureRoot "timeout-calls.jsonl"
    $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET = "SYNTHETIC_LOGS_TIMEOUT_SECRET_8b61"
    $env:REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_DELAY_SECONDS = "2"
    $mockDockerPath = Join-Path $fixtureScripts "docker.exe"
    $mockDockerSourcePath = Join-Path $fixtureScripts "docker-timeout-fixture.cs"
    $timeoutHarnessPath = Join-Path $fixtureScripts "invoke-logs-timeout-fixture.ps1"
    $mockDockerSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class RemoteAssistLogsTimeoutDockerFixture {
  private static string Quote(string value) {
    return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t") + "\"";
  }

  private static string GetPhase(string[] args) {
    if (args.Length == 1 && args[0] == "info") return "engine";
    if (Array.IndexOf(args, "logs") >= 0) return "logs";
    return "unexpected";
  }

  public static int Main(string[] args) {
    string phase = GetPhase(args);
    string callLog = Environment.GetEnvironmentVariable("REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_LOG");
    StringBuilder encodedArguments = new StringBuilder();
    for (int i = 0; i < args.Length; i++) {
      if (i > 0) encodedArguments.Append(',');
      encodedArguments.Append(Quote(args[i]));
    }
    string record = "{\"phase\":" + Quote(phase) + ",\"pid\":" + Process.GetCurrentProcess().Id + ",\"arguments\":[" + encodedArguments + "]}" + Environment.NewLine;
    File.AppendAllText(callLog, record, new UTF8Encoding(false));

    string secret = Environment.GetEnvironmentVariable("REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET");
    if (phase == Environment.GetEnvironmentVariable("REMOTEASSIST_LOGS_SELF_HOSTED_HANG_PHASE")) {
      Console.WriteLine(secret + " stdout diagnostic");
      Console.Error.WriteLine(secret + " stderr diagnostic");
      Thread.Sleep(TimeSpan.FromMinutes(1));
      return 0;
    }
    if (phase == "logs" && Array.IndexOf(args, "--follow") >= 0) {
      Console.WriteLine("service=signaling event=stream-started");
      Thread.Sleep(TimeSpan.FromSeconds(Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_DELAY_SECONDS"))));
      Console.WriteLine("service=signaling event=stream-continued-after-query-timeout");
    } else if (phase == "logs") {
      Console.WriteLine("service=signaling event=stdout-record token=" + secret);
      Console.Error.WriteLine("service=signaling event=stderr-record token=" + secret);
      return Int32.Parse(Environment.GetEnvironmentVariable("REMOTEASSIST_LOGS_SELF_HOSTED_COMPOSE_EXIT"));
    }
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
  $parameters = @{
    EnvFile = $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_ENV
    ComposeFile = $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_COMPOSE
    DockerTimeoutSeconds = 1
  }
  if ($env:REMOTEASSIST_LOGS_SELF_HOSTED_FOLLOW_MODE -ceq "True") {
    $parameters.Follow = $true
  }
  if ($env:REMOTEASSIST_LOGS_SELF_HOSTED_JSON_MODE -ceq "True") {
    $parameters.Json = $true
  }
  & $env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SCRIPT @parameters *>&1 | ForEach-Object { [string]$_ } | Write-Output
  exit 0
} catch {
  Write-Output ("FIXTURE_ERROR: " + $_.Exception.Message)
  exit 7
}
'@
    [System.IO.File]::WriteAllText($timeoutHarnessPath, $timeoutHarness, [System.Text.UTF8Encoding]::new($false))

    if ($NativeOutputOnly) {
      foreach ($case in @(
        @{ Name = "successful JSON logs"; Json = $true; ComposeExit = 0; ExpectedExit = 0 },
        @{ Name = "failed plain-text logs"; Json = $false; ComposeExit = 9; ExpectedExit = 7 }
      )) {
        $result = Invoke-LogsDockerTimeoutFixture "" $mockDockerPath $timeoutHarnessPath $defaultEnvPath $defaultComposePath $false $case.Json $case.ComposeExit
        Assert-LogsFixture (!$result.TimedOut -and $result.ExitCode -eq $case.ExpectedExit) "$($case.Name) returned an unexpected wrapper exit code."
        Assert-LogsFixture ($result.Stdout.Contains("event=stdout-record token=[REDACTED]")) "$($case.Name) lost or failed to redact the native stdout record."
        Assert-LogsFixture ($result.Stdout.Contains("event=stderr-record token=[REDACTED]")) "$($case.Name) lost or failed to redact the native stderr record."
        Assert-LogsFixture (!$result.Stdout.Contains($env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET) -and [string]::IsNullOrEmpty($result.Stderr)) "$($case.Name) exposed unsanitized native output."
        if ($case.Json) {
          $records = @(Assert-LogsJsonRecords @($result.Stdout -split "`r?`n") $case.Name)
          Assert-LogsFixture ($records.Count -eq 2) "$($case.Name) must emit both native streams as individual JSON records; got $($records.Count): $($result.Stdout)"
        } else {
          Assert-LogsFixture ($result.Stdout.Contains("Docker Compose logs failed (exit 9)")) "$($case.Name) omitted the Compose failure exit code."
        }
        Assert-LogsFixture (($result.Calls | ForEach-Object { [string]$_.phase }) -join "," -ceq "engine,logs") "$($case.Name) issued unexpected Docker calls."
        Write-Host "PASS $($case.Name) preserves and redacts native stdout/stderr"
      }
      return
    }

    foreach ($case in @(
      @{ Name = "Docker Engine preflight"; HangPhase = "engine"; ExpectedCode = "docker_engine_query_timeout"; ExpectedPhases = @("engine") },
      @{ Name = "non-follow Compose logs"; HangPhase = "logs"; ExpectedCode = "compose_logs_query_timeout"; ExpectedPhases = @("engine", "logs") }
    )) {
      $env:REMOTEASSIST_LOGS_SELF_HOSTED_HANG_PHASE = $case.HangPhase
      $result = Invoke-LogsDockerTimeoutFixture $case.HangPhase $mockDockerPath $timeoutHarnessPath $defaultEnvPath $defaultComposePath
      Assert-LogsFixture (!$result.TimedOut -and $null -ne $result.ExitCode -and $result.ExitCode -eq 7) "$($case.Name) did not return a bounded wrapper failure. elapsed=$($result.ElapsedMilliseconds)ms; stdout=$($result.Stdout); stderr=$($result.Stderr)"
      Assert-LogsFixture ($result.ElapsedMilliseconds -lt 8000) "$($case.Name) exceeded its one-second deadline and cleanup margin ($($result.ElapsedMilliseconds)ms)."
      Assert-LogsFixture ($result.Stdout.Contains($case.ExpectedCode)) "$($case.Name) omitted the fixed timeout classification '$($case.ExpectedCode)'."
      foreach ($secretText in @($env:REMOTEASSIST_LOGS_SELF_HOSTED_TIMEOUT_SECRET, "stdout diagnostic", "stderr diagnostic")) {
        Assert-LogsFixture (!$result.Stdout.Contains($secretText) -and !$result.Stderr.Contains($secretText)) "$($case.Name) exposed Docker process diagnostics."
      }
      Assert-LogsFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name) emitted unexpected PowerShell stderr: $($result.Stderr)"
      $phases = @($result.Calls | ForEach-Object { [string]$_.phase })
      Assert-LogsFixture (($phases -join ",") -ceq ($case.ExpectedPhases -join ",")) "$($case.Name) issued unexpected Docker calls: $($phases -join ',')."
      $hungCall = @($result.Calls | Where-Object { $_.phase -ceq $case.HangPhase })
      Assert-LogsFixture ($hungCall.Count -eq 1 -and $hungCall[0].pid -gt 0) "$($case.Name) mock did not record its child process."
      Assert-LogsFixture ($null -eq (Get-Process -Id ([int]$hungCall[0].pid) -ErrorAction SilentlyContinue)) "$($case.Name) left its timed-out Docker process running."
      Write-Host ("PASS {0} fails within its deadline, redacts diagnostics, and stops later Docker calls ({1:N2}s)" -f $case.Name, ($result.ElapsedMilliseconds / 1000.0))
    }

    $env:REMOTEASSIST_LOGS_SELF_HOSTED_HANG_PHASE = ""
    $followResult = Invoke-LogsDockerTimeoutFixture "" $mockDockerPath $timeoutHarnessPath $defaultEnvPath $defaultComposePath $true
    Assert-LogsFixture (!$followResult.TimedOut -and $null -ne $followResult.ExitCode -and $followResult.ExitCode -eq 0) "Follow logs were incorrectly bounded by the query timeout. elapsed=$($followResult.ElapsedMilliseconds)ms; stdout=$($followResult.Stdout); stderr=$($followResult.Stderr)"
    Assert-LogsFixture ($followResult.ElapsedMilliseconds -ge 1500) "Follow fixture did not remain open beyond the one-second query timeout."
    Assert-LogsFixture ($followResult.Stdout.Contains("event=stream-continued-after-query-timeout")) "Follow logs did not preserve records arriving after the query timeout window."
    Assert-LogsFixture (($followResult.Calls | ForEach-Object { [string]$_.phase }) -join "," -ceq "engine,logs") "Follow logs issued unexpected Docker calls."
    Write-Host "PASS -Follow streams past the non-follow query timeout and receives later log lines"
    return
  }

  $defaultResult = Invoke-LogsFixture
  Assert-LogsFixture ($null -eq $defaultResult.Failure) "Default self-hosted logs failed unexpectedly."
  Assert-LogsFixture (($defaultResult.Calls | ForEach-Object { Get-LogsFixturePhase $_ }) -join "," -ceq "verify,engine,logs") "Default logs must validate config, preflight Docker Engine, and then issue one Compose logs command."
  $defaultVerifier = @($defaultResult.Calls | Where-Object kind -CEQ "verify")
  Assert-LogsFixture ($defaultVerifier.Count -eq 1 -and $defaultVerifier[0].envFile -ceq $defaultEnvPath -and $defaultVerifier[0].composeFile -ceq $defaultComposePath) "The default paths were not passed to deployment config validation."
  $defaultCall = @($defaultResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
  Assert-LogsFixture ($defaultCall.Count -eq 1) "Default invocation did not issue exactly one logs operation."
  Assert-LogsCommand @($defaultCall[0].arguments) $defaultEnvPath $defaultComposePath "200" $false @() "Default logs"
  $defaultLogOutput = [string]::Join("`n", [string[]]$defaultResult.Output)
  Assert-LogsFixture ($defaultLogOutput.Contains("event=started synthetic-log-line")) "Non-sensitive Docker log content was not preserved."
  foreach ($secret in @("mock_db_pw_Q8m2N7v5", "mock_turn_secret_C4p9W2h6", "mock_jwt_secret_X7n3K5r8", "mock_refresh_token_M2v6J9q4", "mock_url_pw_A5k8R1t3", "mock_stderr_token_P3s7L0w2")) {
    Assert-LogsFixture (!$defaultLogOutput.Contains($secret)) "Docker log output leaked a synthetic secret ($secret)."
  }
  Write-Host "PASS default paths use Docker Compose logs with a bounded default tail"
  Write-Host "PASS log lines retain normal events while redacting database, TURN, JWT, refresh-token, and URL credentials"

  $jsonResult = Invoke-LogsFixture -Parameters @{ Json = $true; Service = @("signaling"); Tail = 23; Since = "15m" }
  Assert-LogsFixture ($null -eq $jsonResult.Failure) "Non-follow JSON logs failed unexpectedly."
  $jsonCall = @($jsonResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
  Assert-LogsFixture ($jsonCall.Count -eq 1) "Non-follow JSON mode did not issue exactly one logs operation."
  Assert-LogsCommand @($jsonCall[0].arguments) $defaultEnvPath $defaultComposePath "23" $false @("signaling") "Non-follow JSON logs" "15m"
  $jsonRecords = @(Assert-LogsJsonRecords @($jsonResult.Output) "Non-follow JSON logs")
  Assert-LogsFixture ($jsonRecords.Count -eq 6) "Non-follow JSON logs did not preserve each of the six synthetic Docker records."
  Assert-LogsFixture (@($jsonRecords | Where-Object { $_.line -ceq "2026-12-10T00:00:00Z service=signaling event=started synthetic-log-line" }).Count -eq 1) "Non-follow JSON logs did not preserve ordinary log text in line."
  $jsonText = [string]::Join("`n", [string[]]@($jsonRecords | ForEach-Object { $_.line }))
  foreach ($secret in @("mock_db_pw_Q8m2N7v5", "mock_turn_secret_C4p9W2h6", "mock_jwt_secret_X7n3K5r8", "mock_refresh_token_M2v6J9q4", "mock_url_pw_A5k8R1t3")) {
    Assert-LogsFixture (!$jsonText.Contains($secret)) "Non-follow JSON log records leaked a synthetic secret ($secret)."
  }
  Assert-LogsFixture ($jsonText.Contains("DATABASE_URL=[REDACTED]") -and $jsonText.Contains("TURN_SECRET=[REDACTED]") -and $jsonText.Contains("JWT_SECRET=[REDACTED]") -and $jsonText.Contains("REFRESH_TOKEN=[REDACTED]")) "Non-follow JSON log records did not preserve the existing redaction markers."
  Write-Host "PASS -Json emits one parseable JSON record per sanitized Docker log line and preserves non-sensitive content"

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  $customEnvPath = [System.IO.Path]::GetFullPath($customEnv)
  $customComposePath = [System.IO.Path]::GetFullPath($customCompose)
  $customResult = Invoke-LogsFixture -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
    Service = @("signaling", "coturn")
    Tail = 37
    Follow = $true
    Json = $true
  }
  Assert-LogsFixture ($null -eq $customResult.Failure) "Custom-path followed logs failed unexpectedly."
  Assert-LogsFixture (($customResult.Calls | ForEach-Object { Get-LogsFixturePhase $_ }) -join "," -ceq "verify,engine,logs") "Custom logs issued an unexpected Docker operation."
  $customVerifier = @($customResult.Calls | Where-Object kind -CEQ "verify")
  Assert-LogsFixture ($customVerifier.Count -eq 1 -and $customVerifier[0].envFile -ceq $customEnvPath -and $customVerifier[0].composeFile -ceq $customComposePath -and $customVerifier[0].projectNameSpecified -and $customVerifier[0].projectName -ceq "tenant_one") "The selected custom paths and project name were not passed through config validation."
  $customCall = @($customResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
  Assert-LogsFixture ($customCall.Count -eq 1) "Custom invocation did not issue exactly one logs operation."
  Assert-LogsCommand @($customCall[0].arguments) $customEnvPath $customComposePath "37" $true @("signaling", "coturn") "Custom followed logs" $null "tenant_one"
  $followJsonRecords = @(Assert-LogsJsonRecords @($customResult.Output) "Follow JSON logs")
  Assert-LogsFixture ($followJsonRecords.Count -eq 6) "Follow JSON logs did not preserve each of the six synthetic Docker records."
  $followJsonText = [string]::Join("`n", [string[]]@($followJsonRecords | ForEach-Object { $_.line }))
  Assert-LogsFixture ($followJsonText.Contains("event=started synthetic-log-line") -and !$followJsonText.Contains("mock_turn_secret_C4p9W2h6")) "Follow JSON logs lost normal content or leaked a synthetic credential."
  Write-Host "PASS custom paths, service filters, tail count, -Since, and -Follow remain intact with -Json"

  foreach ($sinceCase in @(
    @{ Name = "without follow"; Parameters = @{ Since = "30m"; ProjectName = "tenant_two" }; Follow = $false },
    @{ Name = "with follow"; Parameters = @{ Since = "30m"; Follow = $true }; Follow = $true }
  )) {
    $sinceResult = Invoke-LogsFixture -Parameters $sinceCase.Parameters
    Assert-LogsFixture ($null -eq $sinceResult.Failure) "Logs with -Since $($sinceCase.Parameters.Since) $($sinceCase.Name) failed unexpectedly."
    Assert-LogsFixture (($sinceResult.Calls | ForEach-Object { Get-LogsFixturePhase $_ }) -join "," -ceq "verify,engine,logs") "-Since $($sinceCase.Name) must still validate config and preflight Docker before one Compose logs call."
    $sinceCall = @($sinceResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "logs" })
    Assert-LogsFixture ($sinceCall.Count -eq 1) "-Since $($sinceCase.Name) did not issue exactly one Compose logs operation."
    $expectedProjectName = if ($sinceCase.Parameters.ContainsKey("ProjectName")) { "tenant_two" } else { $null }
    Assert-LogsCommand @($sinceCall[0].arguments) $defaultEnvPath $defaultComposePath "200" $sinceCase.Follow @() "Logs -Since $($sinceCase.Name)" "30m" $expectedProjectName
    Write-Host "PASS -Since 30m reaches the single Compose invocation $($sinceCase.Name)"
  }

  foreach ($invalidSince in @(
    @{ Name = "empty"; Value = "" },
    @{ Name = "zero"; Value = "0" },
    @{ Name = "zero seconds"; Value = "0s" },
    @{ Name = "negative"; Value = "-1m" },
    @{ Name = "unsupported unit"; Value = "30d" },
    @{ Name = "fractional"; Value = "1.5h" }
  )) {
    $invalidResult = Invoke-LogsFixture -Parameters @{ Since = $invalidSince.Value }
    Assert-LogsFixture ($null -ne $invalidResult.Failure) "Invalid -Since '$($invalidSince.Value)' ($($invalidSince.Name)) was accepted."
    Assert-LogsFixture ($invalidResult.Calls.Count -eq 0) "Docker was called for invalid -Since '$($invalidSince.Value)' ($($invalidSince.Name))."
    Write-Host "PASS invalid -Since $($invalidSince.Name) fails before Docker"
  }

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidResult = Invoke-LogsFixture -Parameters @{ ProjectName = $invalidProjectName }
    Assert-LogsFixture ($null -ne $invalidResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-LogsFixture ($invalidResult.Calls.Count -eq 0) "Docker or config validation was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before verifier or Docker"

  foreach ($missingCase in @(
    @{ Name = "env file"; Parameters = @{ EnvFile = (Join-Path $fixtureDeploy "missing.env") } },
    @{ Name = "Compose file"; Parameters = @{ ComposeFile = (Join-Path $fixtureDeploy "missing-compose.yml") } }
  )) {
    $missingResult = Invoke-LogsFixture -Parameters $missingCase.Parameters
    Assert-LogsFixture ($null -ne $missingResult.Failure) "A missing $($missingCase.Name) was accepted."
    Assert-LogsFixture ($missingResult.Calls.Count -eq 0) "Docker was called before the missing $($missingCase.Name) was rejected."
    Write-Host "PASS missing $($missingCase.Name) fails before Docker"
  }

  $configFailure = Invoke-LogsFixture -VerifyExit 17 -Parameters @{ Since = "30m" }
  Assert-LogsFixture ($null -ne $configFailure.Failure) "An invalid deployment configuration was accepted."
  Assert-LogsFixture (($configFailure.Calls | ForEach-Object { Get-LogsFixturePhase $_ }) -join "," -ceq "verify") "Docker was called after deployment configuration validation failed."
  Write-Host "PASS config validation failure stops before Docker"

  $engineFailure = Invoke-LogsFixture -EngineExit 19
  Assert-LogsFixture ($null -ne $engineFailure.Failure) "An unavailable Docker Engine was accepted."
  Assert-LogsFixture (($engineFailure.Calls | ForEach-Object { Get-LogsFixturePhase $_ }) -join "," -ceq "verify,engine") "Compose logs ran after Docker Engine preflight failed."
  Write-Host "PASS unavailable Docker Engine stops before Compose"

  foreach ($invalidTail in @(0, -1)) {
    $invalidResult = Invoke-LogsFixture -Parameters @{ Tail = $invalidTail }
    Assert-LogsFixture ($null -ne $invalidResult.Failure) "Invalid tail count '$invalidTail' was accepted."
    Assert-LogsFixture ($invalidResult.Calls.Count -eq 0) "Docker was called for invalid tail count '$invalidTail'."
    Write-Host "PASS invalid tail count $invalidTail fails before Docker"
  }

  $composeFailure = Invoke-LogsFixture -ComposeExit 23 -Parameters @{ Json = $true }
  Assert-LogsFixture ($null -ne $composeFailure.Failure) "A nonzero Compose logs result was reported as success."
  Assert-LogsFixture (($composeFailure.Calls | ForEach-Object { Get-LogsFixturePhase $_ }) -join "," -ceq "verify,engine,logs") "Compose log failure issued unexpected follow-up operations."
  $composeFailureText = $composeFailure.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$composeFailure.Output)
  foreach ($secret in @("mock_db_pw_Q8m2N7v5", "mock_turn_secret_C4p9W2h6", "mock_jwt_secret_X7n3K5r8", "mock_refresh_token_M2v6J9q4", "mock_url_pw_A5k8R1t3", "mock_stderr_token_P3s7L0w2")) {
    Assert-LogsFixture (!$composeFailureText.Contains($secret)) "Failed Compose log diagnostics leaked a synthetic secret ($secret)."
  }
  $failedJsonRecords = @(Assert-LogsJsonRecords @($composeFailure.Output) "Failed JSON logs")
  $failedJsonText = [string]::Join("`n", [string[]]@($failedJsonRecords | ForEach-Object { $_.line }))
  Assert-LogsFixture ($failedJsonText.Contains("synthetic compose failure token=[REDACTED]")) "Failed JSON logs did not sanitize the synthetic stderr error record."
  Write-Host "PASS Compose logs failure is propagated without additional Docker operations"
  Write-Host "PASS nonzero JSON Compose logs diagnostics remain parseable and sanitized"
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
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-logs-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
