$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$repoRoot = Split-Path -Parent $PSScriptRoot
$sourceScript = Join-Path $PSScriptRoot "stop-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The self-hosted stop entry point is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-stop-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "stop-self-hosted.ps1"
$logPath = Join-Path $fixtureRoot "docker-calls.jsonl"
$environmentNames = @(
  "REMOTEASSIST_STOP_SELF_HOSTED_LOG",
  "REMOTEASSIST_STOP_SELF_HOSTED_EXIT"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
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

function Invoke-StopFixture([int]$DockerExit = 0, [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STOP_SELF_HOSTED_EXIT = [string]$DockerExit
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
  $record = [ordered]@{ arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STOP_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  $global:LASTEXITCODE = if ($env:REMOTEASSIST_STOP_SELF_HOSTED_EXIT -match '^-?\d+$') { [int]$env:REMOTEASSIST_STOP_SELF_HOSTED_EXIT } else { 0 }
}

function Assert-StopCommand([object[]]$Arguments, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName) {
  $expected = @(
    "compose", "--project-directory", [System.IO.Path]::GetFullPath($fixtureDeploy),
    "--env-file", $ExpectedEnvFile, "-f", $ExpectedComposeFile, "stop"
  )
  Assert-StopFixture (($Arguments.Count -eq $expected.Count) -and [string]::Join("`n", $Arguments) -ceq [string]::Join("`n", $expected)) "$CaseName issued an unexpected Docker command. Expected: $($expected -join ' | '); received: $($Arguments -join ' | ')."
  Assert-StopFixture ($Arguments[-1] -ceq "stop") "$CaseName did not use the non-destructive Compose stop operation."
  Assert-StopFixture ($Arguments -notcontains "down" -and $Arguments -notcontains "rm" -and
    !($Arguments -contains "volume" -and $Arguments -contains "rm")) "$CaseName attempted a Docker removal operation."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STOP_SELF_HOSTED_LOG = $logPath

  $defaultResult = Invoke-StopFixture
  Assert-StopFixture ($null -eq $defaultResult.Failure) "Default self-hosted stop failed unexpectedly: $($defaultResult.Failure.Exception.Message)"
  Assert-StopFixture ($defaultResult.Calls.Count -eq 1) "Default self-hosted stop must invoke Docker exactly once."
  Assert-StopCommand @($defaultResult.Calls[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Default paths"
  Assert-StopFixture (([string]::Join("`n", [string[]]$defaultResult.Output)).Contains("PostgreSQL data volumes were preserved")) "Successful stop did not confirm that PostgreSQL data volumes were preserved."
  Write-Host "PASS default paths issue exactly one non-destructive Compose stop command"

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))

  $relativeResult = Invoke-StopFixture -Parameters @{ EnvFile = "deploy\operator deployment\custom.env"; ComposeFile = "deploy\operator deployment\compose override.yml" }
  Assert-StopFixture ($null -eq $relativeResult.Failure) "Relative custom paths failed unexpectedly: $($relativeResult.Failure.Exception.Message)"
  Assert-StopFixture ($relativeResult.Calls.Count -eq 1) "Relative custom paths must invoke Docker exactly once."
  Assert-StopCommand @($relativeResult.Calls[0].arguments) ([System.IO.Path]::GetFullPath($customEnv)) ([System.IO.Path]::GetFullPath($customCompose)) "Relative custom paths"
  Write-Host "PASS relative custom paths resolve from the repository root and survive spaces"

  $absoluteResult = Invoke-StopFixture -Parameters @{ EnvFile = $customEnv; ComposeFile = $customCompose }
  Assert-StopFixture ($null -eq $absoluteResult.Failure) "Absolute custom paths failed unexpectedly: $($absoluteResult.Failure.Exception.Message)"
  Assert-StopFixture ($absoluteResult.Calls.Count -eq 1) "Absolute custom paths must invoke Docker exactly once."
  Assert-StopCommand @($absoluteResult.Calls[0].arguments) ([System.IO.Path]::GetFullPath($customEnv)) ([System.IO.Path]::GetFullPath($customCompose)) "Absolute custom paths"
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

  $failureResult = Invoke-StopFixture -DockerExit 37
  Assert-StopFixture ($null -ne $failureResult.Failure) "A failing Docker Compose stop was accepted."
  Assert-StopFixture ($failureResult.Calls.Count -eq 1) "A failed stop issued more than one Docker command."
  Assert-StopCommand @($failureResult.Calls[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Failed stop"
  Assert-StopFixture ($failureResult.Failure.Exception.Message -match "37") "The stop failure diagnostic did not preserve Docker's exit code."
  Write-Host "PASS Docker failure is reported with its exit code and no follow-up destructive calls"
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
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-stop-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
