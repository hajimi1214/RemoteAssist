$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$diagnosticScript = Join-Path $PSScriptRoot "check-lan-host.ps1"
if (!(Test-Path -LiteralPath $diagnosticScript -PathType Leaf)) {
  throw "LAN host diagnostic script is missing: $diagnosticScript"
}

$previousGlobalLanMock = Get-Variable -Name lanMock -Scope Global -ErrorAction SilentlyContinue
$global:lanMock = $null

function Add-LanMockCall([string]$Name) {
  [void]$global:lanMock.Calls.Add($Name)
}

function Get-NetConnectionProfile {
  [CmdletBinding()]
  param()
  Add-LanMockCall "Get-NetConnectionProfile"
  if ($global:lanMock.FailCommand -ceq "Get-NetConnectionProfile") { throw "synthetic network profile query failure" }
  $global:lanMock.NetworkProfiles
}

function Get-NetFirewallProfile {
  [CmdletBinding()]
  param([string]$PolicyStore)
  Add-LanMockCall "Get-NetFirewallProfile"
  if ($global:lanMock.FailCommand -ceq "Get-NetFirewallProfile") { throw "synthetic firewall profile query failure" }
  $global:lanMock.FirewallProfiles
}

function Get-NetTCPConnection {
  [CmdletBinding()]
  param([string]$State, [int[]]$LocalPort)
  Add-LanMockCall "Get-NetTCPConnection"
  $global:lanMock.LastRequestedPorts = @($LocalPort)
  if ($global:lanMock.ListenerFailure -ceq "NotFound") {
    $exception = [System.Management.Automation.ItemNotFoundException]::new("No MSFT_NetTCPConnection objects were found for the requested listening ports.")
    $errorRecord = [System.Management.Automation.ErrorRecord]::new(
      $exception,
      "CmdletizationQuery_NotFound,Get-NetTCPConnection",
      [System.Management.Automation.ErrorCategory]::ObjectNotFound,
      $null
    )
    $PSCmdlet.ThrowTerminatingError($errorRecord)
  }
  if ($global:lanMock.FailCommand -ceq "Get-NetTCPConnection") { throw "synthetic listener query failure" }
  $global:lanMock.Listeners
}

function Get-NetFirewallRule {
  [CmdletBinding()]
  param([string]$PolicyStore, [string]$Direction, [string]$Enabled)
  Add-LanMockCall "Get-NetFirewallRule"
  if ($global:lanMock.FailCommand -ceq "Get-NetFirewallRule") { throw "synthetic firewall rule query failure" }
  $global:lanMock.Rules
}

function Get-NetFirewallPortFilter {
  [CmdletBinding()]
  param([Parameter(ValueFromPipeline = $true)][object]$InputObject)
  process {
    Add-LanMockCall "Get-NetFirewallPortFilter"
    if ($global:lanMock.FailCommand -ceq "Get-NetFirewallPortFilter") { throw "synthetic firewall port-filter query failure" }
    $global:lanMock.PortFilters[[string]$InputObject.Id]
  }
}

function Get-NetFirewallAddressFilter {
  [CmdletBinding()]
  param([Parameter(ValueFromPipeline = $true)][object]$InputObject)
  process {
    Add-LanMockCall "Get-NetFirewallAddressFilter"
    if ($global:lanMock.FailCommand -ceq "Get-NetFirewallAddressFilter") { throw "synthetic firewall address-filter query failure" }
    $global:lanMock.AddressFilters[[string]$InputObject.Id]
  }
}

function Get-Process {
  [CmdletBinding()]
  param([int]$Id)
  Add-LanMockCall "Get-Process"
  if (!$global:lanMock.Processes.ContainsKey($Id)) { throw "synthetic process lookup failure" }
  [pscustomobject]@{ ProcessName = $global:lanMock.Processes[$Id] }
}

