param(
  [ValidateRange(1, 65535)]
  [int]$HttpsPort = 8443,
  [ValidateRange(0, 65535)]
  [int]$DownloadPort = 0
)

$ErrorActionPreference = "Stop"

function Get-ReadOnlyQueryResult {
  param(
    [Parameter(Mandatory)][scriptblock]$Query,
    [Parameter(Mandatory)][string]$Description
  )
  try {
    return @(& $Query)
  } catch {
    throw "Could not read $Description. $($_.Exception.Message)"
  }
}

function Get-ListenerProcessName {
  param([int]$ProcessId)
  try {
    $process = Get-Process -Id $ProcessId -ErrorAction Stop
    return $process.ProcessName
  } catch {
    return "unavailable"
  }
}

function Test-LoopbackAddress {
  param([string]$Address)
  $parsed = $null
  if (![System.Net.IPAddress]::TryParse($Address, [ref]$parsed)) { return $false }
  return [System.Net.IPAddress]::IsLoopback($parsed)
}

function Get-TcpProtocolNote {
  param([object]$Protocol)
  $value = ([string]$Protocol).Trim()
  if ($value -in @("TCP", "6", "Any", "256")) { return "TCP-compatible" }
  if ($value -in @("UDP", "17")) { return "does not match TCP listener" }
  return "TCP applicability unconfirmed"
}

$ports = @($HttpsPort)
if ($DownloadPort -gt 0 -and $DownloadPort -ne $HttpsPort) { $ports += $DownloadPort }
$portSet = @($ports | ForEach-Object { [string]$_ })

$networkProfiles = @(Get-ReadOnlyQueryResult -Description "active network profiles" -Query {
  Get-NetConnectionProfile -ErrorAction Stop
})
$firewallProfiles = @(Get-ReadOnlyQueryResult -Description "active-store firewall profiles" -Query {
  Get-NetFirewallProfile -PolicyStore ActiveStore -ErrorAction Stop
})
$listeners = Get-ReadOnlyQueryResult -Description "TCP listeners" -Query {
  try {
    Get-NetTCPConnection -State Listen -LocalPort $ports -ErrorAction Stop
  } catch {
    $errorIdParts = @($_.FullyQualifiedErrorId -split ',')
    if ($_.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::ObjectNotFound -and
      $errorIdParts.Count -ge 2 -and
      $errorIdParts[0] -ceq "CmdletizationQuery_NotFound" -and
      $errorIdParts[1] -ceq "Get-NetTCPConnection") {
      return
    }
    throw
  }
}
$listeners = @($listeners | Where-Object { [int]$_.LocalPort -in $ports })
$rules = Get-ReadOnlyQueryResult -Description "enabled active-store inbound firewall rules" -Query {
  Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Enabled True -ErrorAction Stop
}

$ruleRows = @()
foreach ($rule in $rules) {
  try {
    $portFilter = @($rule | Get-NetFirewallPortFilter -ErrorAction Stop)[0]
    $addressFilter = @($rule | Get-NetFirewallAddressFilter -ErrorAction Stop)[0]
  } catch {
    throw "Could not read port/address filters for enabled inbound firewall rule '$($rule.DisplayName)'. $($_.Exception.Message)"
  }

  $localPorts = @($portFilter.LocalPort | ForEach-Object { [string]$_ })
  $matchedPorts = @($localPorts | Where-Object { $_ -eq "Any" -or $_ -in $portSet })
  $rangeCandidates = @()
  foreach ($localPort in $localPorts) {
    if ($localPort -match '^\s*(\d+)\s*-\s*(\d+)\s*$') {
      $rangeStart = [int]$Matches[1]
      $rangeEnd = [int]$Matches[2]
      if (@($ports | Where-Object { $_ -ge $rangeStart -and $_ -le $rangeEnd }).Count) {
        $rangeCandidates += $localPort
      }
    }
  }
  $displayPorts = @($matchedPorts + $rangeCandidates | Select-Object -Unique)
  if (!$displayPorts.Count) { continue }

  $ruleRows += [pscustomobject]@{
    Name = $rule.DisplayName
    Action = $rule.Action
    Profile = ($rule.Profile -join ',')
    Protocol = $portFilter.Protocol
    ProtocolNote = Get-TcpProtocolNote -Protocol $portFilter.Protocol
    LocalPort = ($displayPorts -join ',')
    RangeCandidate = [bool]$rangeCandidates.Count
    RemoteAddress = (@($addressFilter.RemoteAddress | ForEach-Object { [string]$_ }) -join ',')
  }
}

Write-Output "LAN host diagnostics (read-only)"
Write-Output "HTTPS signaling TCP port: $HttpsPort"
if ($DownloadPort -gt 0) {
  Write-Output "Optional download TCP port: $DownloadPort"
} else {
  Write-Output "Optional download TCP port: not requested"
}

Write-Output ""
Write-Output "Active network profiles:"
if (!$networkProfiles.Count) {
  Write-Output "  No active network profile was returned."
} else {
  foreach ($profile in $networkProfiles) {
    Write-Output ("  {0}: {1} (IPv4: {2})" -f $profile.InterfaceAlias, $profile.NetworkCategory, $profile.IPv4Connectivity)
  }
}

Write-Output ""
Write-Output "Firewall profiles (ActiveStore):"
if (!$firewallProfiles.Count) {
  Write-Output "  No firewall profile was returned."
} else {
  foreach ($profile in $firewallProfiles) {
    Write-Output ("  {0}: Enabled={1}; DefaultInboundAction={2}" -f $profile.Name, $profile.Enabled, $profile.DefaultInboundAction)
  }
}

Write-Output ""
Write-Output "TCP listeners:"
foreach ($port in $ports) {
  $portListeners = @($listeners | Where-Object { [int]$_.LocalPort -eq $port })
  $label = if ($port -eq $HttpsPort) { "HTTPS signaling" } else { "optional download" }
  if (!$portListeners.Count) {
    Write-Output ("  {0} port {1}: NO LISTENER (service may not be running or may use another port)." -f $label, $port)
    continue
  }

  $loopbackOnly = $true
  foreach ($listener in $portListeners) {
    $processName = Get-ListenerProcessName -ProcessId ([int]$listener.OwningProcess)
    Write-Output ("  {0} port {1}: {2}:{3}; PID={4}; process={5}" -f $label, $port, $listener.LocalAddress, $listener.LocalPort, $listener.OwningProcess, $processName)
    if (!(Test-LoopbackAddress -Address ([string]$listener.LocalAddress))) { $loopbackOnly = $false }
  }
  if ($port -eq $HttpsPort -and $loopbackOnly) {
    Write-Output "    WARNING: HTTPS signaling listens only on loopback; another LAN device cannot reach this listener."
  }
}

Write-Output ""
Write-Output "Enabled inbound firewall rules relevant to the selected ports:"
if (!$ruleRows.Count) {
  Write-Output "  No enabled inbound rule with Any, an exact selected port, or a port-range candidate was returned."
} else {
  foreach ($row in $ruleRows) {
    $portDescription = $row.LocalPort
    if ($row.RangeCandidate) { $portDescription += " (range candidate; overlap not verified)" }
    Write-Output ("  {0}: Action={1}; Profile={2}; Protocol={3} ({4}); LocalPort={5}; RemoteAddress={6}" -f $row.Name, $row.Action, $row.Profile, $row.Protocol, $row.ProtocolNote, $portDescription, $row.RemoteAddress)
  }
}

Write-Output ""
Write-Output "This report reflects this computer only; verify actual LAN reachability from a second device."
