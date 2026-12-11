param(
  [ValidateRange(1, 65535)]
  [int]$HttpsPort = 8443,
  [ValidateRange(0, 65535)]
  [int]$DownloadPort = 0,
  [switch]$Json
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
    if ($Json) { throw "Could not read $Description." }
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

function Get-LanHostNextStep([string[]]$Warnings) {
  if (@($Warnings | Where-Object { $_ -like "No TCP listener was found for *" }).Count) {
    return "Start the service and confirm it listens on the selected TCP port."
  }
  if ($Warnings -contains "HTTPS signaling listens only on loopback; another LAN device cannot reach this listener.") {
    return "Bind HTTPS signaling to the selected LAN interface or 0.0.0.0."
  }
  if (!$Warnings.Count) {
    return "Run check-lan-peer.ps1 from a second device; this local report does not prove LAN reachability."
  }
  return "Review the local network and firewall findings, then verify reachability from a second device; this report makes no changes."
}

function Get-FirewallRuleProfileMatch {
  param(
    [object]$RuleProfile,
    [object[]]$ActiveNetworkProfiles
  )

  $activeCategories = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $hasUnknownActiveCategory = $false
  foreach ($networkProfile in $ActiveNetworkProfiles) {
    $category = [string]$networkProfile.NetworkCategory
    if ([string]::IsNullOrWhiteSpace($category)) {
      $hasUnknownActiveCategory = $true
      continue
    }
    if ($category -eq "DomainAuthenticated") { $category = "Domain" }
    if ($category -in @("Domain", "Private", "Public")) {
      $null = $activeCategories.Add($category)
    } else {
      $hasUnknownActiveCategory = $true
    }
  }
  if (!$activeCategories.Count) { return "unknown" }

  $ruleProfiles = @($RuleProfile | ForEach-Object {
    ([string]$_ -split ',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }
  })
  if (!$ruleProfiles.Count) { return "unknown" }
  if ($ruleProfiles -contains "Any") { return "match" }
  foreach ($ruleProfile in $ruleProfiles) {
    if ($activeCategories.Contains($ruleProfile)) { return "match" }
  }
  if ($hasUnknownActiveCategory) { return "unknown" }
  if (@($ruleProfiles | Where-Object { $_ -notin @("Domain", "Private", "Public") }).Count) { return "unknown" }
  return "no_match"
}

try {
$diagnosticStage = "active network profiles"
$ports = @($HttpsPort)
if ($DownloadPort -gt 0 -and $DownloadPort -ne $HttpsPort) { $ports += $DownloadPort }
$portSet = @($ports | ForEach-Object { [string]$_ })

$networkProfiles = @(Get-ReadOnlyQueryResult -Description "active network profiles" -Query {
  Get-NetConnectionProfile -ErrorAction Stop
})
$diagnosticStage = "active-store firewall profiles"
$firewallProfiles = @(Get-ReadOnlyQueryResult -Description "active-store firewall profiles" -Query {
  Get-NetFirewallProfile -PolicyStore ActiveStore -ErrorAction Stop
})
$diagnosticStage = "TCP listeners"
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
$diagnosticStage = "enabled active-store inbound firewall rules"
$rules = Get-ReadOnlyQueryResult -Description "enabled active-store inbound firewall rules" -Query {
  Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Enabled True -ErrorAction Stop
}

$ruleRows = @()
$diagnosticStage = "port/address filters for enabled inbound firewall rules"
foreach ($rule in $rules) {
  try {
    $portFilter = @($rule | Get-NetFirewallPortFilter -ErrorAction Stop)[0]
    $addressFilter = @($rule | Get-NetFirewallAddressFilter -ErrorAction Stop)[0]
  } catch {
    if ($Json) { throw "Could not read firewall rule filters." }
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

  $profileMatch = Get-FirewallRuleProfileMatch -RuleProfile $rule.Profile -ActiveNetworkProfiles $networkProfiles
  $ruleRows += [pscustomobject]@{
    Name = $rule.DisplayName
    Action = $rule.Action
    Profile = ($rule.Profile -join ',')
    profileMatch = $profileMatch
    Protocol = $portFilter.Protocol
    ProtocolNote = Get-TcpProtocolNote -Protocol $portFilter.Protocol
    LocalPort = ($displayPorts -join ',')
    RangeCandidate = [bool]$rangeCandidates.Count
    RemoteAddress = (@($addressFilter.RemoteAddress | ForEach-Object { [string]$_ }) -join ',')
  }
}

if ($Json) {
  $warnings = @()
  $listenerRows = @()
  foreach ($port in $ports) {
    $portListeners = @($listeners | Where-Object { [int]$_.LocalPort -eq $port })
    $label = if ($port -eq $HttpsPort) { "https-signaling" } else { "optional-download" }
    $loopbackOnly = $portListeners.Count -gt 0
    $entries = @()
    foreach ($listener in $portListeners) {
      $address = [string]$listener.LocalAddress
      if (!(Test-LoopbackAddress -Address $address)) { $loopbackOnly = $false }
      $entries += [pscustomobject]@{
        localAddress = $address
        localPort = [int]$listener.LocalPort
        processId = [int]$listener.OwningProcess
        processName = Get-ListenerProcessName -ProcessId ([int]$listener.OwningProcess)
      }
    }
    if (!$portListeners.Count) {
      $warnings += "No TCP listener was found for $label port $port."
    } elseif ($port -eq $HttpsPort -and $loopbackOnly) {
      $warnings += "HTTPS signaling listens only on loopback; another LAN device cannot reach this listener."
    }
    $listenerRows += [pscustomobject]@{
      purpose = $label
      port = [int]$port
      listening = [bool]$portListeners.Count
      loopbackOnly = [bool]$loopbackOnly
      endpoints = @($entries)
    }
  }
  if (!$networkProfiles.Count) { $warnings += "No active network profile was returned." }
  if (!$firewallProfiles.Count) { $warnings += "No active firewall profile was returned." }

  $networkRows = @($networkProfiles | ForEach-Object {
    [pscustomobject]@{
      interfaceAlias = [string]$_.InterfaceAlias
      networkCategory = [string]$_.NetworkCategory
      ipv4Connectivity = [string]$_.IPv4Connectivity
    }
  })
  $firewallProfileRows = @($firewallProfiles | ForEach-Object {
    [pscustomobject]@{
      name = [string]$_.Name
      enabled = [bool]$_.Enabled
      defaultInboundAction = [string]$_.DefaultInboundAction
    }
  })
  $status = if ($warnings.Count) { "WARNING" } else { "OK" }
  $downloadPortValue = $null
  if ($DownloadPort -gt 0) { $downloadPortValue = [int]$DownloadPort }
  $result = [pscustomobject]@{
    status = $status
    healthy = ($status -eq "OK")
    httpsPort = [int]$HttpsPort
    downloadPort = $downloadPortValue
    networkProfiles = @($networkRows)
    firewallProfiles = @($firewallProfileRows)
    listeners = @($listenerRows)
    firewallRules = @($ruleRows)
    warnings = @($warnings)
    nextStep = Get-LanHostNextStep -Warnings $warnings
    remoteReachabilityVerified = $false
  }
  $diagnosticStage = "result serialization"
  Write-Output (ConvertTo-Json -InputObject $result -Depth 8 -Compress)
  return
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
    $profileMatch = switch ($row.profileMatch) {
      "match" { "MATCH" }
      "no_match" { "NO_MATCH" }
      default { "UNKNOWN" }
    }
    Write-Output ("  {0}: Action={1}; Profile={2}; ActiveProfileMatch={3}; Protocol={4} ({5}); LocalPort={6}; RemoteAddress={7}" -f $row.Name, $row.Action, $row.Profile, $profileMatch, $row.Protocol, $row.ProtocolNote, $portDescription, $row.RemoteAddress)
  }
}

Write-Output ""
Write-Output "This report reflects this computer only; verify actual LAN reachability from a second device."
} catch {
  if (!$Json) { throw }
  $downloadPortValue = $null
  if ($DownloadPort -gt 0) { $downloadPortValue = [int]$DownloadPort }
  $errorResult = [pscustomobject]@{
    status = "ERROR"
    healthy = $false
    httpsPort = [int]$HttpsPort
    downloadPort = $downloadPortValue
    remoteReachabilityVerified = $false
    warnings = @()
    error = "Could not read $diagnosticStage."
    nextStep = "Check that local network and firewall diagnostics are available, then retry; no system changes are made."
  }
  Write-Output (ConvertTo-Json -InputObject $errorResult -Depth 4 -Compress)
  throw "LAN host JSON diagnostics failed during $diagnosticStage."
}