function Invoke-LanMutation([string]$Name) {
  Add-LanMockCall $Name
  throw "Unexpected write command '$Name' was called by the read-only diagnostic."
}
function New-NetFirewallRule { Invoke-LanMutation "New-NetFirewallRule" }
function Set-NetFirewallRule { Invoke-LanMutation "Set-NetFirewallRule" }
function Enable-NetFirewallRule { Invoke-LanMutation "Enable-NetFirewallRule" }
function Disable-NetFirewallRule { Invoke-LanMutation "Disable-NetFirewallRule" }
function Remove-NetFirewallRule { Invoke-LanMutation "Remove-NetFirewallRule" }
function Set-NetFirewallProfile { Invoke-LanMutation "Set-NetFirewallProfile" }
function Enable-NetFirewallProfile { Invoke-LanMutation "Enable-NetFirewallProfile" }
function Disable-NetFirewallProfile { Invoke-LanMutation "Disable-NetFirewallProfile" }
function Set-NetConnectionProfile { Invoke-LanMutation "Set-NetConnectionProfile" }
function New-NetIPAddress { Invoke-LanMutation "New-NetIPAddress" }
function Remove-NetIPAddress { Invoke-LanMutation "Remove-NetIPAddress" }

function New-LanMockData {
  return @{
    Calls = [System.Collections.Generic.List[string]]::new()
    NetworkProfiles = @([pscustomobject]@{ InterfaceAlias = "Wi-Fi"; NetworkCategory = "Private"; IPv4Connectivity = "Internet" })
    FirewallProfiles = @([pscustomobject]@{ Name = "Private"; Enabled = $true; DefaultInboundAction = "Block" })
    Listeners = @()
    Rules = @()
    PortFilters = @{}
    AddressFilters = @{}
    Processes = @{}
    LastRequestedPorts = @()
    ListenerFailure = ""
    FailCommand = ""
  }
}

function Add-LanRule {
  param(
    [hashtable]$Mock,
    [string]$Id,
    [string]$Action,
    [object]$LocalPort,
    [string]$Profile = "Private",
    [object]$RemoteAddress = "LocalSubnet",
    [string]$Protocol = "TCP"
  )
  $rule = [pscustomobject]@{ Id = $Id; DisplayName = $Id; Action = $Action; Profile = @($Profile) }
  $Mock.Rules = @($Mock.Rules) + @($rule)
  $Mock.PortFilters[$Id] = [pscustomobject]@{ Protocol = $Protocol; LocalPort = @($LocalPort) }
  $Mock.AddressFilters[$Id] = [pscustomobject]@{ RemoteAddress = @($RemoteAddress) }
}

function Invoke-LanDiagnostic {
  param(
    [hashtable]$Mock,
    [hashtable]$Arguments = @{}
  )
  $global:lanMock = $Mock
  $captured = [System.Collections.Generic.List[object]]::new()
  $failure = $null
  try {
    & $diagnosticScript @Arguments 2>&1 | ForEach-Object { [void]$captured.Add($_) }
  } catch {
    $failure = $_.Exception.Message
  }
  [pscustomobject]@{
    Output = (($captured | ForEach-Object { [string]$_ }) -join "`n")
    Failure = $failure
    Calls = @($Mock.Calls)
  }
}

