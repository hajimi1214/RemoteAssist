[CmdletBinding()]
param([switch]$HttpsStatusOnly, [switch]$RestartOnly, [switch]$UpgradeOnly, [switch]$StartSelectedOnly, [switch]$MenuFailureOnly)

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

function Invoke-ManageFixture([string[]]$Responses, [string]$Action = "Menu", [string]$HealthCheckUrl = "", [string]$FailScriptName = "") {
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
    if ($ScriptName -ceq $FailScriptName) {
      Write-Output $secretMarker
      throw "Synthetic delegated failure: $secretMarker"
    }
  }.GetNewClosure()
  $failure = $null
  $output = @()
  $entryArguments = @{ Action = $Action; EnvFile = $envFile; ComposeFile = $composeFile; CommandInvoker = $commandInvoker; InputProvider = $inputProvider }
  if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) { $entryArguments.HealthCheckUrl = $HealthCheckUrl }
  try {
    $output = @(& $entryPoint @entryArguments *>&1)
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

  if ($StartSelectedOnly) {
    $selected = Invoke-ManageFixture @("9", " Signaling, caddy ", "0")
    Assert-ManageFixture ($null -eq $selected.Failure) "Selected-service start failed unexpectedly: $($selected.Failure.Exception.Message)"
    Assert-ManageFixture ($selected.Calls.Count -eq 1 -and $selected.Calls[0].script -ceq "start-selected-self-hosted") "Selected-service menu action did not delegate exactly once to the existing start command."
    Assert-ManageFixture ($selected.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $selected.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Selected-service start did not preserve the selected deployment paths."
    Assert-ManageFixture ((@($selected.Calls[0].arguments.Service) -join ",") -ceq "signaling,caddy") "Selected-service start did not trim and normalize the requested services."
    Assert-ManageFixture ($selected.RemainingResponses -eq 0) "Selected-service start did not consume the menu selection, service list, and exit selection."
    Write-Host "PASS menu selection delegates one normalized service list with the selected deployment paths"

    foreach ($case in @(
      @{ Name = "empty service list"; Input = "" },
      @{ Name = "duplicate service"; Input = "signaling, SIGNALING" },
      @{ Name = "unsupported service"; Input = "postgres, unknown" }
    )) {
      $invalid = Invoke-ManageFixture @("9", $case.Input, "0")
      Assert-ManageFixture ($null -eq $invalid.Failure) "$($case.Name) should be rejected without invoking a command."
      Assert-ManageFixture ($invalid.Calls.Count -eq 0) "$($case.Name) invoked a service-start command."
      Assert-ManageFixture ($invalid.RemainingResponses -eq 0) "$($case.Name) unexpectedly prompted for more input."
      $invalidText = [string]::Join("`n", [string[]]@($invalid.Output | ForEach-Object { [string]$_ }))
      Assert-ManageFixture ($invalidText -match "(?i)invalid service list" -and $invalidText -match "(?i)no services were started") "$($case.Name) did not explain the rejection safely."
      Write-Host "PASS $($case.Name) is rejected before command invocation"
    }
    Write-Host "PASS selected-service menu fixture"
    return
  }

  if ($MenuFailureOnly) {
    $failedStatus = Invoke-ManageFixture @("4", "", "5", "0") "Menu" "" "status-self-hosted"
    Assert-ManageFixture ($null -eq $failedStatus.Failure) "A failed menu status action should return to the menu: $($failedStatus.Failure.Exception.Message)"
    Assert-ManageFixture (($failedStatus.Calls.script -join ",") -ceq "status-self-hosted,logs-self-hosted") "The menu retried a failed status action or did not allow the following Logs selection."
    Assert-ManageFixture ($failedStatus.RemainingResponses -eq 0) "The menu did not consume the failure, Logs, and exit selections."
    $failedStatusText = [string]::Join("`n", [string[]]@($failedStatus.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedStatusText -match [regex]::Escape("The selected action failed. No automatic retry was performed; choose another menu action.")) "The failed menu action did not show its fixed recovery prompt."
    Assert-ManageFixture (!$failedStatusText.Contains($secretMarker)) "A failed menu action exposed delegated secret output."
    Assert-ManageFixture ([regex]::Matches($failedStatusText, [regex]::Escape("The selected action failed. No automatic retry was performed; choose another menu action.")).Count -eq 1) "The fixed recovery prompt was not shown exactly once."
    Write-Host "PASS failed menu status hides delegated output, does not retry, and returns for Logs"

    $directStatusFailure = Invoke-ManageFixture @() "Status" "" "status-self-hosted"
    Assert-ManageFixture ($null -ne $directStatusFailure.Failure) "A failed direct -Action Status call did not propagate its failure."
    Assert-ManageFixture ($directStatusFailure.Calls.Count -eq 1 -and $directStatusFailure.Calls[0].script -ceq "status-self-hosted") "Direct -Action Status did not invoke exactly once."
    Write-Host "PASS direct -Action Status still propagates delegated failure"
    Write-Host "PASS menu failure recovery fixture"
    return
  }

  if (!$HttpsStatusOnly -and !$RestartOnly -and !$UpgradeOnly) {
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
  $menu = Invoke-ManageFixture @("2", "3", "4", "", "5", "0")
  Assert-ManageFixture ($null -eq $menu.Failure) "The operational menu dispatch failed unexpectedly: $($menu.Failure.Exception.Message)"
  Assert-ManageFixture (($menu.Calls.script -join ",") -ceq "verify-deploy-config,start-self-hosted,status-self-hosted,logs-self-hosted") "The menu did not dispatch Validate, Start, Status, and Logs in selection order."
  foreach ($call in $menu.Calls) {
    Assert-ManageFixture ($call.arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $call.arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "$($call.script) did not receive the selected EnvFile and ComposeFile."
  }
  $statusCall = @($menu.Calls | Where-Object script -CEQ "status-self-hosted")[0]
  Assert-ManageFixture ($statusCall.arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "Skipping the optional HTTPS endpoint still forwarded HealthCheckUrl."
  Assert-ManageFixture ($menu.RemainingResponses -eq 0) "The menu did not consume exactly one optional HTTPS endpoint response."
  Write-Host "PASS menu dispatches validate, start, status, and logs"
  }

  if (!$RestartOnly -and !$UpgradeOnly) {
  $healthCheckUrl = "https://ra.example.test/healthz"
  $httpsStatus = Invoke-ManageFixture @("4", $healthCheckUrl, "0")
  Assert-ManageFixture ($null -eq $httpsStatus.Failure) "The HTTPS status action failed unexpectedly: $($httpsStatus.Failure.Exception.Message)"
  Assert-ManageFixture ($httpsStatus.Calls.Count -eq 1 -and $httpsStatus.Calls[0].script -ceq "status-self-hosted") "HTTPS status did not delegate exactly once to the existing status command."
  Assert-ManageFixture ($httpsStatus.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $httpsStatus.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "HTTPS status changed the selected deployment paths."
  Assert-ManageFixture ($httpsStatus.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "HTTPS status did not forward the entered health endpoint."
  Assert-ManageFixture ($httpsStatus.RemainingResponses -eq 0) "HTTPS status did not consume its menu selection, endpoint response, and exit selection."
  Write-Host "PASS menu status forwards the optional HTTPS endpoint with the selected deployment paths"

  $directStatus = Invoke-ManageFixture @() "Status"
  Assert-ManageFixture ($null -eq $directStatus.Failure) "Direct status without a health endpoint should not prompt: $($directStatus.Failure.Exception.Message)"
  Assert-ManageFixture ($directStatus.Calls.Count -eq 1 -and $directStatus.Calls[0].script -ceq "status-self-hosted") "Direct status did not delegate exactly once to the existing status command."
  Assert-ManageFixture ($directStatus.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $directStatus.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct status changed the selected deployment paths."
  Assert-ManageFixture ($directStatus.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "Direct status without an endpoint forwarded HealthCheckUrl."
  Write-Host "PASS direct status without an endpoint remains noninteractive"

  $explicitStatus = Invoke-ManageFixture @() "Status" $healthCheckUrl
  Assert-ManageFixture ($null -eq $explicitStatus.Failure) "Direct status with a health endpoint should not prompt: $($explicitStatus.Failure.Exception.Message)"
  Assert-ManageFixture ($explicitStatus.Calls.Count -eq 1 -and $explicitStatus.Calls[0].script -ceq "status-self-hosted") "Direct HTTPS status did not delegate exactly once to the existing status command."
  Assert-ManageFixture ($explicitStatus.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $explicitStatus.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct HTTPS status changed the selected deployment paths."
  Assert-ManageFixture ($explicitStatus.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "Direct HTTPS status did not forward the explicit health endpoint."
  Write-Host "PASS direct status forwards an explicit HTTPS endpoint without prompting"
  }

  if (!$HttpsStatusOnly -and !$UpgradeOnly) {
  $restart = Invoke-ManageFixture @("7", "rEsTaRt", "0")
  Assert-ManageFixture ($null -eq $restart.Failure) "The confirmed signaling restart failed unexpectedly: $($restart.Failure.Exception.Message)"
  Assert-ManageFixture ($restart.Calls.Count -eq 1 -and $restart.Calls[0].script -ceq "restart-self-hosted") "Confirming Restart signaling did not delegate exactly once to the restart command."
  Assert-ManageFixture ($restart.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $restart.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Restart signaling changed the selected deployment paths."
  Assert-ManageFixture ((@($restart.Calls[0].arguments.Service) -join ",") -ceq "signaling") "Restart signaling did not restrict restart to the signaling service."
  Assert-ManageFixture ($restart.RemainingResponses -eq 0) "Restart signaling did not consume the menu selection, confirmation, and exit selection."
  Write-Host "PASS confirmed menu restart delegates only the selected signaling service"

  $cancelRestart = Invoke-ManageFixture @("no") "Restart"
  Assert-ManageFixture ($null -eq $cancelRestart.Failure) "Cancelling Restart signaling should return normally: $($cancelRestart.Failure.Exception.Message)"
  Assert-ManageFixture ($cancelRestart.Calls.Count -eq 0) "Cancelling Restart signaling invoked a service-changing command."
  Assert-ManageFixture ($cancelRestart.RemainingResponses -eq 0) "Restart cancellation did not consume exactly one confirmation."
  Write-Host "PASS cancelled signaling restart delegates no service-changing command"

  $healthCheckUrl = "https://ra.example.test/healthz"
  $explicitRestart = Invoke-ManageFixture @("RESTART") "Restart" $healthCheckUrl
  Assert-ManageFixture ($null -eq $explicitRestart.Failure) "Direct signaling restart with HTTPS check failed unexpectedly: $($explicitRestart.Failure.Exception.Message)"
  Assert-ManageFixture ($explicitRestart.Calls.Count -eq 1 -and $explicitRestart.Calls[0].script -ceq "restart-self-hosted") "Direct signaling restart did not delegate exactly once to the restart command."
  Assert-ManageFixture ($explicitRestart.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "Direct signaling restart did not forward the explicit HTTPS health endpoint."
  Assert-ManageFixture ($explicitRestart.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $explicitRestart.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct signaling restart changed the selected deployment paths."
  Assert-ManageFixture ((@($explicitRestart.Calls[0].arguments.Service) -join ",") -ceq "signaling") "Direct signaling restart did not restrict restart to the signaling service."
  Assert-ManageFixture ($explicitRestart.RemainingResponses -eq 0) "Direct signaling restart did not consume exactly one confirmation."
  Write-Host "PASS direct restart forwards explicit HTTPS endpoint without prompting for it"
  }

  if (!$HttpsStatusOnly -and !$RestartOnly) {
    $upgrade = Invoke-ManageFixture @("8", "uPgRaDe", "0")
    Assert-ManageFixture ($null -eq $upgrade.Failure) "The confirmed signaling upgrade failed unexpectedly: $($upgrade.Failure.Exception.Message)"
    Assert-ManageFixture ($upgrade.Calls.Count -eq 1 -and $upgrade.Calls[0].script -ceq "upgrade-self-hosted") "Confirming Upgrade signaling did not delegate exactly once to the existing upgrade command."
    Assert-ManageFixture ($upgrade.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $upgrade.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Upgrade signaling changed the selected deployment paths."
    Assert-ManageFixture ($upgrade.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "Upgrade signaling without an endpoint unexpectedly forwarded HealthCheckUrl."
    Assert-ManageFixture ($upgrade.RemainingResponses -eq 0) "Upgrade signaling requested input beyond its menu selection, confirmation, and exit selection."
    $upgradeText = [string]::Join("`n", [string[]]@($upgrade.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($upgradeText -match "(?i)interrupts active RemoteAssist sessions" -and $upgradeText -match "(?i)backup") "Upgrade confirmation omitted the active-session interruption or verified-backup warning."
    Write-Host "PASS confirmed menu upgrade forwards the selected deployment without requesting an external endpoint"

    $cancelUpgrade = Invoke-ManageFixture @("no") "Upgrade"
    Assert-ManageFixture ($null -eq $cancelUpgrade.Failure) "Cancelling Upgrade signaling should return normally: $($cancelUpgrade.Failure.Exception.Message)"
    Assert-ManageFixture ($cancelUpgrade.Calls.Count -eq 0) "Cancelling Upgrade signaling invoked a deployment command."
    Assert-ManageFixture ($cancelUpgrade.RemainingResponses -eq 0) "Upgrade cancellation did not consume exactly one confirmation."
    $cancelText = [string]::Join("`n", [string[]]@($cancelUpgrade.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($cancelText -match "(?i)upgrade cancelled.*no services were changed") "Cancelled upgrade did not explain that services were unchanged."
    Write-Host "PASS cancelled upgrade delegates no service-changing command"

    $healthCheckUrl = "https://ra.example.test/healthz"
    $explicitUpgrade = Invoke-ManageFixture @("UPGRADE") "Upgrade" $healthCheckUrl
    Assert-ManageFixture ($null -eq $explicitUpgrade.Failure) "Direct signaling upgrade with HTTPS verification failed unexpectedly: $($explicitUpgrade.Failure.Exception.Message)"
    Assert-ManageFixture ($explicitUpgrade.Calls.Count -eq 1 -and $explicitUpgrade.Calls[0].script -ceq "upgrade-self-hosted") "Direct signaling upgrade did not delegate exactly once to the existing upgrade command."
    Assert-ManageFixture ($explicitUpgrade.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $explicitUpgrade.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct signaling upgrade changed the selected deployment paths."
    Assert-ManageFixture ($explicitUpgrade.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "Direct signaling upgrade did not forward the explicit HTTPS health endpoint."
    Assert-ManageFixture ($explicitUpgrade.RemainingResponses -eq 0) "Direct signaling upgrade requested input beyond its confirmation."
    Write-Host "PASS direct upgrade forwards an explicit HTTPS endpoint without prompting for it"
  }

  if (!$HttpsStatusOnly -and !$RestartOnly -and !$UpgradeOnly) {
  # Declining the explicit STOP confirmation must not delegate the stop command.
  $cancelStop = Invoke-ManageFixture @("NO") "Stop"
  Assert-ManageFixture ($null -eq $cancelStop.Failure) "Cancelling stop should return normally: $($cancelStop.Failure.Exception.Message)"
  Assert-ManageFixture ($cancelStop.Calls.Count -eq 0) "Cancelling stop invoked a script; no Docker-capable command should run."
  Assert-ManageFixture ($cancelStop.RemainingResponses -eq 0) "Stop cancellation did not consume exactly one confirmation."
  Write-Host "PASS cancelled stop delegates no service-changing command"
  }
} finally {
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG", $priorCallLog, "Process")
  if (Test-Path -LiteralPath $fixtureRoot) { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force }
}
