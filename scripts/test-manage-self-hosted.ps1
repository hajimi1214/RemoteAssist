[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$entryPoint = Join-Path $PSScriptRoot "manage-self-hosted.ps1"
if (!(Test-Path -LiteralPath $entryPoint -PathType Leaf)) {
  throw "The self-hosted management entry point is missing."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-manage-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$envFile = Join-Path $fixtureDeploy ".env"
$composeFile = Join-Path $fixtureDeploy "docker-compose.yml"
$callLog = Join-Path $fixtureRoot "delegated-calls.jsonl"
$secretMarker = "SYNTHETIC_MANAGE_ENV_SECRET_46d8"

$priorCallLog = [Environment]::GetEnvironmentVariable("REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG", "Process")

function Assert-ManageFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-ManageFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-ManageFixture([string[]]$Responses, [string]$Action = "Menu") {
  [System.IO.File]::WriteAllText($callLog, "", [System.Text.UTF8Encoding]::new($false))
  $responseQueue = [System.Collections.Queue]::new()
  foreach ($response in $Responses) { $responseQueue.Enqueue([string]$response) }
  $inputProvider = {
    param([string]$Prompt)
    if ($responseQueue.Count -eq 0) { throw "Unexpected Read-Host prompt in management fixture: $Prompt" }
    return [string]$responseQueue.Dequeue()
  }.GetNewClosure()
  $commandInvoker = {
    param([string]$ScriptName, [hashtable]$Arguments)
    $record = [ordered]@{ script = $ScriptName; arguments = $Arguments }
    $line = ConvertTo-Json -InputObject $record -Compress -Depth 5
    [System.IO.File]::AppendAllText($env:REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  }.GetNewClosure()
  $failure = $null
  $output = @()
  try {
    $output = @(& $entryPoint -Action $Action -EnvFile $envFile -ComposeFile $composeFile -CommandInvoker $commandInvoker -InputProvider $inputProvider *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Calls = @(Read-ManageFixtureCalls $callLog)
    RemainingResponses = $responseQueue.Count
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts -Force | Out-Null
  New-Item -ItemType Directory -Path $fixtureDeploy -Force | Out-Null
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG", $callLog, "Process")

  # Configure is delegated with the entered inputs and the same deployment paths.
  $configure = Invoke-ManageFixture @("1", "ra.example.test", "203.0.113.9", "0")
  Assert-ManageFixture ($null -eq $configure.Failure) "The configure menu action failed unexpectedly: $($configure.Failure.Exception.Message)"
  Assert-ManageFixture ($configure.Calls.Count -eq 1 -and $configure.Calls[0].script -ceq "new-self-hosted-env") "The configure menu action did not delegate exactly once to the environment initializer."
  Assert-ManageFixture ($configure.Calls[0].arguments.OutputFile -ceq [System.IO.Path]::GetFullPath($envFile)) "Configure did not target the selected environment file."
  Assert-ManageFixture ($configure.Calls[0].arguments.PublicDomain -ceq "ra.example.test" -and $configure.Calls[0].arguments.TurnExternalIp -ceq "203.0.113.9") "Configure did not pass the entered hostname and TURN address."
  Assert-ManageFixture ($configure.RemainingResponses -eq 0) "Configure did not consume exactly its menu selection, two values, and exit selection."
  Write-Host "PASS configure menu action forwards entered settings"

  # Existing secrets must neither be read into output nor sent to a delegated script.
  [System.IO.File]::WriteAllText($envFile, "DATABASE_PASSWORD=$secretMarker`n", [System.Text.UTF8Encoding]::new($false))
  $existingEnv = Invoke-ManageFixture @() "Configure"
  $existingOutput = [string]::Join("`n", [string[]]@($existingEnv.Output | ForEach-Object { [string]$_ }))
  Assert-ManageFixture ($null -eq $existingEnv.Failure) "Existing environment configuration should be refused without failing the menu: $($existingEnv.Failure.Exception.Message)"
  Assert-ManageFixture ($existingEnv.Calls.Count -eq 0) "Configure delegated to the initializer despite an existing .env file."
  Assert-ManageFixture (!$existingOutput.Contains($secretMarker)) "Configure exposed a secret from the existing .env file."
  Assert-ManageFixture ([System.IO.File]::ReadAllText($envFile).Contains($secretMarker)) "Configure changed the existing .env file while refusing overwrite."
  Write-Host "PASS existing .env is neither overwritten nor exposed"

  # The menu dispatches the ordinary operational choices with one consistent path pair.
  $menu = Invoke-ManageFixture @("2", "3", "4", "5", "0")
  Assert-ManageFixture ($null -eq $menu.Failure) "The operational menu dispatch failed unexpectedly: $($menu.Failure.Exception.Message)"
  Assert-ManageFixture (($menu.Calls.script -join ",") -ceq "verify-deploy-config,start-self-hosted,status-self-hosted,logs-self-hosted") "The menu did not dispatch Validate, Start, Status, and Logs in selection order."
  foreach ($call in $menu.Calls) {
    Assert-ManageFixture ($call.arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $call.arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "$($call.script) did not receive the selected EnvFile and ComposeFile."
  }
  Write-Host "PASS menu dispatches validate, start, status, and logs"

  # Declining the explicit STOP confirmation must not delegate the stop command.
  $cancelStop = Invoke-ManageFixture @("NO") "Stop"
  Assert-ManageFixture ($null -eq $cancelStop.Failure) "Cancelling stop should return normally: $($cancelStop.Failure.Exception.Message)"
  Assert-ManageFixture ($cancelStop.Calls.Count -eq 0) "Cancelling stop invoked a script; no Docker-capable command should run."
  Assert-ManageFixture ($cancelStop.RemainingResponses -eq 0) "Stop cancellation did not consume exactly one confirmation."
  Write-Host "PASS cancelled stop delegates no service-changing command"
} finally {
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG", $priorCallLog, "Process")
  if (Test-Path -LiteralPath $fixtureRoot) { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force }
}
