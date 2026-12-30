[CmdletBinding()]
param(
  [ValidateSet("Menu", "Configure", "Validate", "Start", "StartSelected", "Status", "Resources", "Logs", "Diagnose", "Restart", "Upgrade", "UpgradeRoles", "Stop", "Backup", "Restore", "ReconcileRoles", "ProvisionAdmin", "CheckDns", "ClientAddress", "CopyClientAddress")]
  [string]$Action = "Menu",
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$HealthCheckUrl = "",
  [string]$Domain = "",
  [string[]]$ExpectedAddress = @(),
  [string]$DnsServer = "",
  [scriptblock]$CommandInvoker,
  [scriptblock]$InputProvider,
  [scriptblock]$ClipboardWriter
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$script:ManageMenuMode = $false
$script:ManageLastDiagnosisComplete = $false
$script:ManageDomainProvided = $PSBoundParameters.ContainsKey("Domain")
$script:ManageExpectedAddressProvided = $PSBoundParameters.ContainsKey("ExpectedAddress")
$script:ManageDnsServerProvided = $PSBoundParameters.ContainsKey("DnsServer")

function Resolve-ManagePath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

$EnvFile = Resolve-ManagePath $EnvFile "deploy\.env"
$ComposeFile = Resolve-ManagePath $ComposeFile "deploy\docker-compose.yml"

# Keep invocation replaceable for the packaged-bundle fixture without changing
# the scripts this entry point delegates to.
function Read-ManageInput([string]$Prompt) {
  if ($null -ne $InputProvider) { return [string](& $InputProvider $Prompt) }
  return Read-Host $Prompt
}

function Get-ManageClientAddress {
  if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    throw "The selected environment file is unavailable; client address was not displayed."
  }

  $reader = $null
  $readFailed = $false
  $addressCount = 0
  $rawAddress = $null
  try {
    $reader = [System.IO.StreamReader]::new($EnvFile, $true)
    while (($line = $reader.ReadLine()) -ne $null) {
      if ($line -match '^\s*PUBLIC_BASE_URL\s*=(.*)$') {
        $addressCount++
        if ($addressCount -eq 1) { $rawAddress = [string]$Matches[1] }
      }
    }
  } catch {
    $readFailed = $true
  } finally {
    if ($null -ne $reader) { $reader.Dispose() }
  }

  if ($readFailed) {
    throw "The selected environment file is unavailable; client address was not displayed."
  }
  if ($addressCount -eq 0) {
    throw "PUBLIC_BASE_URL is missing; client address was not displayed."
  }
  if ($addressCount -gt 1) {
    throw "PUBLIC_BASE_URL appears more than once; client address was not displayed."
  }
  if ($rawAddress -match '[\x00-\x1F\x7F]') {
    throw "PUBLIC_BASE_URL contains unsupported characters; client address was not displayed."
  }

  $clientBaseUrl = $rawAddress.Trim()
  if ($clientBaseUrl.StartsWith('"') -or $clientBaseUrl.EndsWith('"')) {
    if ($clientBaseUrl.Length -lt 2 -or !$clientBaseUrl.StartsWith('"') -or !$clientBaseUrl.EndsWith('"')) {
      throw "PUBLIC_BASE_URL is invalid; client address was not displayed."
    }
    $clientBaseUrl = $clientBaseUrl.Substring(1, $clientBaseUrl.Length - 2)
  }

  $publicUri = $null
  if (![Uri]::TryCreate($clientBaseUrl, [UriKind]::Absolute, [ref]$publicUri)) {
    throw "PUBLIC_BASE_URL is invalid; client address was not displayed."
  }
  if ($publicUri.Scheme -cne "https") {
    throw "PUBLIC_BASE_URL must use HTTPS; client address was not displayed."
  }

  $authorityStart = $clientBaseUrl.IndexOf("://", [System.StringComparison]::Ordinal) + 3
  $authorityEnd = $clientBaseUrl.IndexOfAny([char[]]@('/', '?', '#', '\'), $authorityStart)
  if ($authorityEnd -lt 0) { $authorityEnd = $clientBaseUrl.Length }
  $authority = $clientBaseUrl.Substring($authorityStart, $authorityEnd - $authorityStart)
  if ($publicUri.UserInfo -or $authority.Contains('@')) {
    throw "PUBLIC_BASE_URL must not contain credentials; client address was not displayed."
  }

  $suffix = $clientBaseUrl.Substring($authorityEnd)
  if (($suffix -cne "" -and $suffix -cne "/") -or
      $publicUri.Query -or $publicUri.Fragment -or
      ($publicUri.AbsolutePath -ne "/" -and $publicUri.AbsolutePath -ne "")) {
    throw "PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or fragment; client address was not displayed."
  }
  if ($publicUri.Port -ne 443) {
    throw "PUBLIC_BASE_URL must use the default HTTPS port 443; client address was not displayed."
  }

  return $publicUri.GetLeftPart([UriPartial]::Authority)
}

function Write-ManageCapturedOutput([object[]]$CapturedOutput) {
  foreach ($item in $CapturedOutput) {
    if ($item -is [System.Management.Automation.ErrorRecord]) {
      $errorMessage = [string]$item.Exception.Message
      if ($errorMessage -like "*existing PostgreSQL volume is missing a configured migration or runtime role*") {
        $script:ManageFailureCode = "postgres_roles_missing"
      } elseif ($errorMessage -like "*External HTTPS /healthz verification failed*") {
        $script:ManageFailureCode = "health_check_failed"
      }
      throw "Managed command reported an error."
    }
    if ($item -is [System.Management.Automation.InformationRecord]) {
      Write-Host $item.MessageData
    } elseif ($item -is [System.Management.Automation.WarningRecord]) {
      Write-Warning $item.Message
    } elseif ($item -is [System.Management.Automation.VerboseRecord]) {
      Write-Verbose $item.Message
    } elseif ($item -is [System.Management.Automation.DebugRecord]) {
      Write-Debug $item.Message
    } else {
      Write-Output $item
    }
  }
}

function Set-ManageFailureCode([System.Management.Automation.ErrorRecord]$Failure) {
  $exception = $Failure.Exception
  while ($null -ne $exception) {
    if ($exception.Message -like "*existing PostgreSQL volume is missing a configured migration or runtime role*") {
      $script:ManageFailureCode = "postgres_roles_missing"
      return
    }
    if ($exception.Message -like "*External HTTPS /healthz verification failed*") {
      $script:ManageFailureCode = "health_check_failed"
      return
    }
    $exception = $exception.InnerException
  }
}

function Invoke-ManageSelfHostedScript([string]$ScriptName, [hashtable]$Arguments) {
  if ($null -ne $CommandInvoker) {
    if ($script:ManageMenuMode) {
      $commandOutput = @(& $CommandInvoker $ScriptName $Arguments *>&1)
      Write-ManageCapturedOutput $commandOutput
    } else {
      & $CommandInvoker $ScriptName $Arguments
    }
    return
  }

  $scriptPath = Join-Path $PSScriptRoot "$ScriptName.ps1"
  if (!(Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw "Required self-hosted command was not found: $ScriptName.ps1"
  }

  $global:LASTEXITCODE = 0
  if ($script:ManageMenuMode) {
    $commandOutput = @(& $scriptPath @Arguments *>&1)
  } else {
    & $scriptPath @Arguments
  }
  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) {
    throw "$ScriptName failed (exit $LASTEXITCODE)."
  }
  if ($script:ManageMenuMode) { Write-ManageCapturedOutput $commandOutput }
}

function Invoke-ManageAction([string]$SelectedAction) {
  switch -CaseSensitive ($SelectedAction) {
    "Configure" {
      if (Test-Path -LiteralPath $EnvFile) {
        Write-Host "Environment file already exists; it was not read or changed: $EnvFile"
        return
      }

      $publicDomain = Read-ManageInput "Public DNS hostname"
      $turnExternalIp = Read-ManageInput "Public TURN IPv4 address"
      Invoke-ManageSelfHostedScript "new-self-hosted-env" @{
        OutputFile = $EnvFile
        PublicDomain = $publicDomain
        TurnExternalIp = $turnExternalIp
      }
      Write-Host "Configuration created. Next choose Validate, then Start. No services were started."
    }
    "Validate" {
      Invoke-ManageSelfHostedScript "verify-deploy-config" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      Write-Host "Validation passed. Next choose Start. No services were changed."
    }
    "Start" {
      $selectedHealthCheckUrl = $HealthCheckUrl
      if ($Action -eq "Menu" -and [string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) {
        $selectedHealthCheckUrl = Read-ManageInput "Optional HTTPS /healthz URL (press Enter to skip)"
      }
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      if (![string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) { $arguments.HealthCheckUrl = $selectedHealthCheckUrl }
      Invoke-ManageSelfHostedScript "start-self-hosted" $arguments
      Write-Host "Startup completed. Next choose Status to confirm health, or Copy client address for users."
    }
    "StartSelected" {
      $serviceInput = Read-ManageInput "Services to start (comma-separated: postgres, signaling, coturn, caddy)"
      $services = @($serviceInput -split ',' | ForEach-Object { $_.Trim().ToLowerInvariant() })
      $allowedServices = @("postgres", "signaling", "coturn", "caddy")
      $seenServices = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
      $validServiceList = $services.Count -gt 0
      foreach ($serviceName in $services) {
        if ([string]::IsNullOrWhiteSpace($serviceName) -or $serviceName -notin $allowedServices -or !$seenServices.Add($serviceName)) {
          $validServiceList = $false
          break
        }
      }
      if (!$validServiceList) {
        Write-Host "Invalid service list. Enter one or more supported service names once; no services were started."
        return
      }
      Invoke-ManageSelfHostedScript "start-selected-self-hosted" @{
        EnvFile = $EnvFile
        ComposeFile = $ComposeFile
        Service = $services
      }
      Write-Host "Selected services started. Next choose Status to confirm health; no other services were started."
    }
    "Status" {
      $selectedHealthCheckUrl = $HealthCheckUrl
      if ($Action -eq "Menu" -and [string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) {
        $selectedHealthCheckUrl = Read-ManageInput "Optional HTTPS /healthz URL (press Enter to skip)"
      }
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      if ($Action -eq "Menu") { $arguments.IncludeBackupFreshness = $true }
      if (![string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) { $arguments.HealthCheckUrl = $selectedHealthCheckUrl }
      Invoke-ManageSelfHostedScript "status-self-hosted" $arguments
    }
    "Resources" {
      Invoke-ManageSelfHostedScript "report-self-hosted-resources" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
    }
    "Logs" {
      Invoke-ManageSelfHostedScript "logs-self-hosted" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
    }
    "Diagnose" {
      $script:ManageLastDiagnosisComplete = $false
      $selectedHealthCheckUrl = $HealthCheckUrl
      if ($Action -eq "Menu" -and [string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) {
        $selectedHealthCheckUrl = Read-ManageInput "Optional HTTPS /healthz URL (press Enter to skip)"
      }

      $statusArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      if ($Action -eq "Menu") { $statusArguments.IncludeBackupFreshness = $true }
      if (![string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) { $statusArguments.HealthCheckUrl = $selectedHealthCheckUrl }

      $configCollected = $false
      $statusCollected = $false
      $logsCollected = $false
      $dnsCollected = $true
      try {
        Invoke-ManageSelfHostedScript "verify-deploy-config" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
        $configCollected = $true
      } catch {
        Write-Host "Deployment configuration preflight could not be completed. Continuing with read-only Status and Logs checks."
      }
      try {
        Invoke-ManageSelfHostedScript "status-self-hosted" $statusArguments
        $statusCollected = $true
      } catch {
        Write-Host "Status could not be completed. Continuing with the read-only Logs check."
      }

      try {
        Invoke-ManageSelfHostedScript "logs-self-hosted" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
        $logsCollected = $true
      } catch {
        Write-Host "Logs could not be collected. No deployment changes were made."
      }

      if ($script:ManageDomainProvided) {
        $dnsCollected = $false
        try {
          $dnsArguments = @{ Domain = $Domain }
          if ($script:ManageExpectedAddressProvided -and @($ExpectedAddress).Count -gt 0) { $dnsArguments.ExpectedAddress = [string[]]$ExpectedAddress }
          if ($script:ManageDnsServerProvided -and ![string]::IsNullOrWhiteSpace($DnsServer)) { $dnsArguments.DnsServer = $DnsServer }
          Invoke-ManageSelfHostedScript "check-public-server-dns" $dnsArguments
          $dnsCollected = $true
        } catch {
          Write-Host "Public DNS could not be checked. No deployment changes were made."
        }
      }

      $diagnosisFailed = !$configCollected -or !$statusCollected -or !$logsCollected -or !$dnsCollected
      $script:ManageLastDiagnosisComplete = !$diagnosisFailed
      if ($diagnosisFailed) {
        Write-Host "Diagnosis collection: INCOMPLETE. One or more read-only checks did not complete."
        Write-Host "Next: check Docker Engine and the selected environment/Compose files, then run Diagnose again. No services were changed."
      } else {
        if ($script:ManageDomainProvided) {
          Write-Host "Diagnosis collection: COMPLETE. Configuration, Status and Logs were collected; public DNS was also checked; this does not guarantee deployment health."
        } else {
          Write-Host "Diagnosis collection: COMPLETE. Configuration, Status and Logs were collected; this does not guarantee deployment health."
        }
        Write-Host "Next: review the output, fix the reported cause, then explicitly choose Start or Start selected services to retry. Diagnose made no service changes."
      }

      if ($diagnosisFailed -and !$script:ManageMenuMode) {
        throw "The read-only deployment diagnosis did not complete."
      }
    }
    "Backup" {
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      if ($Action -eq "Menu") {
        Write-Host "Backups may contain account/device records, token hashes, audit records, and stored one-time connection-code/session data. Treat them as sensitive; restrict access and store them encrypted."
        $output = Read-ManageInput "Optional backup output path (press Enter for a unique file under .local)"
        if (![string]::IsNullOrWhiteSpace($output)) {
          # Match backup-postgres.ps1: relative output paths resolve from the caller's current directory.
          if ((Test-Path -LiteralPath $output) -or (Test-Path -LiteralPath "$output.sha256")) {
            Write-Host "An archive or SHA-256 sidecar already exists at the selected output path."
            $confirmation = Read-ManageInput "Type OVERWRITE to replace the existing backup"
            if (![string]::Equals($confirmation, "OVERWRITE", [System.StringComparison]::Ordinal)) {
              Write-Host "Backup cancelled; existing files were not changed."
              return
            }
          }
          $arguments.Output = $output
        }
      }
      Invoke-ManageSelfHostedScript "backup-postgres" $arguments
    }
    "ClientAddress" {
      $clientOrigin = Get-ManageClientAddress
      Write-Host "Client HTTPS address: $clientOrigin"
      Write-Host "Health check: $clientOrigin/healthz"
      Write-Host "Enter the same address on both clients. Reachability and certificate trust have not been verified."
    }
    "CopyClientAddress" {
      $clientOrigin = Get-ManageClientAddress
      try {
        if ($null -ne $ClipboardWriter) { & $ClipboardWriter $clientOrigin }
        else { Set-Clipboard -Value $clientOrigin -ErrorAction Stop }
        Write-Host "Client HTTPS address copied to clipboard. Paste this address into RemoteAssist."
      } catch {
        Write-Host "Clipboard is unavailable. Copy this validated client HTTPS address manually:"
        Write-Host $clientOrigin
        Write-Host "Health check: $clientOrigin/healthz"
        Write-Host "No deployment or service state was changed."
      }
    }
    "Restore" {
      $inputFile = Read-ManageInput "Backup archive path (press Enter to use the latest archive under .local)"
      Write-Host "Restore writes into an empty, dedicated RemoteAssist database. Review the selected environment and Compose target; stop signaling before restoring into the active DATABASE_URL database. Existing data is not dropped, but the target must be empty. A matching SHA-256 sidecar is required. Restore only archives from a trusted source; the sidecar detects changes but does not prove who created the archive."
      $confirmation = Read-ManageInput 'Type RESTORE to continue'
      if (![string]::Equals($confirmation, "RESTORE", [System.StringComparison]::Ordinal)) {
        Write-Host "Restore cancelled; no database command was run."
        return
      }
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile; RequireChecksum = $true }
      if ([string]::IsNullOrWhiteSpace($inputFile)) { $arguments.Latest = $true }
      else { $arguments.InputFile = $inputFile }
      Invoke-ManageSelfHostedScript "restore-postgres" $arguments
    }
    "ReconcileRoles" {
      Write-Host "Use only after restore confirms its data transaction committed but role ownership/grant synchronization failed. This changes PostgreSQL roles, passwords, ownership, and grants from the selected environment; it does not read an archive, replay data, run migrations, or start/stop services. Stop both signaling and signaling-migrate yourself first."
      $stoppedConfirmation = Read-ManageInput 'Type STOPPED to confirm signaling and signaling-migrate are stopped'
      if (![string]::Equals($stoppedConfirmation, "STOPPED", [System.StringComparison]::Ordinal)) {
        Write-Host "Roles-only recovery cancelled; no command was run."
        return
      }
      $databaseName = Read-ManageInput "Dedicated RemoteAssist recovery database name"
      if ([string]::IsNullOrWhiteSpace($databaseName)) {
        Write-Host "Database name is required; no command was run."
        return
      }
      $databaseConfirmation = Read-ManageInput "Type the exact database name again to confirm"
      if (![string]::Equals($databaseName, $databaseConfirmation, [System.StringComparison]::Ordinal)) {
        Write-Host "Database-name confirmation did not match; no command was run."
        return
      }
      $finalConfirmation = Read-ManageInput 'Type RECONCILE to apply the existing role/grant provisioner'
      if (![string]::Equals($finalConfirmation, "RECONCILE", [System.StringComparison]::Ordinal)) {
        Write-Host "Roles-only recovery cancelled; no command was run."
        return
      }
      Invoke-ManageSelfHostedScript "reconcile-postgres-roles" @{
        DatabaseName = $databaseName
        ConfirmDatabaseName = $databaseConfirmation
        EnvFile = $EnvFile
        ComposeFile = $ComposeFile
      }
      Write-Host "Role recovery result: PASS. The existing provisioner completed its transactional role/ownership/grant checks for the confirmed target. This does not verify migrations or signaling health. Follow docs/database.md before explicitly starting services; this menu did not start or stop any service."
    }
    "ProvisionAdmin" {
      $username = Read-ManageInput "Existing account username to promote"
      if ([string]::IsNullOrWhiteSpace($username)) {
        Write-Host "Username is required; no administrator change was run."
        return
      }
      $confirmation = Read-ManageInput "Type PROMOTE_ADMIN to promote this existing account"
      if (![string]::Equals($confirmation, "PROMOTE_ADMIN", [System.StringComparison]::Ordinal)) {
        Write-Host "Administrator provisioning cancelled; no account was changed."
        return
      }
      if ([string]::IsNullOrWhiteSpace($env:ADMIN_DATABASE_URL)) {
        Write-Host "ADMIN_DATABASE_URL is not set in this process; no account was changed. Set it to a private bootstrap PostgreSQL URL and choose this option again."
        return
      }
      Invoke-ManageSelfHostedScript "provision-admin" @{ Username = $username; Confirm = $confirmation; EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      Write-Host "Administrator provisioning completed. No password, device, session, service, or client-address setting was changed."
    }
    "CheckDns" {
      $domain = if ($Action -eq "Menu" -or !$script:ManageDomainProvided) { Read-ManageInput "Public DNS hostname" } else { $Domain }
      $expectedAddresses = @($ExpectedAddress)
      if ($Action -eq "Menu" -or !$script:ManageExpectedAddressProvided) {
        $expectedAddressInput = Read-ManageInput "Optional expected A/AAAA addresses (comma-separated; press Enter to skip)"
        $expectedAddresses = if ([string]::IsNullOrWhiteSpace($expectedAddressInput)) { @() } else { @($expectedAddressInput -split ',' | ForEach-Object { $_.Trim() }) }
      }
      Write-Host "This read-only check shows a snapshot from the system DNS resolver. It does not verify public reachability, TCP, TLS, or certificate readiness."
      $arguments = @{ Domain = $domain }
      if ($expectedAddresses.Count -gt 0) { $arguments.ExpectedAddress = [string[]]$expectedAddresses }
      if ($script:ManageDnsServerProvided -and ![string]::IsNullOrWhiteSpace($DnsServer)) { $arguments.DnsServer = $DnsServer }
      Invoke-ManageSelfHostedScript "check-public-server-dns" $arguments
    }
    "Restart" {
      Write-Host "Restarting signaling interrupts active RemoteAssist sessions. No image rebuild or database migration will run."
      $confirmation = Read-ManageInput 'Type RESTART to confirm'
      if (![string]::Equals($confirmation, "RESTART", [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "Restart cancelled; no services were changed."
        return
      }
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile; Service = @("signaling") }
      if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) { $arguments.HealthCheckUrl = $HealthCheckUrl }
      Invoke-ManageSelfHostedScript "restart-self-hosted" $arguments
    }
    "Upgrade" {
      Write-Host "Upgrading signaling interrupts active RemoteAssist sessions. The existing upgrade command verifies a backup before migration."
      $confirmation = Read-ManageInput 'Type UPGRADE to confirm'
      if (![string]::Equals($confirmation, "UPGRADE", [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "Upgrade cancelled; no services were changed."
        return
      }
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) { $arguments.HealthCheckUrl = $HealthCheckUrl }
      Invoke-ManageSelfHostedScript "upgrade-self-hosted" $arguments
    }
    "UpgradeRoles" {
      Write-Host "This existing-volume role upgrade changes PostgreSQL roles/grants and applies migrations; it may stop signaling and interrupt active sessions."
      Write-Host "A fresh verified backup is required. You can supply one or choose B to create it now under .local; backups may contain sensitive account/device/session data."
      Write-Host "After confirmation it reconciles roles/grants, runs the database migrator, and leaves signaling stopped until a separate Start."
      $backupChoice = Read-ManageInput "Verified backup archive path, B to create a fresh backup now, or blank to cancel"
      if ([string]::Equals($backupChoice.Trim(), "B", [System.StringComparison]::OrdinalIgnoreCase)) {
        $backupCreated = $false
        while (!$backupCreated) {
          $backupDirectory = Join-Path (Split-Path -Parent $PSScriptRoot) ".local"
          $backupName = "remoteassist-role-upgrade-{0}-{1}.dump" -f ([DateTime]::UtcNow.ToString("yyyyMMddTHHmmssfffZ")), ([Guid]::NewGuid().ToString("N"))
          $backupArchive = Join-Path $backupDirectory $backupName
          Write-Host "Creating and validating backup at $backupArchive before any role changes."
          try {
            Invoke-ManageSelfHostedScript "backup-postgres" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile; Output = $backupArchive }
            $backupCreated = $true
          } catch {
            Write-Host "Backup did not complete. No role changes were attempted."
            $backupRetryChoice = Read-ManageInput "Enter B to retry backup with a new archive, D for read-only Diagnose, or anything else to return"
            if ([string]::Equals($backupRetryChoice.Trim(), "B", [System.StringComparison]::OrdinalIgnoreCase)) { continue }
            if ([string]::Equals($backupRetryChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) { Invoke-ManageAction "Diagnose" }
            return
          }
        }
      } elseif ([string]::IsNullOrWhiteSpace($backupChoice)) {
        Write-Host "PostgreSQL role upgrade cancelled; no backup or upgrade command was run."
        return
      } else {
        $backupArchive = $backupChoice
      }
      $confirmation = Read-ManageInput 'Type ROLE-UPGRADE to continue'
      if (![string]::Equals($confirmation, "ROLE-UPGRADE", [System.StringComparison]::Ordinal)) {
        Write-Host "PostgreSQL role upgrade cancelled; no command was run."
        return
      }
      Invoke-ManageSelfHostedScript "upgrade-postgres-roles" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile; BackupArchive = $backupArchive }
      Write-Host "Role upgrade completed. Signaling was not automatically started; choose Start explicitly to retry."
    }
    "Stop" {
      Write-Host "Stopping signaling interrupts active RemoteAssist sessions. PostgreSQL data volumes are preserved."
      $confirmation = Read-ManageInput 'Type STOP to confirm'
      if (![string]::Equals($confirmation, "STOP", [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "Stop cancelled; no services were changed."
        return
      }
      Invoke-ManageSelfHostedScript "stop-self-hosted" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
    }
    default { throw "Unsupported self-hosted action." }
  }
}

function Invoke-ManageMenuAction([string]$SelectedAction) {
  $script:ManageFailureCode = $null
  $script:ManageMenuMode = $true
  try {
    Invoke-ManageAction $SelectedAction
  } catch {
    Set-ManageFailureCode $_
    if ($SelectedAction -ceq "Restore") {
      Write-Host "Restore did not finish cleanly. Database data may already be restored if role synchronization failed. Do not retry until you inspect the target database and follow docs/database.md Restore recovery instructions."
    } elseif ($SelectedAction -ceq "ReconcileRoles") {
      Write-Host "Role recovery result: NOT VERIFIED. No archive was replayed and no service lifecycle action was run. Inspect Docker, the selected target, and docs/database.md; after correcting the cause, explicitly choose option 17 to retry if appropriate. No automatic retry was performed."
    } elseif ($SelectedAction -ceq "CheckDns") {
      Write-Host "DNS preflight did not pass. Check the fully qualified domain, expected A/AAAA addresses, and system DNS resolver. This check made no deployment or system changes."
    } elseif ($SelectedAction -ceq "Start") {
      if ($script:ManageFailureCode -ceq "postgres_roles_missing") {
        Write-Host "Startup found the configured migration/runtime roles missing. Its read-only preflight made no database changes."
        $recoveryChoice = Read-ManageInput "Enter U to begin backup-verified role upgrade, D for read-only Diagnose, or anything else to return"
        if ([string]::Equals($recoveryChoice.Trim(), "U", [System.StringComparison]::OrdinalIgnoreCase)) {
          try { Invoke-ManageAction "UpgradeRoles" } catch {
            Write-Host "The backup/upgrade step did not report success. Review read-only diagnostics before any retry. Signaling was not started."
            $upgradeRecoveryChoice = Read-ManageInput "Enter D to run read-only Diagnose before deciding whether to retry; anything else returns"
            if ([string]::Equals($upgradeRecoveryChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) {
              Invoke-ManageAction "Diagnose"
              if ($script:ManageLastDiagnosisComplete) {
                $retryUpgradeChoice = Read-ManageInput "After reviewing the diagnosis, enter U to retry with a fresh verified backup; anything else returns"
                if ([string]::Equals($retryUpgradeChoice.Trim(), "U", [System.StringComparison]::OrdinalIgnoreCase)) {
                  try { Invoke-ManageAction "UpgradeRoles" } catch {
                    Write-Host "The explicit upgrade retry did not report success. No automatic retry or signaling restart was attempted."
                    $retryDiagnosisChoice = Read-ManageInput "Enter D to collect updated read-only diagnostics; after correcting the cause, return and explicitly choose Start to retry"
                    if ([string]::Equals($retryDiagnosisChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) {
                      Invoke-ManageAction "Diagnose"
                    }
                  }
                }
              } else {
                Write-Host "Diagnosis is incomplete; retry remains unavailable until both read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue."
              }
            }
          }
        } elseif ([string]::Equals($recoveryChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) {
          Invoke-ManageAction "Diagnose"
        }
      } elseif ($script:ManageFailureCode -ceq "health_check_failed") {
        Write-Host "Startup completed some service operations, but the external HTTPS /healthz check failed. No automatic restart or retry was performed."
        $diagnoseChoice = Read-ManageInput "Enter D to run read-only Diagnose, or anything else to return"
        if ([string]::Equals($diagnoseChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) {
          Invoke-ManageAction "Diagnose"
          if ($script:ManageLastDiagnosisComplete) {
            $retryChoice = Read-ManageInput "After reviewing the diagnosis, enter R to explicitly retry Start; anything else returns"
            if ([string]::Equals($retryChoice.Trim(), "R", [System.StringComparison]::OrdinalIgnoreCase)) {
              Invoke-ManageAction "Start"
            }
          } else {
            Write-Host "Diagnosis is incomplete; retry remains unavailable until both read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue."
          }
        }
      } else {
        Write-Host "Startup failed. Some services may already be running after a partial startup. Use read-only Status and Logs to inspect and troubleshoot before you explicitly retry. No automatic retry, stop, or rollback was performed."
        $recoveryChoice = Read-ManageInput "Enter D to run read-only Diagnose now, R to return and explicitly retry Start, or anything else to return"
        if ([string]::Equals($recoveryChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) {
          Invoke-ManageAction "Diagnose"
          if ($script:ManageLastDiagnosisComplete) {
            $retryChoice = Read-ManageInput "After reviewing the diagnosis, enter R to explicitly retry Start; anything else returns"
            if ([string]::Equals($retryChoice.Trim(), "R", [System.StringComparison]::OrdinalIgnoreCase)) {
              Invoke-ManageAction "Start"
            }
          } else {
            Write-Host "Diagnosis is incomplete; retry remains unavailable until both read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue."
          }
        }
      }
    } elseif ($SelectedAction -ceq "StartSelected") {
      Write-Host "Selected-service startup failed. Some requested services may already be running after a partial start. Use read-only Status and Logs to inspect and troubleshoot before you explicitly retry. No automatic retry, stop, or rollback was performed."
      $recoveryChoice = Read-ManageInput "Enter D to run read-only Diagnose now, R to return and explicitly select services again, or anything else to return"
      if ([string]::Equals($recoveryChoice.Trim(), "D", [System.StringComparison]::OrdinalIgnoreCase)) {
        Invoke-ManageAction "Diagnose"
        if ($script:ManageLastDiagnosisComplete) {
          $retryChoice = Read-ManageInput "After reviewing the diagnosis, enter R to explicitly select services and retry; anything else returns"
          if ([string]::Equals($retryChoice.Trim(), "R", [System.StringComparison]::OrdinalIgnoreCase)) {
            Invoke-ManageAction "StartSelected"
          }
        } else {
          Write-Host "Diagnosis is incomplete; retry remains unavailable until both read-only checks complete. Return to the menu and run Diagnose again after fixing the collection issue."
        }
      }
    } elseif ($SelectedAction -ceq "ClientAddress") {
      Write-Host "Client address is unavailable. Check the selected environment file and PUBLIC_BASE_URL; the configured value was not displayed."
    } elseif ($SelectedAction -ceq "CopyClientAddress") {
      Write-Host "Client address could not be copied. Check the selected environment file, PUBLIC_BASE_URL, and clipboard availability."
    } elseif ($SelectedAction -ceq "ProvisionAdmin") {
      Write-Host "Administrator provisioning did not complete. Review the command result and choose option 18 again only after correcting the cause; no automatic retry was performed."
    } else {
      Write-Host "The selected action failed. No automatic retry was performed; choose another menu action."
    }
  } finally {
    $script:ManageMenuMode = $false
  }
}

if ($Action -ne "Menu") {
  Invoke-ManageAction $Action
  return
}

while ($true) {
  Write-Host ""
  Write-Host "RemoteAssist self-hosted deployment"
  Write-Host "Environment: $EnvFile"
  Write-Host "Compose:     $ComposeFile"
  Write-Host "1. Configure"
  Write-Host "2. Validate"
  Write-Host "3. Start"
  Write-Host "4. Status"
  Write-Host "5. Logs"
  Write-Host "6. Stop"
  Write-Host "7. Restart signaling"
  Write-Host "8. Upgrade signaling"
  Write-Host "9. Start selected services"
  Write-Host "10. Back up the database"
  Write-Host "11. Restore a database backup"
  Write-Host "12. Check public DNS (read-only)"
  Write-Host "13. Show container resource snapshot (read-only)"
  Write-Host "14. Diagnose deployment (read-only status + logs)"
  Write-Host "15. Show the client HTTPS address (read-only)"
  Write-Host "16. Copy the client HTTPS address"
  Write-Host "17. Reconcile PostgreSQL roles only (restore recovery)"
  Write-Host "18. Promote an existing account to administrator (explicit confirmation)"
  Write-Host "0. Exit"

  switch ((Read-ManageInput "Select an action").Trim()) {
    "1" { Invoke-ManageMenuAction "Configure" }
    "2" { Invoke-ManageMenuAction "Validate" }
    "3" { Invoke-ManageMenuAction "Start" }
    "4" { Invoke-ManageMenuAction "Status" }
    "5" { Invoke-ManageMenuAction "Logs" }
    "6" { Invoke-ManageMenuAction "Stop" }
    "7" { Invoke-ManageMenuAction "Restart" }
    "8" { Invoke-ManageMenuAction "Upgrade" }
    "9" { Invoke-ManageMenuAction "StartSelected" }
    "10" { Invoke-ManageMenuAction "Backup" }
    "11" { Invoke-ManageMenuAction "Restore" }
    "12" { Invoke-ManageMenuAction "CheckDns" }
    "13" { Invoke-ManageMenuAction "Resources" }
    "14" { Invoke-ManageMenuAction "Diagnose" }
    "15" { Invoke-ManageMenuAction "ClientAddress" }
    "16" { Invoke-ManageMenuAction "CopyClientAddress" }
    "17" { Invoke-ManageMenuAction "ReconcileRoles" }
    "18" { Invoke-ManageMenuAction "ProvisionAdmin" }
    "0" { return }
    default { Write-Host "Choose a number from 0 through 18." }
  }
}
