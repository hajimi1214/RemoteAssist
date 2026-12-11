[CmdletBinding()]
param(
  [ValidateSet("Menu", "Configure", "Validate", "Start", "StartSelected", "Status", "Logs", "Restart", "Upgrade", "Stop")]
  [string]$Action = "Menu",
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$HealthCheckUrl = "",
  [scriptblock]$CommandInvoker,
  [scriptblock]$InputProvider
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$script:ManageMenuMode = $false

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

function Write-ManageCapturedOutput([object[]]$CapturedOutput) {
  foreach ($item in $CapturedOutput) {
    if ($item -is [System.Management.Automation.ErrorRecord]) {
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
    }
    "Validate" {
      Invoke-ManageSelfHostedScript "verify-deploy-config" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
    }
    "Start" {
      Invoke-ManageSelfHostedScript "start-self-hosted" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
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
    }
    "Status" {
      $selectedHealthCheckUrl = $HealthCheckUrl
      if ($Action -eq "Menu" -and [string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) {
        $selectedHealthCheckUrl = Read-ManageInput "Optional HTTPS /healthz URL (press Enter to skip)"
      }
      $arguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
      if (![string]::IsNullOrWhiteSpace($selectedHealthCheckUrl)) { $arguments.HealthCheckUrl = $selectedHealthCheckUrl }
      Invoke-ManageSelfHostedScript "status-self-hosted" $arguments
    }
    "Logs" {
      Invoke-ManageSelfHostedScript "logs-self-hosted" @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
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
  $script:ManageMenuMode = $true
  try {
    Invoke-ManageAction $SelectedAction
  } catch {
    Write-Host "The selected action failed. No automatic retry was performed; choose another menu action."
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
    "0" { return }
    default { Write-Host "Choose a number from 0 through 9." }
  }
}
