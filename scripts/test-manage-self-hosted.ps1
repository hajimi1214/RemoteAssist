[CmdletBinding()]
param([switch]$HttpsStatusOnly, [switch]$RestartOnly, [switch]$UpgradeOnly, [switch]$StartSelectedOnly, [switch]$StartSelectedFailureOnly, [switch]$MenuFailureOnly, [switch]$BackupOnly, [switch]$RestoreOnly, [switch]$DnsPreflightOnly, [switch]$BackupFreshnessOnly, [switch]$ResourcesOnly, [switch]$StartHealthUrlOnly, [switch]$StartFailureOnly, [switch]$DiagnoseOnly, [switch]$ReconcileRolesOnly, [switch]$ProvisionAdminOnly, [switch]$CopyClientAddressOnly, [switch]$ConfigureNextStepOnly, [switch]$ValidateNextStepOnly, [switch]$StartSuccessNextStepOnly, [switch]$StartRoleUpgradeRecoveryOnly)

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
$priorAdminDatabaseUrl = [Environment]::GetEnvironmentVariable("ADMIN_DATABASE_URL", "Process")

function Assert-ManageFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-ManageFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Invoke-ManageFixture([string[]]$Responses, [string]$Action = "Menu", [string]$HealthCheckUrl = "", [string]$FailScriptName = "", [scriptblock]$ClipboardWriter, [System.Collections.Generic.List[string]]$ClipboardValues, [switch]$EmitSafeDiagnosticOutput, [string]$FailureMessage = "", [string]$FailSecondScriptName = "", [string]$FailOnceScriptName = "", [hashtable]$FailOnceScripts = @{}, [string]$Domain = "", [string[]]$ExpectedAddress = @(), [string]$DnsServer = "") {
  [System.IO.File]::WriteAllText($callLog, "", [System.Text.UTF8Encoding]::new($false))
  $responseQueue = [System.Collections.Queue]::new()
  $prompts = [System.Collections.Generic.List[string]]::new()
  foreach ($response in $Responses) { $responseQueue.Enqueue([string]$response) }
  $failOnceMessages = @{}
  foreach ($scriptName in $FailOnceScripts.Keys) {
    $failOnceMessages[$scriptName] = [System.Collections.Queue]::new()
    foreach ($message in @($FailOnceScripts[$scriptName])) { $failOnceMessages[$scriptName].Enqueue([string]$message) }
  }
  if (![string]::IsNullOrWhiteSpace($FailOnceScriptName)) {
    $failOnceMessages[$FailOnceScriptName] = [System.Collections.Queue]::new()
    $failOnceMessages[$FailOnceScriptName].Enqueue("Synthetic one-time delegated failure: $secretMarker")
  }
  $inputProvider = {
    param([string]$Prompt)
    [void]$prompts.Add($Prompt)
    if ($responseQueue.Count -eq 0) { throw "Unexpected Read-Host prompt in management fixture: $Prompt" }
    return [string]$responseQueue.Dequeue()
  }.GetNewClosure()
  $commandInvoker = {
    param([string]$ScriptName, [hashtable]$Arguments)
    $record = [ordered]@{ script = $ScriptName; arguments = $Arguments }
    $line = ConvertTo-Json -InputObject $record -Compress -Depth 5
    [System.IO.File]::AppendAllText($env:REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
    if ($failOnceMessages.ContainsKey($ScriptName) -and $failOnceMessages[$ScriptName].Count -gt 0) { throw [string]$failOnceMessages[$ScriptName].Dequeue() }
    if ($ScriptName -ceq $FailSecondScriptName) { throw "Synthetic delegated failure: $secretMarker" }
    if ($ScriptName -ceq $FailScriptName) {
      if (![string]::IsNullOrWhiteSpace($FailureMessage)) { throw $FailureMessage }
      Write-Output $secretMarker
      throw "Synthetic delegated failure: $secretMarker"
    }
    if ($EmitSafeDiagnosticOutput -and $ScriptName -in @("status-self-hosted", "logs-self-hosted")) {
      Write-Output "Safe fixture result from $ScriptName."
    }
  }.GetNewClosure()
  $failure = $null
  $output = @()
  $entryArguments = @{ Action = $Action; EnvFile = $envFile; ComposeFile = $composeFile; CommandInvoker = $commandInvoker; InputProvider = $inputProvider }
  if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) { $entryArguments.HealthCheckUrl = $HealthCheckUrl }
  if (![string]::IsNullOrWhiteSpace($Domain)) { $entryArguments.Domain = $Domain }
  if ($PSBoundParameters.ContainsKey("ExpectedAddress")) { $entryArguments.ExpectedAddress = $ExpectedAddress }
  if (![string]::IsNullOrWhiteSpace($DnsServer)) { $entryArguments.DnsServer = $DnsServer }
  if ($null -ne $ClipboardWriter) { $entryArguments.ClipboardWriter = $ClipboardWriter }
  try {
    $output = @(& $entryPoint @entryArguments *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Calls = @(Read-ManageFixtureCalls $callLog)
    Prompts = @($prompts.ToArray())
    RemainingResponses = $responseQueue.Count
    ClipboardValues = if ($null -ne $ClipboardValues) { @($ClipboardValues.ToArray()) } else { @() }
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts -Force | Out-Null
  New-Item -ItemType Directory -Path $fixtureDeploy -Force | Out-Null
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_MANAGE_SELF_HOSTED_TEST_LOG", $callLog, "Process")

  if ($CopyClientAddressOnly) {
    $expectedClientAddress = "https://ra.example.test"
    $clipboardValues = [System.Collections.Generic.List[string]]::new()
    $clipboardWriter = {
      param([string]$Value)
      [void]$clipboardValues.Add($Value)
    }.GetNewClosure()

    [System.IO.File]::WriteAllText($envFile, "PUBLIC_BASE_URL=$expectedClientAddress/`n", [System.Text.UTF8Encoding]::new($false))
    $copiedAddress = Invoke-ManageFixture -Responses @("16", "0") -Action "Menu" -ClipboardWriter $clipboardWriter -ClipboardValues $clipboardValues
    Assert-ManageFixture ($null -eq $copiedAddress.Failure) "CopyClientAddress failed for a valid HTTPS origin: $($copiedAddress.Failure.Exception.Message)"
    Assert-ManageFixture ($clipboardValues.Count -eq 1 -and $clipboardValues[0] -ceq $expectedClientAddress) "CopyClientAddress did not write exactly the validated root origin to the clipboard (observed $($clipboardValues.Count) write(s): $($clipboardValues -join ','))."
    $copiedText = [string]::Join("`n", [string[]]@($copiedAddress.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($copiedText.Contains("Client HTTPS address copied to clipboard.")) "A successful copy did not show its fixed confirmation."
    Assert-ManageFixture ($copiedAddress.Calls.Count -eq 0 -and $copiedAddress.RemainingResponses -eq 0) "The copy action invoked a deployment command or did not return to the menu."
    Assert-ManageFixture ([regex]::Matches($copiedText, [regex]::Escape("RemoteAssist self-hosted deployment")).Count -eq 2) "The management menu did not remain usable after copying the address."
    Write-Host "PASS valid HTTPS address copies only the root origin and returns to the menu without deployment commands"

    foreach ($invalidAddress in @("http://ra.example.test", "https://ra.example.test/path")) {
      $clipboardValues.Clear()
      [System.IO.File]::WriteAllText($envFile, "PUBLIC_BASE_URL=$invalidAddress`n", [System.Text.UTF8Encoding]::new($false))
      $rejectedAddress = Invoke-ManageFixture -Responses @("16", "0") -Action "Menu" -ClipboardWriter $clipboardWriter -ClipboardValues $clipboardValues
      $rejectedText = [string]::Join("`n", [string[]]@($rejectedAddress.Output | ForEach-Object { [string]$_ }))
      Assert-ManageFixture ($null -eq $rejectedAddress.Failure) "An invalid address did not return to the menu: $($rejectedAddress.Failure.Exception.Message)"
      Assert-ManageFixture ($rejectedAddress.ClipboardValues.Count -eq 0) "An invalid address changed the clipboard."
      Assert-ManageFixture ($rejectedText.Contains("Client address could not be copied.")) "An invalid address did not show the fixed copy failure."
      Assert-ManageFixture (!$rejectedText.Contains($invalidAddress)) "An invalid address was exposed in the failure output."
      Assert-ManageFixture ($rejectedAddress.Calls.Count -eq 0 -and $rejectedAddress.RemainingResponses -eq 0) "An invalid copy invoked a deployment command or failed to return to the menu."
    }

    $clipboardFailureWriter = { throw "Synthetic clipboard unavailable" }.GetNewClosure()
    [System.IO.File]::WriteAllText($envFile, "PUBLIC_BASE_URL=$expectedClientAddress`n", [System.Text.UTF8Encoding]::new($false))
    $clipboardFallback = Invoke-ManageFixture -Responses @("16", "0") -Action "Menu" -ClipboardWriter $clipboardFailureWriter -ClipboardValues $clipboardValues
    $fallbackText = [string]::Join("`n", [string[]]@($clipboardFallback.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($null -eq $clipboardFallback.Failure) "Clipboard failure did not return to the menu cleanly: $($clipboardFallback.Failure.Exception.Message)"
    Assert-ManageFixture ($fallbackText.Contains("Clipboard is unavailable. Copy this validated client HTTPS address manually:") -and $fallbackText.Contains($expectedClientAddress) -and $fallbackText.Contains("Health check: $expectedClientAddress/healthz")) "Clipboard failure did not provide the validated manual-copy fallback."
    Assert-ManageFixture ($fallbackText.Contains("No deployment or service state was changed.")) "Clipboard failure fallback did not state its no-mutation boundary."
    Assert-ManageFixture ($clipboardFallback.Calls.Count -eq 0 -and $clipboardFallback.RemainingResponses -eq 0) "Clipboard failure fallback invoked a deployment command or failed to return to the menu."
    Write-Host "PASS clipboard failure provides a validated manual-copy address without changing deployment state"

    Remove-Item -LiteralPath $envFile -Force
    $missingAddress = Invoke-ManageFixture -Responses @("16", "0") -Action "Menu" -ClipboardWriter $clipboardWriter -ClipboardValues $clipboardValues
    $missingText = [string]::Join("`n", [string[]]@($missingAddress.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($null -eq $missingAddress.Failure -and $missingAddress.ClipboardValues.Count -eq 0) "A missing address did not fail closed and preserve the clipboard."
    Assert-ManageFixture ($missingText.Contains("Client address could not be copied.") -and $missingAddress.RemainingResponses -eq 0) "A missing address did not show fixed guidance and return to the menu."
    Assert-ManageFixture ($missingAddress.Calls.Count -eq 0) "A missing address invoked a deployment command."
    Write-Host "PASS missing and invalid HTTPS addresses leave the clipboard unchanged and return to the menu"
    return
  }

  if ($ConfigureNextStepOnly) {
    $publicDomain = "ra.example.test"
    $turnExternalIp = "203.0.113.10"
    $configured = Invoke-ManageFixture @("1", $publicDomain, $turnExternalIp, "0")
    Assert-ManageFixture ($null -eq $configured.Failure) "Configure did not return to the menu cleanly: $($configured.Failure.Exception.Message)"
    Assert-ManageFixture ($configured.Calls.Count -eq 1 -and $configured.Calls[0].script -ceq "new-self-hosted-env") "Configure did not delegate exactly once to new-self-hosted-env. Calls=$($configured.Calls.script -join ',')"
    Assert-ManageFixture ($configured.Calls[0].arguments.OutputFile -ceq [System.IO.Path]::GetFullPath($envFile)) "Configure did not target the selected environment file."
    Assert-ManageFixture ($configured.Calls[0].arguments.PublicDomain -ceq $publicDomain -and $configured.Calls[0].arguments.TurnExternalIp -ceq $turnExternalIp) "Configure did not forward the supplied public endpoint values."
    Assert-ManageFixture (@($configured.Calls | ForEach-Object { [string]$_.script } | Where-Object { $_ -in @("verify-deploy-config", "start-self-hosted") }).Count -eq 0) "Configure automatically validated or started the deployment."
    Assert-ManageFixture ($configured.RemainingResponses -eq 0) "Configure did not consume exactly the two endpoint values and exit selection."
    $configuredText = [string]::Join("`n", [string[]]@($configured.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($configuredText.Contains("Configuration created. Next choose Validate, then Start. No services were started.")) "Configure did not show the fixed next-step guidance."
    Assert-ManageFixture (!$configuredText.Contains($secretMarker) -and !$configuredText.Contains("Synthetic delegated failure")) "Configure exposed the delegated secret or raw error text."
    Write-Host "PASS Configure creates one environment and tells the operator to Validate before Start without mutating services"
    return
  }

  if ($ValidateNextStepOnly) {
    $validated = Invoke-ManageFixture @("2", "0")
    Assert-ManageFixture ($null -eq $validated.Failure) "Validate did not return to the menu cleanly: $($validated.Failure.Exception.Message)"
    Assert-ManageFixture ($validated.Calls.Count -eq 1 -and $validated.Calls[0].script -ceq "verify-deploy-config") "Validate did not delegate exactly once to verify-deploy-config. Calls=$($validated.Calls.script -join ',')"
    Assert-ManageFixture (@($validated.Calls | ForEach-Object { [string]$_.script } | Where-Object { $_ -ceq "start-self-hosted" }).Count -eq 0) "Validate automatically started the deployment."
    Assert-ManageFixture ($validated.RemainingResponses -eq 0) "Validate did not consume exactly the menu selection and exit selection."
    $validatedText = [string]::Join("`n", [string[]]@($validated.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($validatedText.Contains("Validation passed. Next choose Start. No services were changed.")) "Validate did not show the fixed next-step guidance."
    Assert-ManageFixture (!$validatedText.Contains($secretMarker) -and !$validatedText.Contains("Synthetic delegated failure")) "Validate exposed the delegated secret or raw error text."
    Write-Host "PASS Validate confirms configuration and tells the operator to Start without mutating services"
    return
  }

  if ($StartSuccessNextStepOnly) {
    $started = Invoke-ManageFixture @("3", "", "0")
    Assert-ManageFixture ($null -eq $started.Failure) "Start did not return to the menu cleanly: $($started.Failure.Exception.Message)"
    Assert-ManageFixture ($started.Calls.Count -eq 1 -and $started.Calls[0].script -ceq "start-self-hosted") "Start did not delegate exactly once to start-self-hosted. Calls=$($started.Calls.script -join ',')"
    Assert-ManageFixture (@($started.Calls | ForEach-Object { [string]$_.script } | Where-Object { $_ -in @("status-self-hosted", "CopyClientAddress", "manage-self-hosted") }).Count -eq 0) "Start automatically ran another operational action. Calls=$($started.Calls.script -join ',')"
    Assert-ManageFixture ($started.RemainingResponses -eq 0) "Start did not consume exactly the optional health URL and exit selection."
    $startedText = [string]::Join("`n", [string[]]@($started.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($startedText.Contains("Startup completed. Next choose Status to confirm health, or Copy client address for users.")) "Start did not show the fixed next-step guidance."
    Assert-ManageFixture (!$startedText.Contains($secretMarker) -and !$startedText.Contains("Synthetic delegated failure")) "Start exposed the delegated secret or raw error text."
    Write-Host "PASS Start confirms completion and gives Status/client-address next steps without extra actions"
    return
  }

  if ($ReconcileRolesOnly) {
    $databaseName = "recovery_db"
    $reconcile = Invoke-ManageFixture @("17", "STOPPED", $databaseName, $databaseName, "RECONCILE", "0")
    Assert-ManageFixture ($null -eq $reconcile.Failure) "Roles-only recovery menu action failed: $($reconcile.Failure.Exception.Message)"
    Assert-ManageFixture ($reconcile.Calls.Count -eq 1 -and $reconcile.Calls[0].script -ceq "reconcile-postgres-roles") "Roles-only recovery did not invoke exactly the existing reconciler."
    Assert-ManageFixture ($reconcile.Calls[0].arguments.DatabaseName -ceq $databaseName -and $reconcile.Calls[0].arguments.ConfirmDatabaseName -ceq $databaseName) "Roles-only recovery did not pass the exact two database confirmations."
    Assert-ManageFixture ($reconcile.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $reconcile.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Roles-only recovery changed the selected deployment paths."
    Assert-ManageFixture ($reconcile.RemainingResponses -eq 0) "Roles-only recovery did not consume all explicit confirmations and the menu exit."
    $reconcileText = [string]::Join("`n", [string[]]@($reconcile.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($reconcileText.Contains("Role recovery result: PASS.") -and $reconcileText.Contains("does not verify migrations or signaling health") -and $reconcileText.Contains("did not start or stop any service")) "Roles-only recovery did not report its verified result and lifecycle boundary."
    Assert-ManageFixture (@($reconcile.Calls | ForEach-Object { [string]$_.script } | Where-Object { $_ -in @("restore-postgres", "signaling", "signaling-migrate", "start-self-hosted", "stop-self-hosted") }).Count -eq 0) "Roles-only recovery replayed data or changed service lifecycle."

    $mismatchedDatabase = Invoke-ManageFixture @("17", "STOPPED", "recovery_db", "other_db", "0")
    Assert-ManageFixture ($null -eq $mismatchedDatabase.Failure -and $mismatchedDatabase.Calls.Count -eq 0) "A mismatched database confirmation invoked the recovery command."
    Assert-ManageFixture ($mismatchedDatabase.RemainingResponses -eq 0) "Mismatched confirmation did not return to the menu."

    $servicesNotStopped = Invoke-ManageFixture @("17", "RUNNING", "0")
    Assert-ManageFixture ($null -eq $servicesNotStopped.Failure -and $servicesNotStopped.Calls.Count -eq 0) "Roles-only recovery proceeded without an explicit stopped-services confirmation."
    Assert-ManageFixture ($servicesNotStopped.RemainingResponses -eq 0) "Declining the stopped-services confirmation did not return to the menu."

    $failedReconcile = Invoke-ManageFixture @("17", "STOPPED", $databaseName, $databaseName, "RECONCILE", "0") -FailScriptName "reconcile-postgres-roles"
    Assert-ManageFixture ($null -eq $failedReconcile.Failure -and $failedReconcile.Calls.Count -eq 1) "A failed roles-only command did not return safely to the menu."
    $failedReconcileText = [string]::Join("`n", [string[]]@($failedReconcile.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedReconcileText.Contains("Role recovery result: NOT VERIFIED.") -and $failedReconcileText.Contains("explicitly choose option 17 to retry") -and !$failedReconcileText.Contains($secretMarker)) "A roles-only command failure did not show fixed safe retry guidance."
    Assert-ManageFixture ($failedReconcile.RemainingResponses -eq 0) "A failed roles-only command did not return to the menu for an explicit exit."
    Write-Host "PASS roles-only PostgreSQL recovery requires stopped-service and exact target confirmations"
    return
  }

  if ($ProvisionAdminOnly) {
    [Environment]::SetEnvironmentVariable("ADMIN_DATABASE_URL", "postgres://bootstrap@db.example.test/remoteassist?sslmode=require", "Process")
    $provisioned = Invoke-ManageFixture @("18", "operator", "PROMOTE_ADMIN", "0")
    Assert-ManageFixture ($null -eq $provisioned.Failure) "Administrator provisioning menu action failed unexpectedly: $($provisioned.Failure.Exception.Message)"
    Assert-ManageFixture ($provisioned.Calls.Count -eq 1 -and $provisioned.Calls[0].script -ceq "provision-admin") "Administrator provisioning did not delegate exactly once to provision-admin. Calls=$($provisioned.Calls.script -join ',')"
    Assert-ManageFixture ($provisioned.Calls[0].arguments.Username -ceq "operator" -and $provisioned.Calls[0].arguments.Confirm -ceq "PROMOTE_ADMIN") "Administrator provisioning did not pass the explicit username and confirmation."
    Assert-ManageFixture ($provisioned.RemainingResponses -eq 0) "Administrator provisioning left an unhandled prompt."
    $provisionedText = [string]::Join([Environment]::NewLine, [string[]]@($provisioned.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($provisionedText.Contains("Administrator provisioning completed") -and !$provisionedText.Contains("db.example.test")) "Administrator provisioning exposed the private URL or omitted its safe result."

    [Environment]::SetEnvironmentVariable("ADMIN_DATABASE_URL", $null, "Process")
    $missingUrl = Invoke-ManageFixture @("18", "operator", "PROMOTE_ADMIN", "0")
    $missingUrlText = [string]::Join([Environment]::NewLine, [string[]]@($missingUrl.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($null -eq $missingUrl.Failure -and $missingUrl.Calls.Count -eq 0 -and $missingUrlText.Contains("ADMIN_DATABASE_URL is not set")) "Missing ADMIN_DATABASE_URL did not fail closed without invoking the command."
    Assert-ManageFixture ($missingUrl.RemainingResponses -eq 0) "Missing ADMIN_DATABASE_URL left an unhandled prompt."

    [Environment]::SetEnvironmentVariable("ADMIN_DATABASE_URL", "postgres://bootstrap@db.example.test/remoteassist?sslmode=require", "Process")
    $cancelled = Invoke-ManageFixture @("18", "operator", "NO", "0")
    Assert-ManageFixture ($null -eq $cancelled.Failure -and $cancelled.Calls.Count -eq 0 -and $cancelled.RemainingResponses -eq 0) "A non-exact administrator confirmation invoked the command."
    Write-Host "PASS administrator provisioning menu requires environment credential, exact confirmation, and never exposes the URL"
    return
  }

  if ($DiagnoseOnly) {
    $healthCheckUrl = "https://ra.example.test/healthz"
    $menuDiagnose = Invoke-ManageFixture @("14", $healthCheckUrl, "0")
    Assert-ManageFixture ($null -eq $menuDiagnose.Failure) "The Diagnose menu action failed unexpectedly: $($menuDiagnose.Failure.Exception.Message)"
    Assert-ManageFixture ($menuDiagnose.Calls.Count -eq 3 -and $menuDiagnose.Calls[0].script -ceq "verify-deploy-config" -and $menuDiagnose.Calls[1].script -ceq "status-self-hosted" -and $menuDiagnose.Calls[2].script -ceq "logs-self-hosted") "The Diagnose menu action did not call configuration preflight, Status, and Logs exactly once."
    Assert-ManageFixture ($menuDiagnose.Calls[1].arguments.HealthCheckUrl -ceq $healthCheckUrl) "The Diagnose menu action did not forward the optional HTTPS endpoint to Status."
    Assert-ManageFixture ($menuDiagnose.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl" -and $menuDiagnose.Calls[2].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "The Diagnose menu action unexpectedly forwarded the health endpoint outside Status."
    foreach ($call in $menuDiagnose.Calls) {
      Assert-ManageFixture ($call.arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $call.arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The Diagnose menu action changed or omitted the selected deployment paths."
    }
    Assert-ManageFixture ($menuDiagnose.RemainingResponses -eq 0) "The Diagnose menu action did not consume exactly the selection, health URL, and exit inputs."
    $menuDiagnoseText = [string]::Join("`n", [string[]]@($menuDiagnose.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($menuDiagnoseText.Contains("Diagnosis collection: COMPLETE. Configuration, Status and Logs were collected; this does not guarantee deployment health.")) "The Diagnose menu action did not report collection success without claiming service health."
    Assert-ManageFixture ($menuDiagnoseText.Contains("explicitly choose Start or Start selected services to retry") -and $menuDiagnoseText.Contains("Diagnose made no service changes.")) "The Diagnose menu action did not provide an explicit, non-mutating recovery next step."
    Assert-ManageFixture (@($menuDiagnose.Calls | ForEach-Object { [string]$_.script } | Where-Object { $_ -in @("start-self-hosted", "stop-self-hosted", "restart-self-hosted", "upgrade-self-hosted") }).Count -eq 0) "The read-only Diagnose action invoked a service-mutating command."
    Write-Host "PASS menu Diagnose option runs Status then Logs with selected paths and one optional health URL"

    $directDiagnose = Invoke-ManageFixture @() "Diagnose" $healthCheckUrl
    Assert-ManageFixture ($null -eq $directDiagnose.Failure) "Direct -Action Diagnose failed or prompted for input: $($directDiagnose.Failure.Exception.Message)"
    Assert-ManageFixture ($directDiagnose.Calls.Count -eq 3 -and $directDiagnose.Calls[0].script -ceq "verify-deploy-config" -and $directDiagnose.Calls[1].script -ceq "status-self-hosted" -and $directDiagnose.Calls[2].script -ceq "logs-self-hosted") "Direct -Action Diagnose did not invoke configuration preflight, Status, and Logs exactly once."
    Assert-ManageFixture ($directDiagnose.Calls[1].arguments.HealthCheckUrl -ceq $healthCheckUrl -and $directDiagnose.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl" -and $directDiagnose.Calls[2].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "Direct -Action Diagnose did not scope the explicit health endpoint to Status only."
    Assert-ManageFixture ($directDiagnose.RemainingResponses -eq 0) "Direct -Action Diagnose unexpectedly prompted for input."
    $directDiagnoseText = [string]::Join("`n", [string[]]@($directDiagnose.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($directDiagnoseText.Contains("Diagnosis collection: COMPLETE.")) "Direct -Action Diagnose did not expose its completed result state."
    Write-Host "PASS direct -Action Diagnose is noninteractive and keeps the endpoint scoped to Status"

    $failedStatus = Invoke-ManageFixture @("14", $healthCheckUrl, "0") "Menu" "" "status-self-hosted"
    Assert-ManageFixture ($null -eq $failedStatus.Failure) "A failed Status check prevented Diagnose from returning safely: $($failedStatus.Failure.Exception.Message)"
    Assert-ManageFixture ($failedStatus.Calls.Count -eq 3 -and $failedStatus.Calls[0].script -ceq "verify-deploy-config" -and $failedStatus.Calls[1].script -ceq "status-self-hosted" -and $failedStatus.Calls[2].script -ceq "logs-self-hosted") "Diagnose did not continue to Logs after Status failed."
    Assert-ManageFixture ($failedStatus.RemainingResponses -eq 0) "Diagnose did not return to the menu after Status failure."
    $failedStatusText = [string]::Join("`n", [string[]]@($failedStatus.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedStatusText -notmatch [regex]::Escape($secretMarker)) "Diagnose exposed a raw delegated Status error."
    Assert-ManageFixture ($failedStatusText.Contains("Diagnosis collection: INCOMPLETE.") -and $failedStatusText.Contains("check Docker Engine and the selected environment/Compose files")) "Status failure did not expose incomplete state and safe local recovery steps."
    Write-Host "PASS Diagnose continues to Logs after a Status failure without exposing raw error text"

    $failedLogs = Invoke-ManageFixture @("14", "", "0") "Menu" "" "logs-self-hosted"
    Assert-ManageFixture ($null -eq $failedLogs.Failure) "A failed Logs query did not return to the menu safely: $($failedLogs.Failure.Exception.Message)"
    Assert-ManageFixture ($failedLogs.Calls.Count -eq 3 -and $failedLogs.Calls[0].script -ceq "verify-deploy-config" -and $failedLogs.Calls[1].script -ceq "status-self-hosted" -and $failedLogs.Calls[2].script -ceq "logs-self-hosted") "The Logs failure case did not complete all read-only steps in order."
    Assert-ManageFixture ($failedLogs.RemainingResponses -eq 0) "The Logs failure case did not return to the menu for exit."
    $failedLogsText = [string]::Join("`n", [string[]]@($failedLogs.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedLogsText -notmatch [regex]::Escape($secretMarker)) "Diagnose exposed a raw delegated Logs error."
    Assert-ManageFixture ($failedLogsText.Contains("Diagnosis collection: INCOMPLETE.") -and $failedLogsText.Contains("run Diagnose again")) "Logs failure did not expose incomplete state and a safe retry path."
    Write-Host "PASS Diagnose safely returns to the menu after a Logs failure"
    Write-Host "PASS read-only Diagnose fixture"
    return
  }

  if ($StartSelectedOnly) {
    $selected = Invoke-ManageFixture @("9", " Signaling, caddy ", "0")
    Assert-ManageFixture ($null -eq $selected.Failure) "Selected-service start failed unexpectedly: $($selected.Failure.Exception.Message)"
    Assert-ManageFixture ($selected.Calls.Count -eq 1 -and $selected.Calls[0].script -ceq "start-selected-self-hosted") "Selected-service menu action did not delegate exactly once to the existing start command."
    Assert-ManageFixture ($selected.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $selected.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Selected-service start did not preserve the selected deployment paths."
    Assert-ManageFixture ((@($selected.Calls[0].arguments.Service) -join ",") -ceq "signaling,caddy") "Selected-service start did not trim and normalize the requested services."
    Assert-ManageFixture ($selected.RemainingResponses -eq 0) "Selected-service start did not consume the menu selection, service list, and exit selection."
    $selectedText = [string]::Join("`n", [string[]]@($selected.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($selectedText.Contains("Selected services started. Next choose Status to confirm health; no other services were started.")) "Selected-service start did not expose its explicit next-step result."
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

  if ($StartSelectedFailureOnly) {
    $failedSelectedStart = Invoke-ManageFixture -Responses @("9", "signaling, caddy", "D", "", "N", "0") -Action "Menu" -FailScriptName "start-selected-self-hosted" -EmitSafeDiagnosticOutput
    Assert-ManageFixture ($null -eq $failedSelectedStart.Failure) "A failed selected-service start should return to the menu for an explicit exit: $($failedSelectedStart.Failure.Exception.Message)"
    Assert-ManageFixture (($failedSelectedStart.Calls.script -join ",") -ceq "start-selected-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted") "The selected-service failure did not run exactly one read-only Diagnose after the single start attempt. Calls=$($failedSelectedStart.Calls.script -join ',')"
    Assert-ManageFixture ((@($failedSelectedStart.Calls[0].arguments.Service) -join ",") -ceq "signaling,caddy") "The failed start did not preserve the requested services."
    Assert-ManageFixture ($failedSelectedStart.RemainingResponses -eq 0) "The failed selected-service flow did not consume the diagnosis choice, empty health URL, retry choice, and explicit exit selection."
    Assert-ManageFixture ($failedSelectedStart.Calls[1].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl" -and $failedSelectedStart.Calls[2].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "Leaving the optional health URL empty unexpectedly changed the Diagnose calls."
    $failedSelectedStartText = [string]::Join("`n", [string[]]@($failedSelectedStart.Output | ForEach-Object { [string]$_ }))
    $selectedStartupGuidance = "Selected-service startup failed. Some requested services may already be running after a partial start. Use read-only Status and Logs to inspect and troubleshoot before you explicitly retry. No automatic retry, stop, or rollback was performed."
    Assert-ManageFixture ($failedSelectedStartText.Contains($selectedStartupGuidance)) "The failed selected-service start did not show its fixed safe recovery guidance."
    Assert-ManageFixture ([regex]::Matches($failedSelectedStartText, [regex]::Escape($selectedStartupGuidance)).Count -eq 1) "The selected-service recovery guidance was not shown exactly once."
    Assert-ManageFixture (!$failedSelectedStartText.Contains($secretMarker) -and !$failedSelectedStartText.Contains("Synthetic delegated failure")) "The failed selected-service start exposed raw delegated output."
    Assert-ManageFixture ($failedSelectedStartText.Contains("Safe fixture result from status-self-hosted.") -and $failedSelectedStartText.Contains("Safe fixture result from logs-self-hosted.")) "The read-only diagnosis did not return its safe Status and Logs results."
    Assert-ManageFixture ($failedSelectedStart.Prompts -ccontains "After reviewing the diagnosis, enter R to explicitly select services and retry; anything else returns") "The selected-service diagnosis did not offer a manual retry choice."
    $selectedStartMenuHeaderCount = [regex]::Matches($failedSelectedStartText, [regex]::Escape("RemoteAssist self-hosted deployment")).Count
    Assert-ManageFixture ($selectedStartMenuHeaderCount -eq 2) "The selected-service failure did not return to the menu after diagnosis and before the exit selection."

    $retriedSelectedStart = Invoke-ManageFixture -Responses @("9", "signaling, caddy", "D", "", "R", "signaling, caddy", "0") -Action "Menu" -FailOnceScripts @{ "start-selected-self-hosted" = "Synthetic transient selected-start failure: $secretMarker" } -EmitSafeDiagnosticOutput
    Assert-ManageFixture ($null -eq $retriedSelectedStart.Failure) "The explicitly retried selected-service start did not return cleanly."
    Assert-ManageFixture (($retriedSelectedStart.Calls.script -join ",") -ceq "start-selected-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted,start-selected-self-hosted") "Selected-service recovery did not diagnose before the explicit retry: $($retriedSelectedStart.Calls.script -join ',')."
    Assert-ManageFixture ((@($retriedSelectedStart.Calls[0].arguments.Service) -join ",") -ceq "signaling,caddy" -and (@($retriedSelectedStart.Calls[3].arguments.Service) -join ",") -ceq "signaling,caddy") "The selected-service retry did not preserve the explicitly re-entered service list."
    Assert-ManageFixture ($retriedSelectedStart.Prompts -ccontains "Enter D to run read-only Diagnose now, R to return and explicitly select services again, or anything else to return") "The selected-service failure did not expose the explicit retry entry point."

    $incompleteSelectedDiagnosis = Invoke-ManageFixture -Responses @("9", "signaling", "D", "", "0") -Action "Menu" -FailScriptName "start-selected-self-hosted" -FailureMessage "Synthetic transient selected-start failure" -FailSecondScriptName "status-self-hosted" -EmitSafeDiagnosticOutput
    Assert-ManageFixture (($incompleteSelectedDiagnosis.Calls.script -join ",") -ceq "start-selected-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted") "Incomplete selected-service diagnosis allowed a retry."
    $incompleteSelectedText = [string]::Join("`n", [string[]]@($incompleteSelectedDiagnosis.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($incompleteSelectedText.Contains("Diagnosis is incomplete; retry remains unavailable until all read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue.")) "Incomplete selected-service diagnosis did not disable retry."
    Assert-ManageFixture ($incompleteSelectedDiagnosis.Prompts -cnotcontains "After reviewing the diagnosis, enter R to explicitly select services and retry; anything else returns") "Incomplete selected-service diagnosis exposed a retry prompt."

    $noDiagnosis = Invoke-ManageFixture -Responses @("9", "signaling, caddy", "N", "0") -Action "Menu" -FailScriptName "start-selected-self-hosted"
    Assert-ManageFixture ($null -eq $noDiagnosis.Failure) "Declining read-only diagnosis did not return safely to the menu: $($noDiagnosis.Failure.Exception.Message)"
    Assert-ManageFixture ($noDiagnosis.Calls.Count -eq 1 -and $noDiagnosis.Calls[0].script -ceq "start-selected-self-hosted") "Declining diagnosis invoked an additional command. Calls=$($noDiagnosis.Calls.script -join ',')"
    Assert-ManageFixture ($noDiagnosis.RemainingResponses -eq 0) "Declining diagnosis did not return to the menu for the explicit exit selection."
    $noDiagnosisText = [string]::Join("`n", [string[]]@($noDiagnosis.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($noDiagnosisText.Contains($selectedStartupGuidance) -and !$noDiagnosisText.Contains($secretMarker) -and !$noDiagnosisText.Contains("Synthetic delegated failure")) "The no-diagnosis path did not retain safe startup guidance."
    Assert-ManageFixture ([regex]::Matches($noDiagnosisText, [regex]::Escape("RemoteAssist self-hosted deployment")).Count -eq 2) "Declining diagnosis did not return directly to the menu."
    Write-Host "PASS selected-service startup failure offers opt-in read-only Diagnose and safely returns to the menu"
    return
  }

  if ($BackupFreshnessOnly) {
    $healthCheckUrl = "https://ra.example.test/healthz"
    $menuStatus = Invoke-ManageFixture @("4", $healthCheckUrl, "0")
    Assert-ManageFixture ($null -eq $menuStatus.Failure) "The menu status action with backup freshness failed unexpectedly: $($menuStatus.Failure.Exception.Message)"
    Assert-ManageFixture ($menuStatus.Calls.Count -eq 1 -and $menuStatus.Calls[0].script -ceq "status-self-hosted") "The menu status action did not delegate exactly once to the existing status command."
    Assert-ManageFixture ($menuStatus.Calls[0].arguments.IncludeBackupFreshness -eq $true) "The menu status action did not enable the read-only backup freshness report."
    Assert-ManageFixture ($menuStatus.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "Enabling backup freshness stopped the menu from forwarding the optional HTTPS health endpoint."
    Assert-ManageFixture ($menuStatus.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $menuStatus.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The menu status action changed the selected deployment paths."
    Assert-ManageFixture ($menuStatus.RemainingResponses -eq 0) "The menu status action did not consume its menu selection, health endpoint, and exit inputs."
    Write-Host "PASS menu status enables backup freshness and preserves the optional health endpoint exactly once"

    $directStatus = Invoke-ManageFixture @() "Status"
    Assert-ManageFixture ($null -eq $directStatus.Failure) "Direct -Action Status failed unexpectedly: $($directStatus.Failure.Exception.Message)"
    Assert-ManageFixture ($directStatus.Calls.Count -eq 1 -and $directStatus.Calls[0].script -ceq "status-self-hosted") "Direct -Action Status did not delegate exactly once."
    Assert-ManageFixture ($directStatus.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "IncludeBackupFreshness") "Direct -Action Status changed its default by enabling the menu-only backup freshness report."
    Assert-ManageFixture ($directStatus.RemainingResponses -eq 0) "Direct -Action Status unexpectedly prompted for input."
    Write-Host "PASS direct -Action Status retains the existing backup freshness default"
    return
  }

  if ($ResourcesOnly) {
    $menuResources = Invoke-ManageFixture @("13", "0")
    Assert-ManageFixture ($null -eq $menuResources.Failure) "The menu resource snapshot failed unexpectedly: $($menuResources.Failure.Exception.Message)"
    Assert-ManageFixture ($menuResources.Calls.Count -eq 1 -and $menuResources.Calls[0].script -ceq "report-self-hosted-resources") "The Resources menu action did not delegate exactly once to the read-only report command."
    $menuResourceArgumentNames = @($menuResources.Calls[0].arguments.PSObject.Properties.Name)
    Assert-ManageFixture ($menuResourceArgumentNames.Count -eq 2 -and $menuResourceArgumentNames -contains "EnvFile" -and $menuResourceArgumentNames -contains "ComposeFile") "The Resources menu action passed unexpected parameters or omitted a selected deployment path."
    Assert-ManageFixture ($menuResources.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $menuResources.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The Resources menu action changed the selected deployment paths."
    Assert-ManageFixture ($menuResources.RemainingResponses -eq 0) "The Resources menu action prompted for unexpected input."
    Write-Host "PASS menu option 13 delegates one resource snapshot with only the selected deployment paths"

    $directResources = Invoke-ManageFixture @() "Resources"
    Assert-ManageFixture ($null -eq $directResources.Failure) "Direct -Action Resources failed or prompted for input: $($directResources.Failure.Exception.Message)"
    Assert-ManageFixture ($directResources.Calls.Count -eq 1 -and $directResources.Calls[0].script -ceq "report-self-hosted-resources") "Direct -Action Resources did not delegate exactly once to the read-only report command."
    $directResourceArgumentNames = @($directResources.Calls[0].arguments.PSObject.Properties.Name)
    Assert-ManageFixture ($directResourceArgumentNames.Count -eq 2 -and $directResourceArgumentNames -contains "EnvFile" -and $directResourceArgumentNames -contains "ComposeFile") "Direct -Action Resources passed unexpected parameters or omitted a selected deployment path."
    Assert-ManageFixture ($directResources.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $directResources.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct -Action Resources changed the selected deployment paths."
    Assert-ManageFixture ($directResources.RemainingResponses -eq 0) "Direct -Action Resources unexpectedly consumed input."
    Write-Host "PASS direct -Action Resources is noninteractive and delegates exactly once"
    return
  }

  if ($StartHealthUrlOnly) {
    $healthCheckUrl = "https://ra.example.test/healthz"
    $menuStart = Invoke-ManageFixture @("3", $healthCheckUrl, "0")
    Assert-ManageFixture ($null -eq $menuStart.Failure) "The menu start action with an HTTPS health endpoint failed unexpectedly: $($menuStart.Failure.Exception.Message)"
    Assert-ManageFixture ($menuStart.Calls.Count -eq 1 -and $menuStart.Calls[0].script -ceq "start-self-hosted") "The menu Start action did not delegate exactly once to the existing startup command."
    Assert-ManageFixture ($menuStart.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "The menu Start action did not forward the optional HTTPS health endpoint."
    Assert-ManageFixture ($menuStart.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $menuStart.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The menu Start action changed the selected deployment paths."
    Assert-ManageFixture ($menuStart.RemainingResponses -eq 0) "The menu Start action did not consume exactly the selection, health endpoint, and exit inputs."
    Write-Host "PASS menu Start forwards one optional HTTPS health endpoint with selected deployment paths"

    $composeOnlyStart = Invoke-ManageFixture @("3", "", "0")
    Assert-ManageFixture ($null -eq $composeOnlyStart.Failure) "The menu Start action without an HTTPS endpoint failed unexpectedly: $($composeOnlyStart.Failure.Exception.Message)"
    Assert-ManageFixture ($composeOnlyStart.Calls.Count -eq 1 -and $composeOnlyStart.Calls[0].script -ceq "start-self-hosted") "The menu Start action without an endpoint did not delegate exactly once to the existing startup command."
    Assert-ManageFixture ($composeOnlyStart.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "HealthCheckUrl") "Leaving the menu HTTPS endpoint blank unexpectedly changed Compose-only startup behavior."
    Assert-ManageFixture ($composeOnlyStart.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $composeOnlyStart.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Compose-only menu Start changed the selected deployment paths."
    Assert-ManageFixture ($composeOnlyStart.RemainingResponses -eq 0) "Compose-only menu Start did not consume exactly the selection, blank endpoint, and exit inputs."
    Write-Host "PASS blank optional endpoint preserves Compose-only startup"

    $explicitStart = Invoke-ManageFixture @() "Start" $healthCheckUrl
    Assert-ManageFixture ($null -eq $explicitStart.Failure) "Direct -Action Start with an explicit endpoint failed or prompted for input: $($explicitStart.Failure.Exception.Message)"
    Assert-ManageFixture ($explicitStart.Calls.Count -eq 1 -and $explicitStart.Calls[0].script -ceq "start-self-hosted") "Direct -Action Start did not delegate exactly once to the existing startup command."
    Assert-ManageFixture ($explicitStart.Calls[0].arguments.HealthCheckUrl -ceq $healthCheckUrl) "Direct -Action Start did not forward the explicit HTTPS health endpoint."
    Assert-ManageFixture ($explicitStart.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $explicitStart.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct -Action Start changed the selected deployment paths."
    Assert-ManageFixture ($explicitStart.RemainingResponses -eq 0) "Direct -Action Start unexpectedly prompted for input."
    Write-Host "PASS direct -Action Start forwards the explicit endpoint without prompting"
    return
  }

  if ($BackupOnly) {
    $requestedOutput = Join-Path $fixtureRoot "manual backup.dump"
    $customBackup = Invoke-ManageFixture @("10", $requestedOutput, "0")
    Assert-ManageFixture ($null -eq $customBackup.Failure) "The menu backup action failed unexpectedly: $($customBackup.Failure.Exception.Message)"
    Assert-ManageFixture ($customBackup.Calls.Count -eq 1 -and $customBackup.Calls[0].script -ceq "backup-postgres") "The backup menu action did not delegate exactly once to the backup command."
    Assert-ManageFixture ($customBackup.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $customBackup.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The backup menu action did not preserve the selected deployment paths."
    Assert-ManageFixture ($customBackup.Calls[0].arguments.Output -ceq $requestedOutput) "The backup menu action did not forward the requested output path unchanged."
    Assert-ManageFixture ($customBackup.RemainingResponses -eq 0) "The backup menu action did not consume its selection, output path, and exit inputs."
    Write-Host "PASS menu backup forwards the selected deployment and custom output paths exactly once"

    $defaultBackup = Invoke-ManageFixture @("10", "", "0")
    Assert-ManageFixture ($null -eq $defaultBackup.Failure) "The default-output backup action failed unexpectedly: $($defaultBackup.Failure.Exception.Message)"
    Assert-ManageFixture ($defaultBackup.Calls.Count -eq 1 -and $defaultBackup.Calls[0].script -ceq "backup-postgres") "The default-output backup action did not delegate exactly once."
    Assert-ManageFixture ($defaultBackup.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $defaultBackup.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The default-output backup action did not preserve the selected deployment paths."
    Assert-ManageFixture ($defaultBackup.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "Output") "The default-output backup action overrode the backup script's unique default path."
    Assert-ManageFixture ($defaultBackup.RemainingResponses -eq 0) "The default-output backup action did not consume its selection, empty output path, and exit inputs."
    Write-Host "PASS empty backup output preserves the backup command's unique default path"

    $directBackup = Invoke-ManageFixture @() "Backup"
    Assert-ManageFixture ($null -eq $directBackup.Failure) "Direct -Action Backup should use the default output without prompting: $($directBackup.Failure.Exception.Message)"
    Assert-ManageFixture ($directBackup.Calls.Count -eq 1 -and $directBackup.Calls[0].script -ceq "backup-postgres") "Direct -Action Backup did not delegate exactly once."
    Assert-ManageFixture ($directBackup.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $directBackup.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Direct -Action Backup did not preserve the selected deployment paths."
    Assert-ManageFixture ($directBackup.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "Output" -and $directBackup.RemainingResponses -eq 0) "Direct -Action Backup prompted for or overrode the default output path."
    Write-Host "PASS direct -Action Backup is noninteractive and uses the unique default path"

    $existingOutput = Join-Path $fixtureRoot "existing backup.dump"
    $originalArchive = "SYNTHETIC_EXISTING_ARCHIVE_CONTENT"
    $originalSidecar = "SYNTHETIC_EXISTING_SIDECAR_CONTENT"
    [System.IO.File]::WriteAllText($existingOutput, $originalArchive, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText("$existingOutput.sha256", $originalSidecar, [System.Text.UTF8Encoding]::new($false))
    $cancelOverwrite = Invoke-ManageFixture @("10", $existingOutput, "CANCEL", "0")
    Assert-ManageFixture ($null -eq $cancelOverwrite.Failure) "Cancelling replacement of an existing backup should return normally: $($cancelOverwrite.Failure.Exception.Message)"
    Assert-ManageFixture ($cancelOverwrite.Calls.Count -eq 0) "The backup command ran before overwrite was explicitly confirmed."
    Assert-ManageFixture ([System.IO.File]::ReadAllText($existingOutput) -ceq $originalArchive -and [System.IO.File]::ReadAllText("$existingOutput.sha256") -ceq $originalSidecar) "Cancelling overwrite changed the existing archive or sidecar."
    Assert-ManageFixture ($cancelOverwrite.RemainingResponses -eq 0) "Cancelling overwrite did not return to the menu for the exit selection."
    Write-Host "PASS cancelling overwrite preserves the synthetic archive and sidecar without invoking backup"

    $confirmedOverwrite = Invoke-ManageFixture @("10", $existingOutput, "OVERWRITE", "0")
    Assert-ManageFixture ($null -eq $confirmedOverwrite.Failure) "Explicitly confirming backup overwrite failed unexpectedly: $($confirmedOverwrite.Failure.Exception.Message)"
    Assert-ManageFixture ($confirmedOverwrite.Calls.Count -eq 1 -and $confirmedOverwrite.Calls[0].script -ceq "backup-postgres") "Explicit OVERWRITE did not delegate the backup command exactly once."
    Assert-ManageFixture ($confirmedOverwrite.Calls[0].arguments.Output -ceq $existingOutput) "Explicit OVERWRITE did not forward the existing archive path unchanged."
    Assert-ManageFixture ($confirmedOverwrite.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $confirmedOverwrite.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "Explicit OVERWRITE did not preserve the selected deployment paths."
    Assert-ManageFixture ($confirmedOverwrite.RemainingResponses -eq 0) "Explicit OVERWRITE did not consume its confirmation and exit selections."
    Write-Host "PASS explicit OVERWRITE delegates exactly once with the selected archive path"

    $sidecarOnlyOutput = Join-Path $fixtureRoot "sidecar-only backup.dump"
    $sidecarOnlyContent = "SYNTHETIC_ORPHAN_SIDECAR_CONTENT"
    [System.IO.File]::WriteAllText("$sidecarOnlyOutput.sha256", $sidecarOnlyContent, [System.Text.UTF8Encoding]::new($false))
    Assert-ManageFixture (!(Test-Path -LiteralPath $sidecarOnlyOutput -PathType Leaf)) "The sidecar-only fixture unexpectedly created an archive."
    $cancelSidecarOnlyOverwrite = Invoke-ManageFixture @("10", $sidecarOnlyOutput, "CANCEL", "0")
    Assert-ManageFixture ($null -eq $cancelSidecarOnlyOverwrite.Failure) "Cancelling replacement when only a sidecar exists should return normally: $($cancelSidecarOnlyOverwrite.Failure.Exception.Message)"
    Assert-ManageFixture ($cancelSidecarOnlyOverwrite.Calls.Count -eq 0) "The backup command ran when only an existing sidecar was present and overwrite was cancelled."
    Assert-ManageFixture (!(Test-Path -LiteralPath $sidecarOnlyOutput -PathType Leaf) -and [System.IO.File]::ReadAllText("$sidecarOnlyOutput.sha256") -ceq $sidecarOnlyContent) "Cancelling the sidecar-only overwrite changed or removed the existing sidecar."
    Assert-ManageFixture ($cancelSidecarOnlyOverwrite.RemainingResponses -eq 0) "Cancelling the sidecar-only overwrite did not return to the menu for the exit selection."
    Write-Host "PASS cancelling sidecar-only overwrite preserves the sidecar without invoking backup"
    Write-Host "PASS manual database backup fixture"
    return
  }

  if ($RestoreOnly) {
    $latestRestore = Invoke-ManageFixture @("11", "", "RESTORE", "0")
    Assert-ManageFixture ($null -eq $latestRestore.Failure) "The confirmed latest-backup restore failed unexpectedly: $($latestRestore.Failure.Exception.Message)"
    Assert-ManageFixture ($latestRestore.Calls.Count -eq 1 -and $latestRestore.Calls[0].script -ceq "restore-postgres") "The latest-backup restore did not delegate exactly once to the restore command."
    Assert-ManageFixture ($latestRestore.Calls[0].arguments.Latest -eq $true -and $latestRestore.Calls[0].arguments.RequireChecksum -eq $true) "The latest-backup restore did not require the adjacent SHA-256 sidecar."
    Assert-ManageFixture ($latestRestore.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "InputFile") "The latest-backup restore unexpectedly overrode the latest archive selection."
    Assert-ManageFixture ($latestRestore.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $latestRestore.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The latest-backup restore did not preserve the selected deployment paths."
    Assert-ManageFixture ($latestRestore.RemainingResponses -eq 0) "The latest-backup restore did not consume its selection, empty path, confirmation, and exit inputs."
    Write-Host "PASS confirmed latest restore requires checksum and preserves deployment paths"

    $requestedArchive = Join-Path $fixtureRoot "selected recovery archive.dump"
    $customRestore = Invoke-ManageFixture @("11", $requestedArchive, "RESTORE", "0")
    Assert-ManageFixture ($null -eq $customRestore.Failure) "The confirmed custom-archive restore failed unexpectedly: $($customRestore.Failure.Exception.Message)"
    Assert-ManageFixture ($customRestore.Calls.Count -eq 1 -and $customRestore.Calls[0].script -ceq "restore-postgres") "The custom-archive restore did not delegate exactly once."
    Assert-ManageFixture ($customRestore.Calls[0].arguments.InputFile -ceq $requestedArchive -and $customRestore.Calls[0].arguments.RequireChecksum -eq $true) "The custom-archive restore did not forward its exact path and require SHA-256 validation."
    Assert-ManageFixture ($customRestore.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "Latest") "The custom-archive restore also selected the latest archive."
    Assert-ManageFixture ($customRestore.Calls[0].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $customRestore.Calls[0].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The custom-archive restore did not preserve the selected deployment paths."
    Assert-ManageFixture ($customRestore.RemainingResponses -eq 0) "The custom-archive restore did not consume its selection, archive, confirmation, and exit inputs."
    Write-Host "PASS confirmed custom-archive restore forwards the path and requires checksum"

    foreach ($confirmation in @("restore", "")) {
      $cancelledRestore = Invoke-ManageFixture @("11", $requestedArchive, $confirmation, "0")
      Assert-ManageFixture ($null -eq $cancelledRestore.Failure) "Restore should return to the menu without an exact RESTORE confirmation: $($cancelledRestore.Failure.Exception.Message)"
      Assert-ManageFixture ($cancelledRestore.Calls.Count -eq 0) "Restore delegated without an exact RESTORE confirmation."
      Assert-ManageFixture ($cancelledRestore.RemainingResponses -eq 0) "Cancelled restore did not consume the confirmation and exit inputs."
      Write-Host "PASS restore confirmation '$confirmation' does not delegate"
    }

    $directRestore = Invoke-ManageFixture @() "Restore"
    Assert-ManageFixture ($null -ne $directRestore.Failure) "Direct -Action Restore bypassed the interactive confirmation flow."
    Assert-ManageFixture ($directRestore.Calls.Count -eq 0) "Direct -Action Restore invoked a destructive command."
    Write-Host "PASS direct -Action Restore cannot bypass interactive confirmation"

    $failedRestore = Invoke-ManageFixture @("11", "", "RESTORE", "0") "Menu" "" "restore-postgres"
    Assert-ManageFixture ($null -eq $failedRestore.Failure) "A failed restore should return to the menu and allow exit: $($failedRestore.Failure.Exception.Message)"
    Assert-ManageFixture ($failedRestore.Calls.Count -eq 1 -and $failedRestore.Calls[0].script -ceq "restore-postgres") "The failed restore was retried or did not invoke the restore command exactly once."
    Assert-ManageFixture ($failedRestore.RemainingResponses -eq 0) "The menu did not return after restore failure so the fixture could exit."
    $failedRestoreText = [string]::Join("`n", [string[]]@($failedRestore.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedRestoreText -match "(?i)may already be restored") "Restore failure did not warn that some data may already have been restored."
    Assert-ManageFixture ($failedRestoreText -match "(?i)do not retry") "Restore failure did not warn against blind retry."
    Assert-ManageFixture ($failedRestoreText -match "(?i)inspect the target database" -and $failedRestoreText -match "docs/database\.md") "Restore failure did not direct the operator to inspect the database and follow docs/database.md."
    Assert-ManageFixture (!$failedRestoreText.Contains($secretMarker) -and !$failedRestoreText.Contains("Synthetic delegated failure")) "Restore failure exposed the delegated error or synthetic secret marker."
    Write-Host "PASS restore failure warns to inspect before retrying, hides delegated output, and returns to the menu"
    Write-Host "PASS interactive restore fixture"
    return
  }

  if ($DnsPreflightOnly) {
    $domain = "assist.example.test"
    $expectedAddresses = "203.0.113.8, 2001:db8::8"
    $dnsPreflight = Invoke-ManageFixture @("12", $domain, $expectedAddresses, "0")
    Assert-ManageFixture ($null -eq $dnsPreflight.Failure) "The DNS preflight menu action failed unexpectedly: $($dnsPreflight.Failure.Exception.Message)"
    Assert-ManageFixture ($dnsPreflight.Calls.Count -eq 1 -and $dnsPreflight.Calls[0].script -ceq "check-public-server-dns") "The DNS preflight did not delegate exactly once to the read-only DNS checker."
    Assert-ManageFixture ($dnsPreflight.Calls[0].arguments.Domain -ceq $domain) "The DNS preflight did not forward the requested domain unchanged."
    Assert-ManageFixture ((@($dnsPreflight.Calls[0].arguments.ExpectedAddress) -join ",") -ceq "203.0.113.8,2001:db8::8") "The DNS preflight did not split and trim both IPv4 and IPv6 expected addresses."
    Assert-ManageFixture ($dnsPreflight.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "EnvFile" -and $dnsPreflight.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "ComposeFile") "The read-only DNS preflight unexpectedly received deployment or Docker configuration paths."
    Assert-ManageFixture ($dnsPreflight.RemainingResponses -eq 0) "The DNS preflight did not consume its menu selection, domain, expected addresses, and exit selection."
    Write-Host "PASS menu DNS preflight forwards an FQDN and IPv4/IPv6 expected address set exactly once"

    $dnsWithoutExpectedAddresses = Invoke-ManageFixture @("12", $domain, "", "0")
    Assert-ManageFixture ($null -eq $dnsWithoutExpectedAddresses.Failure) "DNS preflight without expected addresses failed unexpectedly: $($dnsWithoutExpectedAddresses.Failure.Exception.Message)"
    Assert-ManageFixture ($dnsWithoutExpectedAddresses.Calls.Count -eq 1 -and $dnsWithoutExpectedAddresses.Calls[0].script -ceq "check-public-server-dns") "DNS preflight without an expected set did not delegate exactly once."
    Assert-ManageFixture ($dnsWithoutExpectedAddresses.Calls[0].arguments.Domain -ceq $domain) "DNS preflight without an expected set changed the domain."
    Assert-ManageFixture ($dnsWithoutExpectedAddresses.Calls[0].arguments.PSObject.Properties.Name -cnotcontains "ExpectedAddress") "DNS preflight with an empty expected-address response still forwarded ExpectedAddress."
    Assert-ManageFixture ($dnsWithoutExpectedAddresses.RemainingResponses -eq 0) "DNS preflight without expected addresses did not consume its menu inputs."
    Write-Host "PASS empty expected-address input does not override the DNS checker's default behavior"

    $directDnsPreflight = Invoke-ManageFixture -Responses @() -Action "CheckDns" -Domain $domain -ExpectedAddress @("203.0.113.8", "2001:db8::8") -DnsServer "1.1.1.1"
    Assert-ManageFixture ($null -eq $directDnsPreflight.Failure) "Direct -Action CheckDns was rejected unexpectedly: $($directDnsPreflight.Failure.Exception.Message)"
    Assert-ManageFixture ($directDnsPreflight.Calls.Count -eq 1 -and $directDnsPreflight.Calls[0].script -ceq "check-public-server-dns") "Direct -Action CheckDns did not delegate exactly once to the read-only DNS checker."
    Assert-ManageFixture ($directDnsPreflight.Prompts.Count -eq 0) "Direct -Action CheckDns unexpectedly prompted when domain and expected addresses were supplied."
    Assert-ManageFixture ($directDnsPreflight.Calls[0].arguments.Domain -ceq $domain) "Direct -Action CheckDns changed the explicit domain."
    Assert-ManageFixture ((@($directDnsPreflight.Calls[0].arguments.ExpectedAddress) -join ",") -ceq "203.0.113.8,2001:db8::8") "Direct -Action CheckDns changed the explicit expected addresses."
    Assert-ManageFixture ($directDnsPreflight.Calls[0].arguments.DnsServer -ceq "1.1.1.1") "Direct -Action CheckDns did not forward the explicit DNS resolver."
    Assert-ManageFixture ($directDnsPreflight.RemainingResponses -eq 0) "Direct -Action CheckDns consumed unexpected input."
    Write-Host "PASS direct CheckDns action accepts explicit domain and expected addresses without prompting"

    $diagnoseWithDns = Invoke-ManageFixture -Responses @() -Action "Diagnose" -Domain $domain -ExpectedAddress @("203.0.113.8", "2001:db8::8") -DnsServer "1.1.1.1" -EmitSafeDiagnosticOutput
    Assert-ManageFixture ($null -eq $diagnoseWithDns.Failure) "Direct Diagnose with a DNS target failed unexpectedly: $($diagnoseWithDns.Failure.Exception.Message)"
    Assert-ManageFixture (($diagnoseWithDns.Calls.script -join ",") -ceq "verify-deploy-config,status-self-hosted,logs-self-hosted,check-public-server-dns") "Diagnose with an explicit domain did not collect configuration, status, logs, and DNS exactly once."
    Assert-ManageFixture ($diagnoseWithDns.Prompts.Count -eq 0 -and $diagnoseWithDns.RemainingResponses -eq 0) "Direct Diagnose with explicit DNS settings unexpectedly prompted."
    Assert-ManageFixture ($diagnoseWithDns.Calls[2].arguments.DnsServer -ceq "1.1.1.1") "Diagnose did not forward the explicit DNS resolver to its read-only check."
    $diagnoseWithDnsText = [string]::Join([Environment]::NewLine, [string[]]@($diagnoseWithDns.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($diagnoseWithDnsText.Contains("public DNS was also checked") -and !$diagnoseWithDnsText.Contains($secretMarker)) "Diagnose with DNS did not show safe combined completion guidance."
    Write-Host "PASS direct Diagnose combines status, logs, and explicit DNS preflight without deployment changes"

    $failedDnsPreflight = Invoke-ManageFixture @("12", $domain, $expectedAddresses, "0") "Menu" "" "check-public-server-dns"
    Assert-ManageFixture ($null -eq $failedDnsPreflight.Failure) "A failed DNS preflight should return to the menu and allow exit: $($failedDnsPreflight.Failure.Exception.Message)"
    Assert-ManageFixture ($failedDnsPreflight.Calls.Count -eq 1 -and $failedDnsPreflight.Calls[0].script -ceq "check-public-server-dns") "A failed DNS preflight was retried or invoked a non-DNS command."
    Assert-ManageFixture ($failedDnsPreflight.RemainingResponses -eq 0) "A failed DNS preflight did not return to the menu for the exit selection."
    $failedMenuHeaderCount = [regex]::Matches([string]::Join("`n", [string[]]@($failedDnsPreflight.Output | ForEach-Object { [string]$_ })), [regex]::Escape("RemoteAssist self-hosted deployment")).Count
    Assert-ManageFixture ($failedMenuHeaderCount -eq 2) "A failed DNS preflight did not redisplay the menu before exit."
    $failedDnsText = [string]::Join("`n", [string[]]@($failedDnsPreflight.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedDnsText -match "(?i)(DNS|domain|address|resolver)" -and $failedDnsText -match "(?i)(check|verify|preflight)") "A failed DNS preflight did not show its fixed safe recovery guidance."
    Assert-ManageFixture (!$failedDnsText.Contains($secretMarker) -and !$failedDnsText.Contains("Synthetic delegated failure")) "A failed DNS preflight exposed the delegated error or synthetic secret marker."
    Assert-ManageFixture (($failedDnsPreflight.Calls.script | Where-Object { $_ -cne "check-public-server-dns" }).Count -eq 0) "The DNS preflight fixture invoked an unexpected command that could change Docker or service state."
    Write-Host "PASS failed DNS preflight shows safe guidance, hides delegated output, does not retry, and returns to the menu"
    Write-Host "PASS public DNS preflight fixture"
    return
  }

  if ($StartRoleUpgradeRecoveryOnly) {
    $failureMessage = "The existing PostgreSQL volume is missing a configured migration or runtime role. This preflight made no database changes."
    $archive = "C:\Synthetic\remoteassist-verified-backup.dump"
    $recovery = Invoke-ManageFixture -Responses @("3", "", "U", $archive, "ROLE-UPGRADE", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage
    Assert-ManageFixture ($null -eq $recovery.Failure) "A confirmed missing-role startup failure did not return to the menu: $($recovery.Failure.Exception.Message)"
    Assert-ManageFixture (($recovery.Calls.script -join ",") -ceq "start-self-hosted,upgrade-postgres-roles") "The recovery flow did not run exactly one startup attempt then the explicit role upgrader: $($recovery.Calls.script -join ",")"
    Assert-ManageFixture ($recovery.Calls[1].arguments.BackupArchive -ceq $archive) "The role upgrader did not receive the operator-supplied backup archive."
    Assert-ManageFixture ($recovery.Calls[1].arguments.EnvFile -ceq [System.IO.Path]::GetFullPath($envFile) -and $recovery.Calls[1].arguments.ComposeFile -ceq [System.IO.Path]::GetFullPath($composeFile)) "The role upgrader did not retain the selected deployment configuration."
    Assert-ManageFixture ($recovery.RemainingResponses -eq 0) "The role recovery flow did not consume each confirmation and the menu exit."
    Assert-ManageFixture ($recovery.Prompts -contains "Type ROLE-UPGRADE to continue") "The recovery flow omitted its exact destructive-action confirmation."
    $recoveryText = [string]::Join("`n", [string[]]@($recovery.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($recoveryText.Contains("No automatic signaling restart was attempted") -or $recoveryText.Contains("Signaling was not automatically started")) "The role recovery flow did not keep the retry manual."
    Assert-ManageFixture (!$recoveryText.Contains($secretMarker) -and !$recoveryText.Contains("Synthetic delegated failure")) "The role recovery flow exposed raw delegated output."

    $createdBackup = Invoke-ManageFixture -Responses @("3", "", "U", "B", "ROLE-UPGRADE", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage
    Assert-ManageFixture ($null -eq $createdBackup.Failure) "Creating a fresh backup within the role recovery flow failed unexpectedly."
    Assert-ManageFixture (($createdBackup.Calls.script -join ",") -ceq "start-self-hosted,backup-postgres,upgrade-postgres-roles") "The fresh-backup option did not back up before role changes."
    $createdArchive = [string]$createdBackup.Calls[1].arguments.Output
    $localBackupDirectory = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $PSScriptRoot) ".local"))
    Assert-ManageFixture ($createdArchive.StartsWith($localBackupDirectory, [System.StringComparison]::OrdinalIgnoreCase) -and [System.IO.Path]::GetExtension($createdArchive) -ceq ".dump") "The automatic backup path was not a local custom-format archive under .local."
    Assert-ManageFixture ($createdBackup.Calls[2].arguments.BackupArchive -ceq $createdArchive) "The role upgrader did not use the just-created backup."

    $retriedBackup = Invoke-ManageFixture -Responses @("3", "", "U", "B", "B", "ROLE-UPGRADE", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage -FailOnceScriptName "backup-postgres"
    Assert-ManageFixture ($null -eq $retriedBackup.Failure) "An explicitly retried fresh backup did not finish the role upgrade flow."
    Assert-ManageFixture (($retriedBackup.Calls.script -join ",") -ceq "start-self-hosted,backup-postgres,backup-postgres,upgrade-postgres-roles") "The backup retry did not invoke a second backup before the role upgrader: $($retriedBackup.Calls.script -join ',')."
    $firstBackupAttempt = [string]$retriedBackup.Calls[1].arguments.Output
    $secondBackupAttempt = [string]$retriedBackup.Calls[2].arguments.Output
    Assert-ManageFixture ($firstBackupAttempt -cne $secondBackupAttempt) "Retry reused the failed backup archive instead of choosing a new path."
    Assert-ManageFixture ($retriedBackup.Calls[3].arguments.BackupArchive -ceq $secondBackupAttempt) "Role upgrader did not consume the successful retried backup."
    Assert-ManageFixture ($retriedBackup.Prompts -ccontains "Enter B to retry backup with a new archive, D for read-only Diagnose, or anything else to return") "Backup failure did not offer an explicit manual retry."
    $retriedBackupText = [string]::Join("`n", [string[]]@($retriedBackup.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture (!$retriedBackupText.Contains($secretMarker) -and !$retriedBackupText.Contains("Synthetic one-time delegated failure")) "Backup retry exposed a raw delegated error or synthetic secret."

    $failedBackup = Invoke-ManageFixture -Responses @("3", "", "U", "B", "D", "", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage -FailSecondScriptName "backup-postgres"
    Assert-ManageFixture ($null -eq $failedBackup.Failure) "A failed backup did not return to read-only diagnosis."
    Assert-ManageFixture (($failedBackup.Calls.script -join ",") -ceq "start-self-hosted,backup-postgres,verify-deploy-config,status-self-hosted,logs-self-hosted") "A failed backup reached role changes or skipped the requested diagnosis."
    $failedBackupText = [string]::Join("`n", [string[]]@($failedBackup.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedBackupText.Contains("Backup did not complete. No role changes were attempted.") -and !$failedBackupText.Contains($secretMarker)) "A failed backup did not provide safe recovery guidance."
    Assert-ManageFixture ($failedBackup.Prompts -ccontains "Enter B to retry backup with a new archive, D for read-only Diagnose, or anything else to return") "A failed backup did not offer explicit retry and read-only diagnosis choices."

    $fullRecovery = Invoke-ManageFixture -Responses @("3", "", "U", "B", "D", "", "3", "", "U", "B", "ROLE-UPGRADE", "3", "", "0") -Action "Menu" -FailOnceScripts @{ "start-self-hosted" = @($failureMessage, $failureMessage); "backup-postgres" = "Synthetic transient backup failure: $secretMarker" }
    Assert-ManageFixture ($null -eq $fullRecovery.Failure) "The complete role recovery and explicit Start sequence failed unexpectedly."
    Assert-ManageFixture (($fullRecovery.Calls.script -join ",") -ceq "start-self-hosted,backup-postgres,verify-deploy-config,status-self-hosted,logs-self-hosted,start-self-hosted,backup-postgres,upgrade-postgres-roles,start-self-hosted") "Recovery did not follow failure, read-only diagnosis, explicit retry, confirmed upgrade, then explicit Start: $($fullRecovery.Calls.script -join ',')."
    Assert-ManageFixture ($fullRecovery.Calls[6].arguments.BackupArchive -ceq $fullRecovery.Calls[5].arguments.Output) "The confirmed role upgrade did not consume the successfully retried archive."
    $fullRecoveryText = [string]::Join("`n", [string[]]@($fullRecovery.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($fullRecoveryText.Contains("Diagnosis collection: COMPLETE. Configuration, Status and Logs were collected; this does not guarantee deployment health.") -and $fullRecoveryText.Contains("Role upgrade completed. Signaling was not automatically started; choose Start explicitly to retry.") -and !$fullRecoveryText.Contains($secretMarker)) "Recovery omitted diagnostic results, the manual Start boundary, or exposed a synthetic secret."

    $cancelled = Invoke-ManageFixture -Responses @("3", "", "U", "", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage
    Assert-ManageFixture ($null -eq $cancelled.Failure -and ($cancelled.Calls.script -join ",") -ceq "start-self-hosted") "Blank backup input did not cancel before the role upgrade."
    Assert-ManageFixture ($cancelled.RemainingResponses -eq 0) "Backup cancellation did not return cleanly to the menu."
    $declined = Invoke-ManageFixture -Responses @("3", "", "U", $archive, "NOT-ROLE-UPGRADE", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage
    Assert-ManageFixture ($null -eq $declined.Failure -and ($declined.Calls.script -join ",") -ceq "start-self-hosted") "A non-matching confirmation did not cancel the role upgrade."
    Assert-ManageFixture ($declined.RemainingResponses -eq 0) "Confirmation cancellation did not return cleanly to the menu."
    $failedUpgrade = Invoke-ManageFixture -Responses @("3", "", "U", $archive, "ROLE-UPGRADE", "D", "", "", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $failureMessage -FailSecondScriptName "upgrade-postgres-roles"
    Assert-ManageFixture ($null -eq $failedUpgrade.Failure) "A failed role upgrade did not offer read-only diagnosis and return to the menu. Failure=$([string]$failedUpgrade.Failure); Calls=$($failedUpgrade.Calls.script -join ','); Prompts=$($failedUpgrade.Prompts -join ' | '); Output=$([string]::Join(' | ', [string[]]@($failedUpgrade.Output | ForEach-Object { [string]$_ })))"
    Assert-ManageFixture (($failedUpgrade.Calls.script -join ",") -ceq "start-self-hosted,upgrade-postgres-roles,verify-deploy-config,status-self-hosted,logs-self-hosted") "A failed role upgrade did not proceed only to explicitly requested read-only diagnosis."
    Assert-ManageFixture ($failedUpgrade.RemainingResponses -eq 0) "Failed-upgrade diagnosis left an unhandled prompt."
    $failedUpgradeText = [string]::Join("`n", [string[]]@($failedUpgrade.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($failedUpgradeText.Contains("backup/upgrade step did not report success") -and $failedUpgradeText.Contains("Diagnosis collection: COMPLETE")) "Failed-upgrade recovery did not report the failed action and the completed diagnosis."
    Assert-ManageFixture (!$failedUpgradeText.Contains($secretMarker) -and !$failedUpgradeText.Contains("Synthetic delegated failure")) "Failed-upgrade recovery exposed raw delegated output."

    $incompleteUpgradeDiagnosis = Invoke-ManageFixture -Responses @("3", "", "U", $archive, "ROLE-UPGRADE", "D", "", "0") -Action "Menu" -FailOnceScripts @{ "start-self-hosted" = $failureMessage; "upgrade-postgres-roles" = "Synthetic transient role-upgrade failure" } -FailSecondScriptName "status-self-hosted" -EmitSafeDiagnosticOutput
    Assert-ManageFixture (($incompleteUpgradeDiagnosis.Calls.script -join ",") -ceq "start-self-hosted,upgrade-postgres-roles,verify-deploy-config,status-self-hosted,logs-self-hosted") "Incomplete role-upgrade diagnosis allowed a backup retry."
    $incompleteUpgradeText = [string]::Join("`n", [string[]]@($incompleteUpgradeDiagnosis.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($incompleteUpgradeText.Contains("Diagnosis is incomplete; retry remains unavailable until all read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue.")) "Incomplete role-upgrade diagnosis did not disable retry."
    Assert-ManageFixture ($incompleteUpgradeDiagnosis.Prompts -cnotcontains "After reviewing the diagnosis, enter U to retry with a fresh verified backup; anything else returns") "Incomplete role-upgrade diagnosis exposed a retry prompt."

    $retriedUpgrade = Invoke-ManageFixture -Responses @("3", "", "U", $archive, "ROLE-UPGRADE", "D", "", "U", "B", "ROLE-UPGRADE", "3", "", "0") -Action "Menu" -FailOnceScripts @{ "start-self-hosted" = $failureMessage; "upgrade-postgres-roles" = "Synthetic transient role-upgrade failure: $secretMarker" }
    Assert-ManageFixture ($null -eq $retriedUpgrade.Failure) "An explicitly retried role upgrade did not return cleanly to the menu."
    Assert-ManageFixture (($retriedUpgrade.Calls.script -join ",") -ceq "start-self-hosted,upgrade-postgres-roles,verify-deploy-config,status-self-hosted,logs-self-hosted,backup-postgres,upgrade-postgres-roles,start-self-hosted") "Failed upgrade recovery did not diagnose before the explicit backup-verified retry, then manual Start: $($retriedUpgrade.Calls.script -join ',')."
    $retryArchive = [string]$retriedUpgrade.Calls[4].arguments.Output
    Assert-ManageFixture ($retriedUpgrade.Calls[5].arguments.BackupArchive -ceq $retryArchive) "The retried upgrader did not consume the freshly verified backup."
    Assert-ManageFixture ([regex]::Matches(($retriedUpgrade.Prompts -join "`n"), [regex]::Escape("Type ROLE-UPGRADE to continue")).Count -eq 2) "Both the initial and retried role upgrades require exact independent confirmation."
    Assert-ManageFixture ($retriedUpgrade.Prompts -ccontains "Enter D to run read-only Diagnose before deciding whether to retry; anything else returns") "Failed role upgrade did not require read-only diagnosis before retry."
    Assert-ManageFixture ($retriedUpgrade.Prompts -ccontains "After reviewing the diagnosis, enter U to retry with a fresh verified backup; anything else returns") "Failed role upgrade did not offer a user-selected retry after diagnosis."
    $retriedUpgradeText = [string]::Join("`n", [string[]]@($retriedUpgrade.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($retriedUpgradeText.Contains("The backup/upgrade step did not report success. Review read-only diagnostics before any retry. Signaling was not started.") -and $retriedUpgradeText.Contains("Diagnosis collection: COMPLETE. Configuration, Status and Logs were collected; this does not guarantee deployment health.") -and $retriedUpgradeText.Contains("Role upgrade completed. Signaling was not automatically started; choose Start explicitly to retry.") -and !$retriedUpgradeText.Contains($secretMarker)) "Upgrade retry did not preserve safe diagnosis, success, and manual Start feedback."
    Write-Host "PASS missing-role startup recovery requires a supplied backup and explicit confirmation; restart remains manual"
    return
  }

  if ($StartFailureOnly) {
    $failedStart = Invoke-ManageFixture -Responses @("3", "", "D", "", "N", "0") -Action "Menu" -FailScriptName "start-self-hosted" -EmitSafeDiagnosticOutput
    Assert-ManageFixture ($null -eq $failedStart.Failure) "A failed menu startup should allow read-only diagnosis and return to the menu: $($failedStart.Failure.Exception.Message)"
    Assert-ManageFixture (($failedStart.Calls.script -join ",") -ceq "start-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted") "A failed startup did not make one start attempt followed by exactly one read-only Diagnose. Calls=$($failedStart.Calls.script -join ',')"
    Assert-ManageFixture ($failedStart.RemainingResponses -eq 0) "The failed startup flow did not consume the health URLs, diagnosis choice, and menu exit."
    $failedStartText = [string]::Join("`n", [string[]]@($failedStart.Output | ForEach-Object { [string]$_ }))
    $startupGuidance = "Startup failed. Some services may already be running after a partial startup. Use read-only Status and Logs to inspect and troubleshoot before you explicitly retry. No automatic retry, stop, or rollback was performed."
    Assert-ManageFixture ($failedStartText.Contains($startupGuidance)) "The failed startup did not show the fixed safe partial-startup guidance."
    Assert-ManageFixture ([regex]::Matches($failedStartText, [regex]::Escape($startupGuidance)).Count -eq 1) "The startup recovery guidance was not shown exactly once."
    Assert-ManageFixture ($failedStart.Prompts -ccontains "Enter D to run read-only Diagnose now, R to return and explicitly retry Start, or anything else to return") "The failed startup did not offer the opt-in read-only Diagnose and retry choices."
    Assert-ManageFixture (!$failedStartText.Contains($secretMarker) -and !$failedStartText.Contains("Synthetic delegated failure")) "The failed startup exposed the delegated error or synthetic secret marker."
    Assert-ManageFixture ($failedStartText.Contains("Safe fixture result from status-self-hosted.") -and $failedStartText.Contains("Safe fixture result from logs-self-hosted.")) "Read-only Diagnose did not return its safe Status and Logs results after startup failure."
    Assert-ManageFixture ($failedStartText.Contains("Diagnosis collection: COMPLETE.") -and $failedStartText.Contains("explicitly choose Start or Start selected services to retry")) "The startup failure flow did not close with a clear diagnosis result and manual recovery path."
    Assert-ManageFixture ([regex]::Matches($failedStartText, [regex]::Escape("RemoteAssist self-hosted deployment")).Count -eq 2) "The diagnosed startup failure did not return to the menu."
    $retriedStart = Invoke-ManageFixture -Responses @("3", "", "D", "", "R", "", "0") -Action "Menu" -FailOnceScripts @{ "start-self-hosted" = "Synthetic transient startup failure: $secretMarker" } -EmitSafeDiagnosticOutput
    Assert-ManageFixture ($null -eq $retriedStart.Failure) "The explicitly retried full startup did not return cleanly."
    Assert-ManageFixture (($retriedStart.Calls.script -join ",") -ceq "start-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted,start-self-hosted") "Full startup recovery did not diagnose before the explicit retry: $($retriedStart.Calls.script -join ',')."
    Assert-ManageFixture ($retriedStart.Prompts -ccontains "After reviewing the diagnosis, enter R to explicitly retry Start; anything else returns") "Full startup recovery did not offer a user-selected retry."
    $retriedStartText = [string]::Join("`n", [string[]]@($retriedStart.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture (!$retriedStartText.Contains($secretMarker) -and $retriedStartText.Contains("Diagnosis collection: COMPLETE. Configuration, Status and Logs were collected; this does not guarantee deployment health.")) "Full startup retry exposed a synthetic secret or skipped safe diagnosis feedback."
    Write-Host "PASS failed startup offers opt-in read-only Diagnose, hides raw errors, and returns to the menu"

    $declinedStartDiagnosis = Invoke-ManageFixture -Responses @("3", "", "N", "0") -Action "Menu" -FailScriptName "start-self-hosted"
    Assert-ManageFixture ($null -eq $declinedStartDiagnosis.Failure) "Declining startup diagnosis did not return to the menu: $($declinedStartDiagnosis.Failure.Exception.Message)"
    Assert-ManageFixture ($declinedStartDiagnosis.Calls.Count -eq 1 -and $declinedStartDiagnosis.Calls[0].script -ceq "start-self-hosted") "Declining startup diagnosis invoked an extra command or retried Start. Calls=$($declinedStartDiagnosis.Calls.script -join ',')"
    Assert-ManageFixture ($declinedStartDiagnosis.RemainingResponses -eq 0) "Declining startup diagnosis did not return to the menu for the explicit exit selection."
    $declinedStartDiagnosisText = [string]::Join("`n", [string[]]@($declinedStartDiagnosis.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($declinedStartDiagnosisText.Contains($startupGuidance) -and $declinedStartDiagnosis.Prompts -ccontains "Enter D to run read-only Diagnose now, R to return and explicitly retry Start, or anything else to return") "Declining startup diagnosis did not retain the fixed guidance and prompt."
    Assert-ManageFixture (!$declinedStartDiagnosisText.Contains($secretMarker) -and !$declinedStartDiagnosisText.Contains("Synthetic delegated failure")) "Declining startup diagnosis exposed a raw delegated error."
    Assert-ManageFixture ([regex]::Matches($declinedStartDiagnosisText, [regex]::Escape("RemoteAssist self-hosted deployment")).Count -eq 2) "Declining startup diagnosis did not return directly to the menu."
    Write-Host "PASS declining startup diagnosis makes no further deployment call"

    $incompleteStartDiagnosis = Invoke-ManageFixture -Responses @("3", "", "D", "", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage "Synthetic transient startup failure" -FailSecondScriptName "status-self-hosted" -EmitSafeDiagnosticOutput
    Assert-ManageFixture (($incompleteStartDiagnosis.Calls.script -join ",") -ceq "start-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted") "Incomplete full-start diagnosis allowed a retry."
    $incompleteStartText = [string]::Join("`n", [string[]]@($incompleteStartDiagnosis.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($incompleteStartText.Contains("Diagnosis is incomplete; retry remains unavailable until all read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue.")) "Incomplete full-start diagnosis did not disable retry."
    Assert-ManageFixture ($incompleteStartDiagnosis.Prompts -cnotcontains "After reviewing the diagnosis, enter R to explicitly retry Start; anything else returns") "Incomplete full-start diagnosis exposed a retry prompt."

    $directStartFailure = Invoke-ManageFixture @() "Start" "" "start-self-hosted"
    Assert-ManageFixture ($null -ne $directStartFailure.Failure) "A failed direct -Action Start call did not propagate its failure."
    Assert-ManageFixture ($directStartFailure.Calls.Count -eq 1 -and $directStartFailure.Calls[0].script -ceq "start-self-hosted") "Direct -Action Start did not invoke exactly once before propagating its failure."
    Assert-ManageFixture ($directStartFailure.RemainingResponses -eq 0) "Direct -Action Start unexpectedly prompted for input."
    Write-Host "PASS direct -Action Start still propagates delegated failure without prompting"
    Write-Host "PASS startup failure recovery fixture"
    $healthFailure = Invoke-ManageFixture -Responses @("3", $healthCheckUrl, "D", $healthCheckUrl, "N", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage "External HTTPS /healthz verification failed. Check DNS, certificate trust, and service health before retrying." -EmitSafeDiagnosticOutput
    Assert-ManageFixture ($null -eq $healthFailure.Failure) "An external health-check failure did not return safely to the menu: $($healthFailure.Failure.Exception.Message)"
    Assert-ManageFixture (($healthFailure.Calls.script -join ",") -ceq "start-self-hosted,verify-deploy-config,status-self-hosted,logs-self-hosted") "An external health-check failure did not offer only the requested read-only Diagnose."
    $healthFailureText = [string]::Join([Environment]::NewLine, [string[]]@($healthFailure.Output | ForEach-Object { [string]$_ }))
    Assert-ManageFixture ($healthFailureText.Contains("external HTTPS /healthz check failed") -and $healthFailureText.Contains("No automatic restart or retry was performed") -and $healthFailureText.Contains("Diagnosis collection: COMPLETE.")) "An external health-check failure did not expose safe diagnosis and no-retry guidance."
    Assert-ManageFixture ($healthFailure.Prompts -ccontains "Enter D to run read-only Diagnose, or anything else to return") "An external health-check failure omitted the explicit Diagnose choice."
    Assert-ManageFixture ($healthFailure.Prompts -ccontains "After reviewing the diagnosis, enter R to explicitly retry Start; anything else returns") "A complete external health diagnosis did not offer a user-selected Start retry."
    Assert-ManageFixture (!$healthFailureText.Contains($secretMarker) -and !$healthFailureText.Contains("Synthetic delegated failure")) "An external health-check failure exposed raw delegated output."
    Write-Host "PASS external HTTPS health-check failure offers opt-in read-only Diagnose without restart"
    return
  }

  if ($MenuFailureOnly) {
    $failedStatus = Invoke-ManageFixture @("4", "", "5", "0") "Menu" "" "status-self-hosted"
    Assert-ManageFixture ($null -eq $failedStatus.Failure) "A failed menu status action should return to the menu: $($failedStatus.Failure.Exception.Message)"
    Assert-ManageFixture (($failedStatus.Calls.script -join ",") -ceq "verify-deploy-config,status-self-hosted,logs-self-hosted") "The menu retried a failed status action or did not allow the following Logs selection."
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
  $roleUpgradeFailureMessage = "The existing PostgreSQL volume is missing a configured migration or runtime role. This preflight made no database changes."
  $roleUpgradeArchive = "remoteassist-verified-backup.dump"
  $roleUpgradeRecovery = Invoke-ManageFixture -Responses @("3", "", "U", $roleUpgradeArchive, "ROLE-UPGRADE", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $roleUpgradeFailureMessage
  Assert-ManageFixture ($null -eq $roleUpgradeRecovery.Failure) "A missing-role startup did not return to the menu after its explicit recovery choice."
  Assert-ManageFixture (($roleUpgradeRecovery.Calls.script -join ",") -ceq "start-self-hosted,upgrade-postgres-roles") "Missing-role recovery did not delegate exactly one verified role upgrade after startup failed."
  Assert-ManageFixture ($roleUpgradeRecovery.Calls[1].arguments.BackupArchive -ceq $roleUpgradeArchive) "Missing-role recovery did not forward the operator-provided backup archive."
  Assert-ManageFixture ($roleUpgradeRecovery.RemainingResponses -eq 0) "Missing-role recovery left an unhandled prompt."
  $roleUpgradeRecoveryText = [string]::Join("`n", [string[]]@($roleUpgradeRecovery.Output | ForEach-Object { [string]$_ }))
  Assert-ManageFixture (!$roleUpgradeRecoveryText.Contains($secretMarker) -and !$roleUpgradeRecoveryText.Contains("Synthetic delegated failure")) "Missing-role recovery exposed delegated details."
  Write-Host "PASS missing-role startup offers a backup-verified role upgrade and leaves Start as a manual retry"
  $backupFirstRecovery = Invoke-ManageFixture -Responses @("3", "", "U", "B", "ROLE-UPGRADE", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $roleUpgradeFailureMessage
  Assert-ManageFixture ($null -eq $backupFirstRecovery.Failure) "The immediate backup path failed before returning to the menu."
  Assert-ManageFixture (($backupFirstRecovery.Calls.script -join ",") -ceq "start-self-hosted,backup-postgres,upgrade-postgres-roles") "The immediate backup path did not back up before role changes."
  $generatedArchive = [string]$backupFirstRecovery.Calls[1].arguments.Output
  $localBackupDirectory = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $PSScriptRoot) ".local"))
  Assert-ManageFixture ($generatedArchive.StartsWith($localBackupDirectory, [System.StringComparison]::OrdinalIgnoreCase) -and [System.IO.Path]::GetExtension($generatedArchive) -ceq ".dump") "The generated backup path was not under .local with a custom-format suffix."
  Assert-ManageFixture ($backupFirstRecovery.Calls[2].arguments.BackupArchive -ceq $generatedArchive) "Role upgrade did not consume the freshly created archive."
  Assert-ManageFixture ($backupFirstRecovery.RemainingResponses -eq 0) "The immediate backup flow left an unhandled prompt."

  $failedBackupRecovery = Invoke-ManageFixture -Responses @("3", "", "U", "B", "D", "", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $roleUpgradeFailureMessage -FailSecondScriptName "backup-postgres"
  Assert-ManageFixture ($null -eq $failedBackupRecovery.Failure) "Failed backup creation did not return to read-only diagnosis."
  Assert-ManageFixture (($failedBackupRecovery.Calls.script -join ",") -ceq "start-self-hosted,backup-postgres,verify-deploy-config,status-self-hosted,logs-self-hosted") "Failed backup creation did not stop before upgrade and run only requested diagnosis."
  Assert-ManageFixture ($failedBackupRecovery.RemainingResponses -eq 0) "Failed backup recovery left an unhandled prompt."
  $failedRoleUpgrade = Invoke-ManageFixture -Responses @("3", "", "U", $roleUpgradeArchive, "ROLE-UPGRADE", "D", "", "", "0") -Action "Menu" -FailScriptName "start-self-hosted" -FailureMessage $roleUpgradeFailureMessage -FailSecondScriptName "upgrade-postgres-roles"
  Assert-ManageFixture ($null -eq $failedRoleUpgrade.Failure) "A failed role upgrade did not allow read-only diagnosis and return to the menu. Failure=$([string]$failedRoleUpgrade.Failure); Calls=$($failedRoleUpgrade.Calls.script -join ','); Prompts=$($failedRoleUpgrade.Prompts -join ' | '); Remaining=$($failedRoleUpgrade.RemainingResponses); Output=$([string]::Join(' | ', [string[]]@($failedRoleUpgrade.Output | ForEach-Object { [string]$_ })))"
  Assert-ManageFixture (($failedRoleUpgrade.Calls.script -join ",") -ceq "start-self-hosted,upgrade-postgres-roles,verify-deploy-config,status-self-hosted,logs-self-hosted") "A failed role upgrade did not stop at the explicit read-only diagnosis path."
  $failedRoleUpgradeText = [string]::Join("`n", [string[]]@($failedRoleUpgrade.Output | ForEach-Object { [string]$_ }))
  Assert-ManageFixture ($failedRoleUpgradeText.Contains("backup/upgrade step did not report success") -and $failedRoleUpgradeText.Contains("Diagnosis collection: COMPLETE")) "A failed role upgrade did not show actionable status/log recovery feedback."
  Assert-ManageFixture (!$failedRoleUpgradeText.Contains($secretMarker) -and !$failedRoleUpgradeText.Contains("Synthetic delegated failure")) "A failed role-upgrade diagnostic exposed delegated error details."
  Assert-ManageFixture ($failedRoleUpgrade.RemainingResponses -eq 0) "A failed role-upgrade diagnosis left an unhandled prompt."
  Write-Host "PASS failed role upgrade offers read-only Diagnose, hides raw errors, and does not restart automatically"

  $menu = Invoke-ManageFixture @("2", "3", "", "4", "", "5", "0")
  Assert-ManageFixture ($null -eq $menu.Failure) "The operational menu dispatch failed unexpectedly: $($menu.Failure.Exception.Message)"
  Assert-ManageFixture (($menu.Calls.script -join ",") -ceq "verify-deploy-config,start-self-hosted,status-self-hosted,logs-self-hosted") "The menu did not dispatch Validate, Start, Status, and Logs in selection order. Actual=$($menu.Calls.script -join ","); remaining=$($menu.RemainingResponses); failure=$($menu.Failure.Exception.Message)"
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
  [Environment]::SetEnvironmentVariable("ADMIN_DATABASE_URL", $priorAdminDatabaseUrl, "Process")
  if (Test-Path -LiteralPath $fixtureRoot) { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force }
}