function Assert-LanFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Convert-LanJsonResult([object]$Result, [string]$Name) {
  $lines = @($Result.Output -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  if ($lines.Count -ne 1) { throw "$Name did not emit exactly one JSON line. Output=$($Result.Output)" }
  try {
    return $lines[0] | ConvertFrom-Json -ErrorAction Stop
  } catch {
    throw "$Name did not emit parseable JSON. Output=$($Result.Output)"
  }
}

function Assert-NoLanWrites([object[]]$Calls) {
  $writes = @($Calls | Where-Object { $_ -match '^(New|Set|Enable|Disable|Remove)-' })
  if ($writes.Count) { throw "Read-only LAN diagnostic called a write command: $($writes -join ', ')." }
}

function Assert-ThrowsBeforeQueries([hashtable]$Arguments, [string]$Name) {
  $result = Invoke-LanDiagnostic (New-LanMockData) $Arguments
  Assert-LanFixture ($null -ne $result.Failure) "Invalid $Name was accepted by the LAN diagnostic."
  Assert-LanFixture ($result.Calls.Count -eq 0) "Invalid $Name reached a Windows network/firewall query."
}

try {
  $tokens = $null
  $parseErrors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($diagnosticScript, [ref]$tokens, [ref]$parseErrors)
  Assert-LanFixture ($parseErrors.Count -eq 0) "The LAN diagnostic script has PowerShell parse errors."
  $forbiddenCommandPattern = '^(New|Set|Enable|Disable|Remove)-(NetFirewallRule|NetFirewallProfile|NetConnectionProfile|NetIPAddress)$|^(Start|Stop|Restart)-Service$'
  $writeCommands = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true) |
    ForEach-Object { $_.GetCommandName() } | Where-Object { $_ -match $forbiddenCommandPattern })
  Assert-LanFixture ($writeCommands.Count -eq 0) "The LAN diagnostic script contains a network/firewall mutation command: $($writeCommands -join ', ')."
  Write-Host "PASS LAN diagnostic parses and contains no network/firewall mutation commands"

  $mock = New-LanMockData
  $mock.Listeners = @(
    [pscustomobject]@{ LocalAddress = "192.168.50.10"; LocalPort = 8443; OwningProcess = 101 },
    [pscustomobject]@{ LocalAddress = "0.0.0.0"; LocalPort = 8090; OwningProcess = 202 }
  )
  $mock.Processes[101] = "signaling"
  $mock.Processes[202] = "python"
  Add-LanRule $mock "Allow-HTTPS" "Allow" 8443
  Add-LanRule $mock "UDP-HTTPS" "Allow" 8443 -Protocol "UDP"
  Add-LanRule $mock "Block-any" "Block" "Any" -Profile "Public" -RemoteAddress "Any"
  Add-LanRule $mock "Allow-range" "Allow" "8440-8450"
  Add-LanRule $mock "Allow-download" "Allow" 8090
  Add-LanRule $mock "Irrelevant-rule" "Allow" 5353
  $result = Invoke-LanDiagnostic $mock @{ HttpsPort = 8443; DownloadPort = 8090 }
  Assert-LanFixture ($null -eq $result.Failure) "A valid LAN host fixture failed: $($result.Failure)"
  Assert-LanFixture ($result.Output -match "Wi-Fi: Private") "The active network profile was not shown."
  Assert-LanFixture ($result.Output -match "Private: Enabled=True; DefaultInboundAction=Block") "The firewall profile and enabled state were not shown."
  Assert-LanFixture ($result.Output -match "HTTPS signaling port 8443: 192\.168\.50\.10:8443; PID=101; process=signaling") "The HTTPS listener or owning process was not reported."
  Assert-LanFixture ($result.Output -match "optional download port 8090: 0\.0\.0\.0:8090; PID=202; process=python") "The optional download listener or owning process was not reported."
  Assert-LanFixture ($result.Output -match "Allow-HTTPS: Action=Allow; Profile=Private; ActiveProfileMatch=MATCH; Protocol=TCP \(TCP-compatible\); LocalPort=8443; RemoteAddress=LocalSubnet") "The exact-port allow rule was not reported with its matching profile."
  Assert-LanFixture ($result.Output -match "Block-any: Action=Block; Profile=Public; ActiveProfileMatch=NO_MATCH; Protocol=TCP \(TCP-compatible\); LocalPort=Any; RemoteAddress=Any") "The Any-port block rule was not reported with its non-matching profile."
  Assert-LanFixture ($result.Output -match "Allow-download: Action=Allow; Profile=Private; ActiveProfileMatch=MATCH; Protocol=TCP \(TCP-compatible\); LocalPort=8090; RemoteAddress=LocalSubnet") "The download-port rule was not reported with its matching profile."
  Assert-LanFixture ($result.Output -match "UDP-HTTPS:.*ActiveProfileMatch=MATCH; Protocol=UDP \(does not match TCP listener\); LocalPort=8443") "A UDP firewall rule was not distinguished from a TCP listener rule."
  Assert-LanFixture ($result.Output -match "Allow-range:.*ActiveProfileMatch=MATCH;.*8440-8450 \(range candidate; overlap not verified\)") "The port-range rule was not clearly labeled as an unverified candidate."
  Assert-LanFixture ($result.Output -notmatch "Irrelevant-rule") "An unrelated port rule was included in the diagnostic."
  Assert-LanFixture ($result.Output -match "This report reflects this computer only; verify actual LAN reachability from a second device") "The output implied local checks prove LAN reachability."
  Assert-NoLanWrites $result.Calls
  Write-Host "PASS valid LAN listener, profile and relevant allow/block rules are reported as read-only observations"

  $jsonSuccessMock = New-LanMockData
  $jsonSuccessMock.Listeners = @(
    [pscustomobject]@{ LocalAddress = "192.168.50.10"; LocalPort = 8443; OwningProcess = 101 },
    [pscustomobject]@{ LocalAddress = "0.0.0.0"; LocalPort = 8090; OwningProcess = 202 }
  )
  $jsonSuccessMock.Processes[101] = "signaling"
  $jsonSuccessMock.Processes[202] = "python"
  Add-LanRule $jsonSuccessMock "Allow-HTTPS" "Allow" 8443
  Add-LanRule $jsonSuccessMock "Allow-download" "Allow" 8090
  $jsonSuccess = Invoke-LanDiagnostic $jsonSuccessMock @{ HttpsPort = 8443; DownloadPort = 8090; Json = $true }
  $jsonSuccessDocument = Convert-LanJsonResult $jsonSuccess "Successful JSON diagnostic"
  Assert-LanFixture ($null -eq $jsonSuccess.Failure -and $jsonSuccessDocument.status -ceq "OK" -and $jsonSuccessDocument.healthy -eq $true) "A healthy local observation did not return status OK JSON. Output=$($jsonSuccess.Output); failure=$($jsonSuccess.Failure)"
  Assert-LanFixture ($jsonSuccessDocument.nextStep -ceq "Run check-lan-peer.ps1 from a second device; this local report does not prove LAN reachability.") "Healthy JSON did not direct the user to verify reachability from a second device."
  Assert-LanFixture ($jsonSuccessDocument.httpsPort -eq 8443 -and $jsonSuccessDocument.downloadPort -eq 8090 -and $jsonSuccessDocument.remoteReachabilityVerified -eq $false) "JSON omitted selected ports or implied remote reachability was verified. Output=$($jsonSuccess.Output)"
  Assert-LanFixture ($jsonSuccessDocument.networkProfiles.Count -eq 1 -and $jsonSuccessDocument.networkProfiles[0].interfaceAlias -ceq "Wi-Fi" -and $jsonSuccessDocument.firewallProfiles.Count -eq 1 -and $jsonSuccessDocument.firewallProfiles[0].defaultInboundAction -ceq "Block") "JSON omitted the active network or firewall profile observations. Output=$($jsonSuccess.Output)"
  Assert-LanFixture ($jsonSuccessDocument.listeners.Count -eq 2 -and $jsonSuccessDocument.listeners[0].endpoints[0].localAddress -ceq "192.168.50.10" -and $jsonSuccessDocument.listeners[1].endpoints[0].processName -ceq "python") "JSON omitted listener endpoints or owning processes. Output=$($jsonSuccess.Output)"
  Assert-LanFixture (@($jsonSuccessDocument.firewallRules | Where-Object { $_.name -ceq "Allow-HTTPS" }).Count -eq 1 -and @($jsonSuccessDocument.firewallRules | Where-Object { $_.name -ceq "Allow-download" }).Count -eq 1 -and $jsonSuccessDocument.warnings.Count -eq 0) "JSON omitted selected-port firewall rules or reported a warning for the valid fixture. Output=$($jsonSuccess.Output)"
  Assert-NoLanWrites $jsonSuccess.Calls
  Write-Host "PASS -Json emits one structured local success result and selected-port observations without claiming remote reachability"

  $profileMatchMock = New-LanMockData
  Add-LanRule $profileMatchMock "Private-HTTPS" "Allow" 8443 -Profile "Private"
  Add-LanRule $profileMatchMock "Public-HTTPS" "Allow" 8443 -Profile "Public"
  Add-LanRule $profileMatchMock "Any-HTTPS" "Allow" 8443 -Profile "Any"
  $profileMatchResult = Invoke-LanDiagnostic $profileMatchMock @{ HttpsPort = 8443 }
  Assert-LanFixture ($null -eq $profileMatchResult.Failure) "Text firewall profile applicability fixture failed: $($profileMatchResult.Failure)"
  Assert-LanFixture ($profileMatchResult.Output -match 'Private-HTTPS:.*ActiveProfileMatch=MATCH') "A Private rule was not matched to the active Private network profile. Output=$($profileMatchResult.Output)"
  Assert-LanFixture ($profileMatchResult.Output -match 'Public-HTTPS:.*ActiveProfileMatch=NO_MATCH') "A Public-only rule was not distinguished from the active Private network profile. Output=$($profileMatchResult.Output)"
  Assert-LanFixture ($profileMatchResult.Output -match 'Any-HTTPS:.*ActiveProfileMatch=MATCH') "An Any-profile rule was not matched to the active Private network profile. Output=$($profileMatchResult.Output)"
  Assert-LanFixture ($profileMatchResult.Output -match "This report reflects this computer only; verify actual LAN reachability from a second device") "Profile applicability text implied LAN reachability was verified."
  Assert-NoLanWrites $profileMatchResult.Calls
  Write-Host "PASS text diagnostic distinguishes matching, non-matching and Any firewall profiles without changing host state"

  $profileMatchJsonMock = New-LanMockData
  Add-LanRule $profileMatchJsonMock "Private-HTTPS" "Allow" 8443 -Profile "Private"
  Add-LanRule $profileMatchJsonMock "Public-HTTPS" "Allow" 8443 -Profile "Public"
  Add-LanRule $profileMatchJsonMock "Any-HTTPS" "Allow" 8443 -Profile "Any"
  $profileMatchJson = Invoke-LanDiagnostic $profileMatchJsonMock @{ HttpsPort = 8443; Json = $true }
  $profileMatchJsonDocument = Convert-LanJsonResult $profileMatchJson "Firewall profile applicability JSON diagnostic"
  Assert-LanFixture ($null -eq $profileMatchJson.Failure -and $profileMatchJsonDocument.remoteReachabilityVerified -eq $false) "JSON firewall profile applicability fixture failed or implied remote reachability. Output=$($profileMatchJson.Output); failure=$($profileMatchJson.Failure)"
  foreach ($expectedMatch in @(
    @{ Name = "Private-HTTPS"; Match = "match" },
    @{ Name = "Public-HTTPS"; Match = "no_match" },
    @{ Name = "Any-HTTPS"; Match = "match" }
  )) {
    $ruleRow = @($profileMatchJsonDocument.firewallRules | Where-Object { $_.name -ceq $expectedMatch.Name })
    Assert-LanFixture ($ruleRow.Count -eq 1 -and $ruleRow[0].profileMatch -ceq $expectedMatch.Match) "JSON did not report profileMatch '$($expectedMatch.Match)' for $($expectedMatch.Name). Output=$($profileMatchJson.Output)"
  }
  Assert-NoLanWrites $profileMatchJson.Calls
  Write-Host "PASS JSON reports profileMatch values for Private, Public and Any rules without asserting remote reachability"

  $loopbackMock = New-LanMockData
  $loopbackMock.Listeners = @(
    [pscustomobject]@{ LocalAddress = "127.0.0.2"; LocalPort = 8443; OwningProcess = 101 },
    [pscustomobject]@{ LocalAddress = "::1"; LocalPort = 8443; OwningProcess = 101 }
  )
  $loopbackMock.Processes[101] = "signaling"
  $loopbackResult = Invoke-LanDiagnostic $loopbackMock @{ HttpsPort = 8443 }
  Assert-LanFixture ($null -eq $loopbackResult.Failure) "Loopback-only listener fixture failed: $($loopbackResult.Failure)"
  Assert-LanFixture ($loopbackResult.Output -match "127\.0\.0\.2:8443") "IPv4 loopback listener was omitted."
  Assert-LanFixture ($loopbackResult.Output -match "::1:8443") "IPv6 loopback listener was omitted."
  Assert-LanFixture ($loopbackResult.Output -match "HTTPS signaling listens only on loopback") "Loopback-only HTTPS binding was not classified."
  Assert-LanFixture ($loopbackResult.Output -match "Optional download TCP port: not requested") "An omitted download port was not reported as omitted."
  Assert-LanFixture ($loopbackMock.LastRequestedPorts.Count -eq 1 -and $loopbackMock.LastRequestedPorts[0] -eq 8443) "The omitted download port was still queried."
  Assert-NoLanWrites $loopbackResult.Calls
  Write-Host "PASS IPv4/IPv6 loopback-only HTTPS listeners are flagged and omitted download port is skipped"

  $jsonLoopbackMock = New-LanMockData
  $jsonLoopbackMock.Listeners = @(
    [pscustomobject]@{ LocalAddress = "127.0.0.2"; LocalPort = 8443; OwningProcess = 101 },
    [pscustomobject]@{ LocalAddress = "::1"; LocalPort = 8443; OwningProcess = 101 }
  )
  $jsonLoopbackMock.Processes[101] = "signaling"
  $jsonLoopback = Invoke-LanDiagnostic $jsonLoopbackMock @{ HttpsPort = 8443; Json = $true }
  $jsonLoopbackDocument = Convert-LanJsonResult $jsonLoopback "Loopback-only JSON diagnostic"
  Assert-LanFixture ($jsonLoopbackDocument.status -ceq "WARNING" -and $jsonLoopbackDocument.listeners[0].loopbackOnly -eq $true -and @($jsonLoopbackDocument.warnings | Where-Object { $_ -match "only on loopback" }).Count -eq 1 -and $jsonLoopbackDocument.remoteReachabilityVerified -eq $false) "JSON did not report the HTTPS loopback-only warning while keeping remote reachability unverified. Output=$($jsonLoopback.Output)"
  Assert-LanFixture ($jsonLoopbackDocument.nextStep -ceq "Bind HTTPS signaling to the selected LAN interface or 0.0.0.0.") "Loopback-only JSON did not advise binding HTTPS signaling to a LAN interface."
  Assert-NoLanWrites $jsonLoopback.Calls
  Write-Host "PASS -Json warns when HTTPS signaling listens only on loopback"

  $missingMock = New-LanMockData
  $missingResult = Invoke-LanDiagnostic $missingMock @{ HttpsPort = 8443; DownloadPort = 8090 }
  Assert-LanFixture ($null -eq $missingResult.Failure) "Missing-listener fixture failed: $($missingResult.Failure)"
  Assert-LanFixture ($missingResult.Output -match "HTTPS signaling port 8443: NO LISTENER") "A missing HTTPS listener was not classified."
  Assert-LanFixture ($missingResult.Output -match "optional download port 8090: NO LISTENER") "A missing optional download listener was not classified."
  Assert-NoLanWrites $missingResult.Calls
  Write-Host "PASS missing HTTPS and download listeners are identified"

  $jsonMissingMock = New-LanMockData
  $jsonMissing = Invoke-LanDiagnostic $jsonMissingMock @{ HttpsPort = 8443; DownloadPort = 8090; Json = $true }
  $jsonMissingDocument = Convert-LanJsonResult $jsonMissing "Missing-listener JSON diagnostic"
  Assert-LanFixture ($jsonMissingDocument.status -ceq "WARNING" -and $jsonMissingDocument.listeners.Count -eq 2 -and !$jsonMissingDocument.listeners[0].listening -and !$jsonMissingDocument.listeners[1].listening -and $jsonMissingDocument.warnings.Count -ge 2) "JSON did not mark missing listeners as warnings. Output=$($jsonMissing.Output)"
  Assert-LanFixture ($jsonMissingDocument.nextStep -ceq "Start the service and confirm it listens on the selected TCP port.") "Missing-listener JSON did not advise checking the service and selected port."
  Assert-NoLanWrites $jsonMissing.Calls
  Write-Host "PASS -Json warns when selected TCP listeners are missing"

  $notFoundMock = New-LanMockData
  $notFoundMock.ListenerFailure = "NotFound"
  $notFoundResult = Invoke-LanDiagnostic $notFoundMock @{ HttpsPort = 8443; DownloadPort = 8090 }
  Assert-LanFixture ($null -eq $notFoundResult.Failure) "A native no-listener error was not classified as an empty listener result: $($notFoundResult.Failure)"
  Assert-LanFixture ($notFoundResult.Output -match "HTTPS signaling port 8443: NO LISTENER") "A native no-listener error did not report the HTTPS port as unbound."
  Assert-LanFixture ($notFoundResult.Output -match "optional download port 8090: NO LISTENER") "A native no-listener error did not report the download port as unbound."
  Assert-LanFixture ($notFoundMock.Calls -contains "Get-NetFirewallRule") "The diagnostic stopped before completing firewall observations after a native no-listener result."
  Assert-NoLanWrites $notFoundMock.Calls
  Write-Host "PASS native CmdletizationQuery_NotFound is reported as no listener while diagnostics continue"

  $listenerFailureMock = New-LanMockData
  $listenerFailureMock.FailCommand = "Get-NetTCPConnection"
  $listenerFailure = Invoke-LanDiagnostic $listenerFailureMock @{ HttpsPort = 8443 }
  Assert-LanFixture ($listenerFailure.Failure -match "Could not read TCP listeners") "A non-NotFound listener-query failure was not surfaced."
  Assert-NoLanWrites $listenerFailure.Calls
  Write-Host "PASS unexpected TCP listener-query failures still fail the diagnostic"

  $jsonFailureMock = New-LanMockData
  $jsonFailureMock.FailCommand = "Get-NetConnectionProfile"
  $jsonFailure = Invoke-LanDiagnostic $jsonFailureMock @{ HttpsPort = 8443; Json = $true }
  $jsonFailureDocument = Convert-LanJsonResult $jsonFailure "Failed JSON diagnostic"
  Assert-LanFixture ($null -ne $jsonFailure.Failure -and $jsonFailureDocument.status -ceq "ERROR" -and $jsonFailureDocument.healthy -eq $false -and $jsonFailureDocument.remoteReachabilityVerified -eq $false) "A failed query did not return an ERROR JSON result and nonzero invocation. Output=$($jsonFailure.Output); failure=$($jsonFailure.Failure)"
  Assert-LanFixture ($jsonFailureDocument.nextStep -ceq "Check that local network and firewall diagnostics are available, then retry; no system changes are made.") "JSON query failure did not return its fixed read-only hint."
  Assert-LanFixture ($jsonFailureDocument.error -match "active network profiles" -and $jsonFailure.Output -notmatch "synthetic network profile query failure" -and $jsonFailure.Failure -notmatch "synthetic network profile query failure") "JSON query failure leaked a raw exception or omitted the stable failure category. Output=$($jsonFailure.Output); failure=$($jsonFailure.Failure)"
  Assert-NoLanWrites $jsonFailure.Calls
  Write-Host "PASS -Json query failure returns ERROR/nonzero without raw exception details"

  $profileFailureMock = New-LanMockData
  $profileFailureMock.FailCommand = "Get-NetConnectionProfile"
  $profileFailure = Invoke-LanDiagnostic $profileFailureMock
  Assert-LanFixture ($profileFailure.Failure -match "Could not read active network profiles") "A network-profile query error was not classified explicitly."
  Assert-NoLanWrites $profileFailure.Calls
  Write-Host "PASS network-profile query failure is surfaced without modifying host state"

  $filterFailureMock = New-LanMockData
  Add-LanRule $filterFailureMock "Broken-filter" "Allow" 8443
  $filterFailureMock.FailCommand = "Get-NetFirewallPortFilter"
  $filterFailure = Invoke-LanDiagnostic $filterFailureMock @{ HttpsPort = 8443 }
  Assert-LanFixture ($filterFailure.Failure -match "Could not read port/address filters") "A firewall-rule filter query error was not classified explicitly."
  Assert-NoLanWrites $filterFailure.Calls
  Write-Host "PASS firewall filter query failure is surfaced without modifying host state"

  Assert-ThrowsBeforeQueries @{ HttpsPort = 0 } "HTTPS port 0"
  Assert-ThrowsBeforeQueries @{ DownloadPort = 65536 } "download port 65536"
  Write-Host "PASS out-of-range ports are rejected before Windows queries"
} finally {
  if ($null -eq $previousGlobalLanMock) {
    Remove-Variable -Name lanMock -Scope Global -ErrorAction SilentlyContinue
  } else {
    Set-Variable -Name lanMock -Scope Global -Value $previousGlobalLanMock.Value
  }
}
