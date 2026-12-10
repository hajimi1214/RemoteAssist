$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$repoRoot = Split-Path -Parent $PSScriptRoot
$sourceScript = Join-Path $PSScriptRoot "stop-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The self-hosted stop entry point is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-stop-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "stop-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "docker-calls.jsonl"
$environmentNames = @(
  "REMOTEASSIST_STOP_SELF_HOSTED_LOG",
  "REMOTEASSIST_STOP_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_STOP_SELF_HOSTED_INFO_EXIT",
  "REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_EXIT",
  "REMOTEASSIST_STOP_SELF_HOSTED_INFO_THROW",
  "REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_THROW"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$oldWarningFunction = Get-Item Function:\Write-Warning -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-StopFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-StopFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-StopFixture([int]$VerifyExit = 0, [int]$InfoExit = 0, [int]$ComposeExit = 0, [switch]$InfoThrows, [switch]$ComposeThrows, [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STOP_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_STOP_SELF_HOSTED_INFO_EXIT = [string]$InfoExit
  $env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_EXIT = [string]$ComposeExit
  $env:REMOTEASSIST_STOP_SELF_HOSTED_INFO_THROW = if ($InfoThrows) { "1" } else { "0" }
  $env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_THROW = if ($ComposeThrows) { "1" } else { "0" }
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
    Calls = @(Read-StopFixtureCalls $logPath)
  }
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ kind = "docker"; arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STOP_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    if ($env:REMOTEASSIST_STOP_SELF_HOSTED_INFO_THROW -ceq "1") {
      throw "SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_7f31 mock_stop_secret_41ab"
    }
    if ($env:REMOTEASSIST_STOP_SELF_HOSTED_INFO_EXIT -match '^-?\d+$') {
      $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STOP_SELF_HOSTED_INFO_EXIT
    } else {
      $global:LASTEXITCODE = 0
    }
    if ($global:LASTEXITCODE -ne 0) { Write-Output "SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_7f31" }
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose") {
    if ($env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_THROW -ceq "1") {
      throw "SYNTHETIC_COMPOSE_RAW_SECRET: DATABASE_URL=postgres://user:mock_stop_secret_41ab@database:5432/remoteassist"
    }
    $global:LASTEXITCODE = if ($env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_EXIT -match '^-?\d+$') { [int]$env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_EXIT } else { 0 }
    return
  }
  throw "Unexpected Docker mock command: $($arguments -join ' ')"
}

function global:Write-Warning {
  param([Parameter(Position = 0)][string]$Message)
  $record = [ordered]@{ kind = "warning"; message = $Message }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STOP_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  Microsoft.PowerShell.Utility\Write-Warning -Message $Message
}

function Assert-EngineInfoCall([object[]]$Arguments, [string]$CaseName) {
  Assert-StopFixture (($Arguments.Count -eq 1) -and ($Arguments[0] -ceq "info")) "$CaseName did not run exactly the read-only Docker Engine info check."
}

function Assert-SessionInterruptionWarning([object[]]$Calls, [string]$CaseName) {
  $warningIndexes = @()
  $firstDockerIndex = -1
  for ($index = 0; $index -lt $Calls.Count; $index++) {
    if ($Calls[$index].kind -ceq "warning") { $warningIndexes += $index }
    if ($firstDockerIndex -lt 0 -and $Calls[$index].kind -ceq "docker") { $firstDockerIndex = $index }
  }
  Assert-StopFixture ($warningIndexes.Count -eq 1) "$CaseName did not emit exactly one session-interruption warning."
  Assert-StopFixture ($warningIndexes[0] -gt 0 -and $warningIndexes[0] -lt $firstDockerIndex) "$CaseName did not warn after config validation and before any Docker command."
  $warning = @($Calls | Where-Object { $_.kind -ceq "warning" })[0]
  Assert-StopFixture ($warning.message -match '(?i)interrupts active RemoteAssist sessions') "$CaseName warning did not explain that active sessions are interrupted."
  Assert-StopFixture ($warning.message -match '(?i)create or join a new session') "$CaseName warning did not explain that clients must create or join a new session."
}

