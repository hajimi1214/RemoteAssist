$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$wrapperSource = Join-Path $PSScriptRoot "start-self-hosted.ps1"
if (!(Test-Path -LiteralPath $wrapperSource -PathType Leaf)) {
  throw "The self-hosted start entry point is missing."
}

$fixtureRoot = Join-Path $env:TEMP ("remoteassist-start-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$logPath = Join-Path $fixtureRoot "calls.jsonl"
$relativeEnvFile = "deploy\synthetic.env"
$relativeComposeFile = "deploy\synthetic-compose.yml"
$absoluteEnvFile = Join-Path $fixtureRoot $relativeEnvFile
$absoluteComposeFile = Join-Path $fixtureRoot $relativeComposeFile
$wrapperFixture = Join-Path $fixtureScripts "start-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$randomSecretBytes = New-Object byte[] 32
$randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $randomGenerator.GetBytes($randomSecretBytes) } finally { $randomGenerator.Dispose() }
$syntheticSecret = ([BitConverter]::ToString($randomSecretBytes)).Replace("-", "").ToLowerInvariant()
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$environmentNames = @(
  "REMOTEASSIST_START_SELF_HOSTED_LOG",
  "REMOTEASSIST_START_SELF_HOSTED_FAIL_PHASE",
  "REMOTEASSIST_START_SELF_HOSTED_VERIFY_EXIT"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Read-StartFixtureLog([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Get-StartFixturePhase([object[]]$Arguments) {
  if ($Arguments -contains "build" -and $Arguments -contains "signaling") { return "build" }
  if ($Arguments -contains "run" -and $Arguments -contains "signaling-migrate") { return "migrate" }
  if ($Arguments -contains "up" -and $Arguments -contains "postgres") { return "postgres" }
  if ($Arguments -contains "up" -and $Arguments -contains "--no-build") { return "services" }
  return "unknown"
}

function Assert-StartCommandContract([string]$Phase, [object[]]$Arguments) {
  Assert-StartFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "A startup command did not invoke Docker Compose."
  switch ($Phase) {
    "postgres" {
      Assert-StartFixture (($Arguments -contains "up") -and ($Arguments -contains "-d") -and ($Arguments -contains "--wait") -and ($Arguments -contains "postgres")) "The PostgreSQL startup command omitted its wait or service target."
    }
    "build" {
      Assert-StartFixture (($Arguments -contains "build") -and ($Arguments -contains "signaling")) "The signaling build command was incomplete."
    }
    "migrate" {
      Assert-StartFixture (($Arguments -contains "run") -and ($Arguments -contains "--rm") -and ($Arguments -contains "--no-deps") -and ($Arguments -contains "signaling-migrate")) "The one-shot migration command was incomplete."
    }
    "services" {
      Assert-StartFixture (($Arguments -contains "up") -and ($Arguments -contains "-d") -and ($Arguments -contains "--wait") -and ($Arguments -contains "--no-build")) "The remaining-services startup command omitted its wait or no-build guard."
    }
    default { throw "Unexpected self-hosted startup phase '$Phase'." }
  }
}

function Assert-StartFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Invoke-StartFixture([string]$FailPhase = "", [int]$VerifyExit = 0, [hashtable]$Parameters = @{}) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELF_HOSTED_FAIL_PHASE = $FailPhase
  $env:REMOTEASSIST_START_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $failure = $null
  $output = @()
  try {
    $output = @(& $wrapperFixture @Parameters *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Calls = @(Read-StartFixtureLog $logPath)
  }
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ kind = "docker"; arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if (($arguments -contains "up") -and ($arguments -contains "postgres")) { $phase = "postgres" }
  elseif (($arguments -contains "build") -and ($arguments -contains "signaling")) { $phase = "build" }
  elseif (($arguments -contains "run") -and ($arguments -contains "signaling-migrate")) { $phase = "migrate" }
  elseif (($arguments -contains "up") -and ($arguments -contains "--no-build")) { $phase = "services" }
  else { $phase = "unknown" }
  $global:LASTEXITCODE = if ($phase -ceq $env:REMOTEASSIST_START_SELF_HOSTED_FAIL_PHASE) { 23 } else { 0 }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $wrapperSource -Destination $wrapperFixture
  [System.IO.File]::WriteAllText($absoluteEnvFile, "SYNTHETIC_SECRET=$syntheticSecret`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($absoluteComposeFile, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_START_SELF_HOSTED_LOG = $logPath

  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "")
$record = [ordered]@{ kind = "verify"; envFile = $EnvFile; composeFile = $ComposeFile }
$line = ConvertTo-Json -InputObject $record -Compress -Depth 4
[System.IO.File]::AppendAllText($env:REMOTEASSIST_START_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_START_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))

  # The copied wrapper resolves paths as if it were still in a repo. This verifies
  # default paths without reading or mutating the real deployment environment.
  Copy-Item -LiteralPath $absoluteEnvFile -Destination (Join-Path $fixtureDeploy ".env")
  Copy-Item -LiteralPath $absoluteComposeFile -Destination (Join-Path $fixtureDeploy "docker-compose.yml")
  $defaultResult = Invoke-StartFixture
  Assert-StartFixture ($null -eq $defaultResult.Failure) "Default startup path failed unexpectedly."
  Assert-StartFixture ($defaultResult.Calls.Count -gt 0 -and $defaultResult.Calls[0].kind -ceq "verify") "The wrapper started Docker before validating configuration."
  $defaultVerifier = @($defaultResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StartFixture ($defaultVerifier.Count -eq 1) "The wrapper did not run config validation exactly once."
  Assert-StartFixture ([System.IO.Path]::IsPathRooted($defaultVerifier[0].envFile)) "The verifier did not receive an absolute default env path."
  Assert-StartFixture ([System.IO.Path]::IsPathRooted($defaultVerifier[0].composeFile)) "The verifier did not receive an absolute default Compose path."
  $defaultDocker = @($defaultResult.Calls | Where-Object kind -CEQ "docker")
  $defaultPhases = @($defaultDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
  Assert-StartFixture (($defaultPhases -join ",") -ceq "postgres,build,migrate,services") "Default startup did not run PostgreSQL, build, migration, and services in order."
  foreach ($entry in $defaultDocker) {
    Assert-StartCommandContract (Get-StartFixturePhase @($entry.arguments)) @($entry.arguments)
    Assert-StartFixture ($entry.arguments -contains "--env-file") "A Compose startup phase omitted --env-file."
    Assert-StartFixture ($entry.arguments -contains "-f") "A Compose startup phase omitted -f."
    Assert-StartFixture (($entry.arguments -contains $defaultVerifier[0].envFile) -and ($entry.arguments -contains $defaultVerifier[0].composeFile)) "A Compose phase did not reuse the validated absolute paths."
  }
  $defaultTranscript = [string]::Join("`n", [string[]]$defaultResult.Output)
  Assert-StartFixture (!$defaultTranscript.Contains($syntheticSecret)) "Startup output exposed a synthetic deployment secret."
  Write-Host "PASS default paths validate before startup and run Compose phases in order"

  $customEnvPath = Join-Path $fixtureDeploy "alternate.env"
  $customComposePath = Join-Path $fixtureDeploy "alternate-compose.yml"
  Copy-Item -LiteralPath $absoluteEnvFile -Destination $customEnvPath
  Copy-Item -LiteralPath $absoluteComposeFile -Destination $customComposePath
  $customResult = Invoke-StartFixture -Parameters @{ EnvFile = "deploy\alternate.env"; ComposeFile = "deploy\alternate-compose.yml" }
  if ($null -ne $customResult.Failure) { throw "Custom startup paths failed unexpectedly: $($customResult.Failure.Exception.Message)" }
  $customVerifier = @($customResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StartFixture ($customVerifier.Count -eq 1) "The custom-path startup did not validate configuration exactly once."
  Assert-StartFixture ($customVerifier[0].envFile -ceq [System.IO.Path]::GetFullPath($customEnvPath)) "The verifier received an incorrect custom env path."
  Assert-StartFixture ($customVerifier[0].composeFile -ceq [System.IO.Path]::GetFullPath($customComposePath)) "The verifier received an incorrect custom Compose path."
  $customDocker = @($customResult.Calls | Where-Object kind -CEQ "docker")
  foreach ($entry in $customDocker) {
    Assert-StartFixture (($entry.arguments -contains [System.IO.Path]::GetFullPath($customEnvPath)) -and ($entry.arguments -contains [System.IO.Path]::GetFullPath($customComposePath))) "A Compose phase did not reuse the validated custom paths."
  }
  Write-Host "PASS optional relative paths are resolved and passed to validation"

  foreach ($phase in @("postgres", "build", "migrate", "services")) {
    $failedResult = Invoke-StartFixture -FailPhase $phase
    Assert-StartFixture ($null -ne $failedResult.Failure) "The wrapper accepted a failing '$phase' phase."
    $failedDocker = @($failedResult.Calls | Where-Object kind -CEQ "docker")
    $failedPhases = @($failedDocker | ForEach-Object { Get-StartFixturePhase @($_.arguments) })
    $expectedThroughFailure = @("postgres", "build", "migrate", "services")[0..([Array]::IndexOf(@("postgres", "build", "migrate", "services"), $phase))]
    Assert-StartFixture (($failedPhases -join ",") -ceq ($expectedThroughFailure -join ",")) "The wrapper continued after the '$phase' phase failed."
    foreach ($entry in $failedDocker) { Assert-StartCommandContract (Get-StartFixturePhase @($entry.arguments)) @($entry.arguments) }
    $failedVerifier = @($failedResult.Calls | Where-Object kind -CEQ "verify")
    Assert-StartFixture ($failedVerifier.Count -eq 1) "The wrapper skipped config validation before '$phase'."
    $failureTranscript = [string]::Join("`n", [string[]]$failedResult.Output)
    Assert-StartFixture (!$failureTranscript.Contains($syntheticSecret)) "The '$phase' failure output exposed a synthetic deployment secret."
    Write-Host "PASS '$phase' failure stops later startup phases"
  }

  $verifyFailure = Invoke-StartFixture -VerifyExit 17
  Assert-StartFixture ($null -ne $verifyFailure.Failure) "The wrapper accepted failed deployment validation."
  Assert-StartFixture (@($verifyFailure.Calls | Where-Object kind -CEQ "verify").Count -eq 1) "The validation failure did not come from the verifier."
  Assert-StartFixture (@($verifyFailure.Calls | Where-Object kind -CEQ "docker").Count -eq 0) "The wrapper started Docker services after config validation failed."
  Write-Host "PASS config validation failure prevents all Compose startup calls"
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
  $temporaryRoot = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -and $resolvedFixtureRoot.Contains("remoteassist-start-self-hosted-test-")) {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
