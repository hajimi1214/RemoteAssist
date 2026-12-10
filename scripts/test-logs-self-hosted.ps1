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
  "REMOTEASSIST_LOGS_SELF_HOSTED_COMPOSE_EXIT"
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

function Assert-LogsCommand(
  [object[]]$Arguments,
  [string]$ExpectedEnvFile,
  [string]$ExpectedComposeFile,
  [string]$ExpectedTail,
  [bool]$ExpectedFollow,
  [string[]]$ExpectedServices,
  [string]$CaseName,
  [object]$ExpectedSince = $null,
  [object]$ExpectedProjectName = $null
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