function Assert-EngineThenStopCalls([object[]]$Calls, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [string[]]$ExpectedServices = @(), [object]$ExpectedProjectName = $null, [switch]$ExpectSessionWarning) {
  $verifyCalls = @($Calls | Where-Object { $_.kind -ceq "verify" })
  $dockerCalls = @($Calls | Where-Object { $_.kind -ceq "docker" })
  Assert-StopFixture ($verifyCalls.Count -eq 1) "$CaseName must validate deployment configuration exactly once."
  Assert-StopFixture ($verifyCalls[0].envFile -ceq $ExpectedEnvFile -and $verifyCalls[0].composeFile -ceq $ExpectedComposeFile) "$CaseName did not validate the same env and Compose files used for stop."
  Assert-StopFixture ($verifyCalls[0].projectNameSpecified -eq ($null -ne $ExpectedProjectName) -and (!$verifyCalls[0].projectNameSpecified -or $verifyCalls[0].projectName -ceq $ExpectedProjectName)) "$CaseName did not validate the same Compose project used for stop."
  Assert-StopFixture ($Calls[0].kind -ceq "verify") "$CaseName must validate configuration before any Docker command."
  Assert-StopFixture ($dockerCalls.Count -eq 2) "$CaseName must invoke Docker info once and Compose stop once."
  if ($ExpectSessionWarning) {
    Assert-SessionInterruptionWarning $Calls $CaseName
  } else {
    Assert-StopFixture (@($Calls | Where-Object { $_.kind -ceq "warning" }).Count -eq 0) "$CaseName emitted a session-interruption warning for a stop that does not interrupt signaling sessions."
  }
  Assert-EngineInfoCall @($dockerCalls[0].arguments) $CaseName
  Assert-StopCommand @($dockerCalls[1].arguments) $ExpectedEnvFile $ExpectedComposeFile $CaseName $ExpectedServices $ExpectedProjectName
}

function Assert-SanitizedEngineFailure($Result, [string]$CaseName) {
  Assert-StopFixture ($null -ne $Result.Failure) "$CaseName accepted an unavailable Docker Engine."
  Assert-StopFixture ($Result.Calls.Count -eq 3 -and $Result.Calls[0].kind -ceq "verify") "$CaseName did not verify config and warn before Docker Engine preflight failed."
  Assert-SessionInterruptionWarning $Result.Calls $CaseName
  $dockerCalls = @($Result.Calls | Where-Object { $_.kind -ceq "docker" })
  Assert-EngineInfoCall @($dockerCalls[0].arguments) $CaseName
  $diagnostic = $Result.Failure.Exception.Message + "`n" + [string]::Join("`n", [string[]]$Result.Output)
  Assert-StopFixture ($diagnostic -match '(?i)Docker Desktop' -and $diagnostic -match '(?i)context') "$CaseName omitted the fixed Docker Desktop/context recovery hint."
  Assert-StopFixture (!$diagnostic.Contains("SYNTHETIC_DOCKER_INFO_RAW_DIAGNOSTIC_7f31") -and !$diagnostic.Contains("mock_stop_secret_41ab")) "$CaseName exposed the raw Docker Engine diagnostic."
}

