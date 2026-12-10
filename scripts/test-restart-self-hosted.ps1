$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "restart-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The self-hosted restart entry point is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-restart-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "restart-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "docker-calls.jsonl"
$environmentNames = @(
  "REMOTEASSIST_RESTART_SELF_HOSTED_LOG",
  "REMOTEASSIST_RESTART_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_INFO_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_RESTART_EXIT",
  "REMOTEASSIST_RESTART_SELF_HOSTED_INFO_THROW"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-RestartFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-RestartFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-RestartFixture([int]$VerifyExit = 0, [int]$InfoExit = 0, [int]$RestartExit = 0, [switch]$InfoThrows, [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_INFO_EXIT = [string]$InfoExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_RESTART_EXIT = [string]$RestartExit
  $env:REMOTEASSIST_RESTART_SELF_HOSTED_INFO_THROW = if ($InfoThrows) { "1" } else { "0" }
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureScript @Parameters *>&1)
  } catch {
    $failure = $_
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
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_RESTART_SELF_HOSTED_RESTART_EXIT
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

function Assert-PreflightThenRestart([object[]]$Calls, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string[]]$ExpectedServices, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  Assert-RestartFixture ($Calls.Count -eq 2) "$CaseName must invoke Docker info once and Compose restart once."
  Assert-EngineInfoCall @($Calls[0].arguments) $CaseName
  Assert-RestartCommand @($Calls[1].arguments) $ExpectedEnvFile $ExpectedComposeFile $ExpectedServices $CaseName $ExpectedProjectName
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

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  $customEnvPath = [System.IO.Path]::GetFullPath($customEnv)
  $customComposePath = [System.IO.Path]::GetFullPath($customCompose)

  $selectedServices = @("signaling", "coturn")
  $selectedResult = Invoke-RestartFixture -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
    Service = $selectedServices
  }
  Assert-RestartFixture ($null -eq $selectedResult.Failure) "Restarting selected services failed unexpectedly: $($selectedResult.Failure.Exception.Message)"
  Assert-PreflightThenRestart $selectedResult.Calls $customEnvPath $customComposePath $selectedServices "Selected services with custom paths" "tenant_one"
  Write-Host "PASS selected services and custom paths reach one Compose restart after Engine preflight"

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
  Assert-PreflightThenRestart $restartFailure.Calls ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) @("caddy") "Failed Compose restart"
  Assert-RestartFixture ($restartFailure.Failure.Exception.Message -match "37") "The restart failure diagnostic did not preserve Docker's exit code."
  Write-Host "PASS Compose restart failure is reported with its exit code"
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
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-restart-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