function Assert-StopCommand([object[]]$Arguments, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [string[]]$ExpectedServices = @(), [object]$ExpectedProjectName = $null) {
  $expected = @(
    "compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy)
  )
  if ($null -ne $ExpectedProjectName) { $expected += @("--project-name", $ExpectedProjectName) }
  $expected += @("--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "stop")
  $expected += @($ExpectedServices)
  Assert-StopFixture (($Arguments.Count -eq $expected.Count) -and [string]::Join("`n", $Arguments) -ceq [string]::Join("`n", $expected)) "$CaseName issued an unexpected Docker command. Expected: $($expected -join ' | '); received: $($Arguments -join ' | ')."
  Assert-StopFixture ($Arguments -contains "stop") "$CaseName did not use the non-destructive Compose stop operation."
  Assert-StopFixture ($Arguments -notcontains "down" -and $Arguments -notcontains "rm" -and
    !($Arguments -contains "volume" -and $Arguments -contains "rm")) "$CaseName attempted a Docker removal operation."
}

function Assert-NoSyntheticComposeSecret($Result, [string]$CaseName) {
  $diagnostic = "{0}`n{1}" -f [string]$Result.Failure.Exception.Message, [string]::Join("`n", [string[]]$Result.Output)
  Assert-StopFixture (!$diagnostic.Contains("SYNTHETIC_COMPOSE_RAW_SECRET") -and !$diagnostic.Contains("mock_stop_secret_41ab")) "$CaseName exposed raw Docker Compose exception details."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$record = [ordered]@{ kind = "verify"; envFile = [System.IO.Path]::GetFullPath($EnvFile); composeFile = [System.IO.Path]::GetFullPath($ComposeFile); projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName"); projectName = $ProjectName }
[System.IO.File]::AppendAllText($env:REMOTEASSIST_STOP_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject $record -Compress -Depth 4) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_STOP_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STOP_SELF_HOSTED_LOG = $logPath
  $env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_THROW = "0"

  $defaultResult = Invoke-StopFixture
  Assert-StopFixture ($null -eq $defaultResult.Failure) "Default self-hosted stop failed unexpectedly: $($defaultResult.Failure.Exception.Message)"
  Assert-EngineThenStopCalls $defaultResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Default paths" @() $null -ExpectSessionWarning
  Assert-StopFixture (([string]::Join("`n", [string[]]$defaultResult.Output)).Contains("PostgreSQL data volumes were preserved")) "Successful stop did not confirm that PostgreSQL data volumes were preserved."
  Write-Host "PASS default paths preflight Docker Engine then issue exactly one non-destructive Compose stop command"

  $signalingResult = Invoke-StopFixture -Parameters @{ Service = @("signaling"); ProjectName = "tenant_one" }
  Assert-StopFixture ($null -eq $signalingResult.Failure) "Stopping only signaling failed unexpectedly: $($signalingResult.Failure.Exception.Message)"
  Assert-EngineThenStopCalls $signalingResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Single service signaling" @("signaling") "tenant_one" -ExpectSessionWarning
  Assert-StopFixture (([string]::Join("`n", [string[]]$signalingResult.Output)).Contains("stopped: signaling")) "The selected-service success message did not identify signaling."
  Write-Host "PASS -Service signaling warns before Docker, then stops only signaling"

  $coturnResult = Invoke-StopFixture -Parameters @{ Service = @("coturn") }
  Assert-StopFixture ($null -eq $coturnResult.Failure) "Stopping only coturn failed unexpectedly: $($coturnResult.Failure.Exception.Message)"
  Assert-EngineThenStopCalls $coturnResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Single service coturn" @("coturn")
  Write-Host "PASS -Service coturn stops without a signaling-session warning"

  $multipleServices = @("signaling", "coturn")
  $multipleServicesResult = Invoke-StopFixture -Parameters @{ Service = $multipleServices; ProjectName = "tenant_two" }
  Assert-StopFixture ($null -eq $multipleServicesResult.Failure) "Stopping selected services failed unexpectedly: $($multipleServicesResult.Failure.Exception.Message)"
  Assert-EngineThenStopCalls $multipleServicesResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Multiple services" $multipleServices "tenant_two" -ExpectSessionWarning
  Assert-StopFixture (([string]::Join("`n", [string[]]$multipleServicesResult.Output)).Contains("stopped: signaling, coturn")) "The selected-service success message did not identify both services."
  Write-Host "PASS -Service accepts multiple names and passes only those services to Compose stop"

  $invalidServiceCases = @(
    @{ Name = "blank"; Service = " " },
    @{ Name = "unsupported"; Service = "not-a-compose-service" },
    @{ Name = "one-shot migration"; Service = "signaling-migrate" },
    @{ Name = "duplicate"; Service = @("signaling", "SIGNALING") }
  )
  foreach ($invalidServiceCase in $invalidServiceCases) {
    $invalidServiceResult = Invoke-StopFixture -Parameters @{ Service = $invalidServiceCase.Service }
    Assert-StopFixture ($null -ne $invalidServiceResult.Failure) "Invalid $($invalidServiceCase.Name) service request was accepted."
    Assert-StopFixture ($invalidServiceResult.Calls.Count -eq 0) "Docker was invoked before rejecting invalid $($invalidServiceCase.Name) service request."
  }
  Write-Host "PASS blank, unsupported, one-shot migration, and duplicate services are rejected before Docker"

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidProjectResult = Invoke-StopFixture -Parameters @{ ProjectName = $invalidProjectName }
    Assert-StopFixture ($null -ne $invalidProjectResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-StopFixture ($invalidProjectResult.Calls.Count -eq 0) "Docker was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before Docker"

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))

  $relativeResult = Invoke-StopFixture -Parameters @{ EnvFile = "deploy\operator deployment\custom.env"; ComposeFile = "deploy\operator deployment\compose override.yml" }
  Assert-StopFixture ($null -eq $relativeResult.Failure) "Relative custom paths failed unexpectedly: $($relativeResult.Failure.Exception.Message)"
  Assert-EngineThenStopCalls $relativeResult.Calls ([System.IO.Path]::GetFullPath($customEnv)) ([System.IO.Path]::GetFullPath($customCompose)) "Relative custom paths" @() $null -ExpectSessionWarning
  Write-Host "PASS relative custom paths resolve from the repository root and survive spaces"

  $absoluteResult = Invoke-StopFixture -Parameters @{ EnvFile = $customEnv; ComposeFile = $customCompose }
  Assert-StopFixture ($null -eq $absoluteResult.Failure) "Absolute custom paths failed unexpectedly: $($absoluteResult.Failure.Exception.Message)"
  Assert-EngineThenStopCalls $absoluteResult.Calls ([System.IO.Path]::GetFullPath($customEnv)) ([System.IO.Path]::GetFullPath($customCompose)) "Absolute custom paths" @() $null -ExpectSessionWarning
  Write-Host "PASS absolute custom paths are passed unchanged as resolved paths"

  $missingEnv = Join-Path $fixtureDeploy "missing.env"
  $missingEnvResult = Invoke-StopFixture -Parameters @{ EnvFile = $missingEnv }
  Assert-StopFixture ($null -ne $missingEnvResult.Failure) "A missing env file was accepted."
  Assert-StopFixture ($missingEnvResult.Failure.Exception.Message.Contains($missingEnv)) "The missing env diagnostic omitted the selected path."
  Assert-StopFixture ($missingEnvResult.Calls.Count -eq 0) "Docker was invoked before rejecting a missing env file."
  Write-Host "PASS missing env file is rejected before Docker"

  $missingCompose = Join-Path $fixtureDeploy "missing-compose.yml"
  $missingComposeResult = Invoke-StopFixture -Parameters @{ ComposeFile = $missingCompose }
  Assert-StopFixture ($null -ne $missingComposeResult.Failure) "A missing Compose file was accepted."
  Assert-StopFixture ($missingComposeResult.Failure.Exception.Message.Contains($missingCompose)) "The missing Compose diagnostic omitted the selected path."
  Assert-StopFixture ($missingComposeResult.Calls.Count -eq 0) "Docker was invoked before rejecting a missing Compose file."
  Write-Host "PASS missing Compose file is rejected before Docker"

  $invalidConfigResult = Invoke-StopFixture -VerifyExit 23
  Assert-StopFixture ($null -ne $invalidConfigResult.Failure) "A failed deployment configuration validation was accepted."
  Assert-StopFixture ($invalidConfigResult.Calls.Count -eq 1 -and $invalidConfigResult.Calls[0].kind -ceq "verify") "Docker was invoked after deployment configuration validation failed."
  Assert-StopFixture ($invalidConfigResult.Failure.Exception.Message -match "configuration validation failed") "Configuration validation failure was not reported safely."
  Write-Host "PASS failed deployment configuration validation stops before Docker info or Compose stop"

  $unavailableEngineResult = Invoke-StopFixture -InfoExit 19
  Assert-SanitizedEngineFailure $unavailableEngineResult "Nonzero Docker Engine preflight"
  Write-Host "PASS nonzero Docker Engine preflight is sanitized and stops before Compose"

  $throwingEngineResult = Invoke-StopFixture -InfoThrows
  Assert-SanitizedEngineFailure $throwingEngineResult "Throwing Docker Engine preflight"
  Write-Host "PASS thrown Docker Engine invocation is sanitized and stops before Compose"

  $env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_THROW = "1"
  $throwingComposeResult = Invoke-StopFixture -ComposeThrows
  Assert-StopFixture ($null -ne $throwingComposeResult.Failure) "A throwing Compose stop was accepted."
  Assert-EngineThenStopCalls $throwingComposeResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Throwing Compose stop" @() $null -ExpectSessionWarning
  Assert-NoSyntheticComposeSecret $throwingComposeResult "Throwing Compose stop"
  Write-Host "PASS throwing Compose stop uses a fixed sanitized diagnostic"
  $env:REMOTEASSIST_STOP_SELF_HOSTED_COMPOSE_THROW = "0"

  $failureResult = Invoke-StopFixture -ComposeExit 37
  Assert-StopFixture ($null -ne $failureResult.Failure) "A failing Docker Compose stop was accepted."
  Assert-EngineThenStopCalls $failureResult.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Failed stop" @() $null -ExpectSessionWarning
  Assert-StopFixture ($failureResult.Failure.Exception.Message -match "37") "The stop failure diagnostic did not preserve Docker's exit code."
  Write-Host "PASS Compose failure is reported with its exit code and no follow-up destructive calls"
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
  if ($oldWarningFunction) {
    Set-Item -LiteralPath Function:\Write-Warning -Value $oldWarningFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\Write-Warning -ErrorAction SilentlyContinue
  }
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-stop-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
