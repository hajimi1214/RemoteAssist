param([switch]$NetworkProfileOnly, [switch]$ExistingInstallerOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$repoRoot = Split-Path -Parent $PSScriptRoot
$sourceScript = Join-Path $PSScriptRoot "start-lan-host.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The LAN host entry point is missing." }

if ($NetworkProfileOnly) {
  $profileSource = Get-Content -LiteralPath $sourceScript -Raw
  $boundary = $profileSource.IndexOf('$localRoot = Join-Path $root ".local"', [StringComparison]::Ordinal)
  if ($boundary -lt 0 -or !$profileSource.Contains('Get-NetConnectionProfile -InterfaceIndex')) { throw "The LAN network-profile preflight boundary changed." }
  $profileSource = $profileSource.Substring(0, $boundary)
  if (!$profileSource.Contains('$probe.Start()')) { throw "The TCP preflight instrumentation anchor changed." }
  $profileSource = $profileSource.Replace('$probe.Start()', 'Write-LanProfileCall "port" $CandidatePort') + '`nWrite-LanProfileCall "complete" 0'.Replace('`n', [Environment]::NewLine)
  $parseTokens = $null
  $parseErrors = $null
  $profileAst = [System.Management.Automation.Language.Parser]::ParseInput($profileSource, [ref]$parseTokens, [ref]$parseErrors)
  if ($parseErrors.Count) { throw "The isolated LAN profile preflight did not parse." }
  $mutationCommands = @($profileAst.FindAll({ param($node)
    $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -match '^(New|Set|Enable|Disable|Remove)-Net'
  }, $true))
  if ($mutationCommands.Count) { throw "The LAN profile preflight must not mutate network or firewall settings." }

  $profileRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-start-lan-profile-test-" + [Guid]::NewGuid().ToString("N"))
  $profileScripts = Join-Path $profileRoot "scripts"
  $profileScript = Join-Path $profileScripts "start-lan-host.ps1"
  try {
    New-Item -ItemType Directory -Path $profileScripts -Force | Out-Null
    [System.IO.File]::WriteAllText($profileScript, $profileSource, [System.Text.UTF8Encoding]::new($false))
    foreach ($scenario in @("private", "public", "query-failure")) {
      $result = & {
        param([string]$Scenario, [string]$FixtureScript)
        $calls = [System.Collections.Generic.List[object]]::new()
        $output = [System.Collections.Generic.List[string]]::new()
        function Write-LanProfileCall([string]$Kind, [int]$Value) { $calls.Add([pscustomobject]@{ kind = $Kind; value = $Value }) }
        function Get-NetIPAddress {
          [CmdletBinding()] param([string]$AddressFamily, [string]$IPAddress)
          if ($AddressFamily -cne "IPv4" -or $IPAddress -cne "192.168.50.21") { throw "Profile fixture queried an unexpected address." }
          Write-LanProfileCall "address" 0
          [pscustomobject]@{ IPAddress = $IPAddress; InterfaceIndex = 54321; InterfaceAlias = "Synthetic Wi-Fi" }
        }
        function Get-NetConnectionProfile {
          [CmdletBinding()] param([int]$InterfaceIndex)
          Write-LanProfileCall "profile" $InterfaceIndex
          if ($InterfaceIndex -ne 54321) { throw "Profile fixture queried an unrelated interface." }
          if ($Scenario -ceq "query-failure") { throw "synthetic profile query failure" }
          [pscustomobject]@{ InterfaceIndex = $InterfaceIndex; InterfaceAlias = "Synthetic Wi-Fi"; NetworkCategory = $(if ($Scenario -ceq "public") { "Public" } else { "Private" }) }
        }
        $failure = $null
        try { & $FixtureScript -Address "192.168.50.21" -Port 49121 -DownloadPort 49122 *>&1 | ForEach-Object { $output.Add([string]$_) } } catch { $failure = $_.Exception.Message }
        @{ Calls = $calls.ToArray(); Output = ($output -join "`n"); Failure = $failure }
      } $scenario $profileScript
      $expectedCalls = if ($scenario -ceq "private") { "address,port,port,profile,complete" } else { "address,port,port,profile" }
      if ((($result.Calls | ForEach-Object kind) -join ",") -cne $expectedCalls -or $result.Calls[1].value -ne 49121 -or $result.Calls[2].value -ne 49122 -or $result.Calls[3].value -ne 54321) {
        throw "Profile scenario $scenario changed selected-interface binding or TCP preflight order: $($result.Calls | ConvertTo-Json -Compress)"
      }
      if (Test-Path -LiteralPath (Join-Path $profileRoot ".local")) { throw "Profile preflight created local output for $scenario." }
      switch ($scenario) {
        "private" {
          if ($result.Failure -or !$result.Output.Contains("Selected LAN interface: Synthetic Wi-Fi (network category: Private).")) { throw "Private profile output failed: $($result.Failure) $($result.Output)" }
        }
        "public" {
          if ($result.Failure -notlike "*category is Public*" -or !$result.Output.Contains("Selected LAN interface: Synthetic Wi-Fi (network category: Public).") -or $result.Output -notmatch "Do not create or allow firewall rules for Public networks" -or $result.Output -notmatch "Switch to a trusted Private network or contact your administrator") { throw "Public profile guidance failed: $($result.Failure) $($result.Output)" }
        }
        "query-failure" {
          if ($result.Failure -notlike "*Could not determine the selected LAN network category*" -or $result.Output -notmatch "check-lan-host\.ps1.*read-only diagnostics" -or $result.Output -notmatch "startup is stopped") { throw "Profile query failure guidance failed: $($result.Failure) $($result.Output)" }
        }
      }
      Write-Host "PASS network-profile ${scenario}: selected interface, port order, guidance, and no network/firewall changes"
    }
  } finally {
    $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    $fullProfileRoot = [System.IO.Path]::GetFullPath($profileRoot)
    if ($fullProfileRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and $fullProfileRoot.Contains("remoteassist-start-lan-profile-test-")) {
      Remove-Item -LiteralPath $fullProfileRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  return
}

if ($ExistingInstallerOnly) {
  $source = Get-Content -LiteralPath $sourceScript -Raw
  $certificateBoundary = $source.IndexOf('$certificateGenerator =', [StringComparison]::Ordinal)
  $copyStart = $source.IndexOf('  $installerHash = if ($reuseInstaller)', [StringComparison]::Ordinal)
  $copyEnd = $source.IndexOf('  $indexTemplatePath =', [StringComparison]::Ordinal)
  if ($certificateBoundary -lt 0 -or $copyStart -lt 0 -or $copyEnd -le $copyStart -or !$source.Contains('[string]$InstallerPath')) {
    throw "The existing-installer fixture boundaries changed."
  }
  $fixtureSource = $source.Substring(0, $certificateBoundary).Replace('$probe.Start()', 'Write-ExistingInstallerCall "port" $CandidatePort')
  $fixtureSource = $fixtureSource.Replace('& $pythonCommand.Source', 'Invoke-ExistingInstallerPython').Replace('& $python ', 'Invoke-ExistingInstallerPython ')
  $fixtureSource += [Environment]::NewLine + 'Write-ExistingInstallerCall "validated" $selectedInstallerPath' + [Environment]::NewLine
  $fixtureSource += 'New-Item -ItemType Directory -Path $shareDirectory -Force | Out-Null' + [Environment]::NewLine
  $fixtureSource += $source.Substring($copyStart, $copyEnd - $copyStart)
  $fixtureSource = $fixtureSource.Replace(
    'if ($sharedInstallerHash -cne $installerHash) { throw "The shared Windows installer SHA-256 does not match the validated source." }',
    'Write-ExistingInstallerCall "hash-pair" ($installerHash + "|" + $sharedInstallerHash); if ($sharedInstallerHash -cne $installerHash) { throw "The shared Windows installer SHA-256 does not match the validated source." }'
  )
  $fixtureSource += [Environment]::NewLine + 'Write-ExistingInstallerCall "published" (Join-Path $shareDirectory $installerName)'
  $installerRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-existing-installer-test-" + [Guid]::NewGuid().ToString("N"))
  $version = "0.15.1-alpha"
  $installerName = "RemoteAssist_${version}_x64-setup.exe"
  try {
    foreach ($scenario in @("valid", "missing-installer", "missing-sidecar", "wrong-sidecar-name", "wrong-hash", "wrong-version", "tampered-copy", "default-build")) {
      $scenarioRoot = Join-Path $installerRoot $scenario
      $scripts = Join-Path $scenarioRoot "scripts"
      $inputs = Join-Path $scenarioRoot "input"
      New-Item -ItemType Directory -Path $scripts, $inputs, (Join-Path $scenarioRoot "src-tauri") -Force | Out-Null
      [System.IO.File]::WriteAllText((Join-Path $scenarioRoot "src-tauri\tauri.conf.json"), ('{"version":"' + $version + '"}'))
      $fixture = Join-Path $scripts "start-lan-host.ps1"
      [System.IO.File]::WriteAllText($fixture, $fixtureSource, [System.Text.UTF8Encoding]::new($false))
      $selectedName = if ($scenario -ceq "wrong-version") { "RemoteAssist_0.0.0_x64-setup.exe" } else { $installerName }
      $selectedInstaller = Join-Path $inputs $selectedName
      if ($scenario -cne "missing-installer") { [System.IO.File]::WriteAllText($selectedInstaller, "synthetic installer; never executable") }
      $expectedHash = if (Test-Path -LiteralPath $selectedInstaller) { (Get-FileHash -LiteralPath $selectedInstaller -Algorithm SHA256).Hash.ToLowerInvariant() } else { "0" * 64 }
      $sidecarName = if ($scenario -ceq "wrong-sidecar-name") { "unrelated.exe" } else { $selectedName }
      $sidecarHash = if ($scenario -ceq "wrong-hash") { "0" * 64 } else { $expectedHash }
      if ($scenario -cne "missing-sidecar") { [System.IO.File]::WriteAllText("$selectedInstaller.sha256", "$sidecarHash  $sidecarName`n") }
      [System.IO.File]::WriteAllText((Join-Path $scripts "package-windows.ps1"), @'
param([string]$SignalingUrl)
Write-ExistingInstallerCall "build" $SignalingUrl
$output = Join-Path (Split-Path -Parent $PSScriptRoot) "src-tauri\target\release\bundle\nsis"
New-Item -ItemType Directory -Path $output -Force | Out-Null
$artifact = Join-Path $output "RemoteAssist_0.15.1-alpha_x64-setup.exe"
[System.IO.File]::WriteAllText($artifact, "synthetic built installer")
$hash = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash.ToLowerInvariant()
[System.IO.File]::WriteAllText("$artifact.sha256", "$hash  $([System.IO.Path]::GetFileName($artifact))`n")
$global:LASTEXITCODE = 0
'@)
      $result = & {
        param([string]$Scenario, [string]$Fixture, [string]$SelectedInstaller)
        $calls = [System.Collections.Generic.List[object]]::new()
        $output = [System.Collections.Generic.List[string]]::new()
        function Write-ExistingInstallerCall([string]$Kind, [object]$Value) { $calls.Add([pscustomobject]@{ kind = $Kind; value = [string]$Value }) }
        function Get-NetIPAddress { [CmdletBinding()] param([string]$AddressFamily, [string]$IPAddress) [pscustomobject]@{ IPAddress = $IPAddress; InterfaceIndex = 54321; InterfaceAlias = "Synthetic Wi-Fi" } }
        function Get-NetConnectionProfile { [CmdletBinding()] param([int]$InterfaceIndex) [pscustomobject]@{ InterfaceIndex = $InterfaceIndex; NetworkCategory = "Private" } }
        function Get-Command {
          [CmdletBinding()] param([Parameter(Position = 0)][string]$Name, [object]$CommandType)
          Write-ExistingInstallerCall "tool" $Name
          if ($Scenario -cne "default-build" -and $Name -in @("node.exe", "npm.cmd", "cargo.exe")) { throw "Reuse mode queried a client build tool: $Name" }
          [pscustomobject]@{ Source = "synthetic-python"; Name = $Name }
        }
        function Test-Path {
          [CmdletBinding(DefaultParameterSetName = "Path")] param([Parameter(Position = 0, ParameterSetName = "Path")][string]$Path, [Parameter(ParameterSetName = "Literal")][string]$LiteralPath, [object]$PathType)
          $candidate = if ($PSCmdlet.ParameterSetName -eq "Literal") { $LiteralPath } else { $Path }
          if ($candidate -like "*\lan-cert-venv\Scripts\python.exe") { return $true }
          if ($candidate -like "*\.cargo\bin\cargo.exe") { Write-ExistingInstallerCall "tool" "cargo.exe"; return $true }
          $parameters = @{ LiteralPath = $candidate }
          if ($null -ne $PathType) { $parameters.PathType = $PathType }
          Microsoft.PowerShell.Management\Test-Path @parameters
        }
        function Invoke-ExistingInstallerPython { Write-ExistingInstallerCall "python" ($args -join " "); $global:LASTEXITCODE = 0 }
        function Copy-Item {
          [CmdletBinding()] param([string]$LiteralPath, [string]$Destination)
          Write-ExistingInstallerCall "copy-source" $LiteralPath
          Write-ExistingInstallerCall "copy-destination" $Destination
          Microsoft.PowerShell.Management\Copy-Item -LiteralPath $LiteralPath -Destination $Destination
          if ($Scenario -ceq "tampered-copy") { [System.IO.File]::AppendAllText($Destination, "changed in copy") }
          Write-ExistingInstallerCall "copy-hash" (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        $failure = $null
        try {
          $arguments = @{ Address = "192.168.50.21"; Port = 49121; DownloadPort = 49122 }
          if ($Scenario -cne "default-build") { $arguments.InstallerPath = $SelectedInstaller }
          & $Fixture @arguments *>&1 | ForEach-Object { $output.Add([string]$_) }
        } catch { $failure = $_.Exception.Message }
        @{ Calls = $calls.ToArray(); Output = $output -join "`n"; Failure = $failure }
      } $scenario $fixture $selectedInstaller
      $toolCalls = @($result.Calls | Where-Object kind -CEQ "tool" | ForEach-Object value)
      $validated = @($result.Calls | Where-Object kind -CEQ "validated")
      $published = @($result.Calls | Where-Object kind -CEQ "published")
      if ($scenario -in @("valid", "default-build")) {
        if ($result.Failure -or $validated.Count -ne 1 -or $published.Count -ne 1) { throw "Installer $scenario did not complete validation/publication: $($result.Failure) $($result.Output) calls=$($result.Calls | ConvertTo-Json -Compress)" }
        if ($toolCalls -notcontains "python.exe" -or $toolCalls -notcontains "go.exe") { throw "Installer $scenario skipped required Python or Go tooling." }
        $buildCalls = @($result.Calls | Where-Object kind -CEQ "build")
        if ($scenario -ceq "valid" -and ($buildCalls.Count -ne 0 -or @($toolCalls | Where-Object { $_ -in @("node.exe", "npm.cmd", "cargo.exe") }).Count)) { throw "Existing installer reuse did not skip client build tooling." }
        if ($scenario -ceq "default-build" -and ($buildCalls.Count -ne 1 -or $toolCalls -notcontains "node.exe" -or $toolCalls -notcontains "npm.cmd" -or $toolCalls -notcontains "cargo.exe")) { throw "Default installer path no longer builds the client." }
        if ((Get-FileHash -LiteralPath $validated[0].value -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $published[0].value -Algorithm SHA256).Hash) { throw "Published installer did not preserve the checked source bytes." }
      } elseif ($scenario -ceq "tampered-copy") {
        if (!$result.Failure -or $validated.Count -ne 1 -or $published.Count -ne 0) { throw "A corrupt published copy was not rejected: $($result.Failure)" }
      } else {
        if (!$result.Failure -or $validated.Count -or $published.Count -or $toolCalls.Count -or (Test-Path -LiteralPath (Join-Path $scenarioRoot ".local"))) { throw "Invalid installer $scenario was not rejected before service preparation: $($result.Failure) $($result.Calls | ConvertTo-Json -Compress)" }
        if (Test-Path -LiteralPath $selectedInstaller) {
          if ((Get-FileHash -LiteralPath $selectedInstaller -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expectedHash) { throw "Rejected installer $scenario was changed." }
        }
      }
      Write-Host "PASS existing-installer ${scenario}: integrity, build routing, and pre-service boundaries"
    }
  } finally {
    $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    $fullInstallerRoot = [System.IO.Path]::GetFullPath($installerRoot)
    if ($fullInstallerRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and $fullInstallerRoot.Contains("remoteassist-existing-installer-test-")) {
      Remove-Item -LiteralPath $fullInstallerRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  return
}

$privateAddresses = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object {
  $parsed = $null
  [Net.IPAddress]::TryParse($_.IPAddress, [ref]$parsed) -and $parsed.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork -and
    (($parsed.GetAddressBytes()[0] -eq 10) -or ($parsed.GetAddressBytes()[0] -eq 172 -and $parsed.GetAddressBytes()[1] -ge 16 -and $parsed.GetAddressBytes()[1] -le 31) -or ($parsed.GetAddressBytes()[0] -eq 192 -and $parsed.GetAddressBytes()[1] -eq 168))
} | Select-Object -ExpandProperty IPAddress -Unique)
if (!$privateAddresses.Count) { throw "The LAN host fixture requires an RFC1918 IPv4 address assigned to this test machine." }
$testAddress = $privateAddresses[0]
$assignedAddresses = @(Get-NetIPAddress -AddressFamily IPv4 | Select-Object -ExpandProperty IPAddress)
$unassignedAddress = $null
foreach ($prefix in @("10.254.254", "192.168.254", "172.31.254")) {
  for ($last = 1; $last -le 254; $last++) {
    $candidate = "$prefix.$last"
    if ($candidate -notin $assignedAddresses) { $unassignedAddress = $candidate; break }
  }
  if ($unassignedAddress) { break }
}
if (!$unassignedAddress) { throw "Could not select an unassigned RFC1918 address for the LAN host fixture." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-start-lan-host-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureScript = Join-Path $fixtureScripts "start-lan-host.ps1"
$addressListFixtureScript = Join-Path $fixtureScripts "start-lan-host-address-list.ps1"
$previousPrecreate = [Environment]::GetEnvironmentVariable("REMOTEASSIST_START_LAN_HOST_PRECREATE", "Process")
$addressListScenarioName = "REMOTEASSIST_START_LAN_HOST_ADDRESS_LIST_SCENARIO"
$addressListLogName = "REMOTEASSIST_START_LAN_HOST_ADDRESS_LIST_LOG"
$previousAddressListScenario = [Environment]::GetEnvironmentVariable($addressListScenarioName, "Process")
$previousAddressListLog = [Environment]::GetEnvironmentVariable($addressListLogName, "Process")
$oldGetNetIPAddress = Get-Item Function:\global:Get-NetIPAddress -ErrorAction SilentlyContinue
$oldGetNetConnectionProfile = Get-Item Function:\global:Get-NetConnectionProfile -ErrorAction SilentlyContinue
$previousNativeErrorPreference = $PSNativeCommandUseErrorActionPreference
$listener = $null

function Join-Path {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory, Position = 0)][string]$Path,
    [Parameter(Mandatory, Position = 1)][string]$ChildPath,
    [string[]]$AdditionalChildPath,
    [switch]$Resolve
  )
  $parameters = @{ Path = $Path; ChildPath = $ChildPath }
  if ($AdditionalChildPath) { $parameters.AdditionalChildPath = $AdditionalChildPath }
  if ($Resolve) { $parameters.Resolve = $true }
  if ($ErrorAction) { $parameters.ErrorAction = $ErrorAction }
  $result = Microsoft.PowerShell.Management\Join-Path @parameters
  $mode = [Environment]::GetEnvironmentVariable("REMOTEASSIST_START_LAN_HOST_PRECREATE", "Process")
  $fullParent = [System.IO.Path]::GetFullPath($Path)
  $fullFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  $runId = [string]$ChildPath
  $expectedRoot = if ($mode -eq "certificate") { Microsoft.PowerShell.Management\Join-Path $fullFixtureRoot ".local\lan-certs\$testAddress" } elseif ($mode -eq "share") { Microsoft.PowerShell.Management\Join-Path $fullFixtureRoot ".local\lan-host\$testAddress" } else { "" }
  if ($expectedRoot -and $fullParent -ceq [System.IO.Path]::GetFullPath($expectedRoot) -and $runId -match '^\d{8}-\d{6}-[0-9a-f]{8}$') {
    New-Item -ItemType Directory -Path $result -Force | Out-Null
  }
  return $result
}

function Assert-LanFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function global:Get-NetIPAddress {
  [CmdletBinding()]
  param([string]$AddressFamily, [string]$IPAddress)

  $record = [ordered]@{ AddressFamily = $AddressFamily; IPAddress = $IPAddress }
  [System.IO.File]::AppendAllText(
    [Environment]::GetEnvironmentVariable("REMOTEASSIST_START_LAN_HOST_ADDRESS_LIST_LOG", "Process"),
    (ConvertTo-Json -InputObject $record -Compress) + [Environment]::NewLine,
    [System.Text.UTF8Encoding]::new($false)
  )
  if ([Environment]::GetEnvironmentVariable("REMOTEASSIST_START_LAN_HOST_ADDRESS_LIST_SCENARIO", "Process") -ceq "empty") {
    return @(
      [pscustomobject]@{ IPAddress = "192.168.50.22"; InterfaceAlias = "Deprecated"; PrefixLength = 24; AddressState = "Deprecated" },
      [pscustomobject]@{ IPAddress = "169.254.10.2"; InterfaceAlias = "APIPA"; PrefixLength = 16 },
      [pscustomobject]@{ IPAddress = "8.8.8.8"; InterfaceAlias = "Public"; PrefixLength = 24 }
    )
  }
  return @(
    [pscustomobject]@{ IPAddress = "192.168.50.21"; InterfaceAlias = "Wi-Fi"; PrefixLength = 24; AddressState = "Preferred" },
    [pscustomobject]@{ IPAddress = "10.20.3.7"; InterfaceAlias = "Ethernet"; PrefixLength = 16; AddressState = "Preferred" },
    [pscustomobject]@{ IPAddress = "192.168.50.22"; InterfaceAlias = "Duplicate"; PrefixLength = 24; AddressState = "Duplicate" },
    [pscustomobject]@{ IPAddress = "192.168.50.23"; InterfaceAlias = "Legacy"; PrefixLength = 24 },
    [pscustomobject]@{ IPAddress = "169.254.10.2"; InterfaceAlias = "APIPA"; PrefixLength = 16 },
    [pscustomobject]@{ IPAddress = "8.8.8.8"; InterfaceAlias = "Public"; PrefixLength = 24 }
  )
}

function Invoke-AddressListFixture([string]$Scenario) {
  [System.IO.File]::WriteAllText($addressListLogPath, "", [System.Text.UTF8Encoding]::new($false))
  [Environment]::SetEnvironmentVariable($addressListScenarioName, $Scenario, "Process")
  $failure = $null
  $output = @()
  try { $output = @(& $addressListFixtureScript -ListAddresses *>&1) } catch { $failure = $_ }
  $calls = @()
  if (Test-Path -LiteralPath $addressListLogPath -PathType Leaf) {
    $calls = @([System.IO.File]::ReadAllLines($addressListLogPath) | Where-Object { $_ } | ForEach-Object {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    })
  }
  return @{ Failure = $failure; Output = $output; Calls = $calls }
}

function Restore-AddressListMock {
  [Environment]::SetEnvironmentVariable($addressListScenarioName, $previousAddressListScenario, "Process")
  [Environment]::SetEnvironmentVariable($addressListLogName, $previousAddressListLog, "Process")
  if ($oldGetNetIPAddress) {
    Set-Item Function:\Get-NetIPAddress -Value $oldGetNetIPAddress.ScriptBlock
  } else {
    Remove-Item Function:\Get-NetIPAddress -ErrorAction SilentlyContinue
  }
}

function Invoke-LanPreflight([string]$Address, [hashtable]$Parameters = @{}) {
  $failure = $null
  try { & $fixtureScript -Address $Address @Parameters *> $null } catch { $failure = $_ }
  if ($null -eq $failure) { throw "LAN host preflight unexpectedly accepted the test input." }
  return $failure.Exception.Message
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript

  $addressListSource = Get-Content -LiteralPath $sourceScript -Raw
  foreach ($probe in @(
    'Assert-TcpPortAvailable $parsedAddress $Port',
    'Assert-TcpPortAvailable $parsedAddress $DownloadPort'
  )) {
    Assert-LanFixture ($addressListSource.Contains($probe)) "The startup port probe anchor changed; update the zero-side-effect address-list fixture."
    $addressListSource = $addressListSource.Replace($probe, 'throw "UNEXPECTED_ADDRESS_LIST_PORT_PROBE"')
  }
  Assert-LanFixture ($addressListSource -cne (Get-Content -LiteralPath $sourceScript -Raw)) "The address-list fixture did not isolate startup port probes."
  [System.IO.File]::WriteAllText($addressListFixtureScript, $addressListSource, [System.Text.UTF8Encoding]::new($false))
  $addressListLogPath = Join-Path $fixtureRoot "address-list-calls.jsonl"
  [Environment]::SetEnvironmentVariable($addressListLogName, $addressListLogPath, "Process")

  $listedAddresses = Invoke-AddressListFixture "multiple"
  Assert-LanFixture ($null -eq $listedAddresses.Failure) "Address preview failed for multiple synthetic interfaces: $($listedAddresses.Failure.Exception.Message)"
  $listedText = [string]::Join("`n", [string[]]$listedAddresses.Output)
  Assert-LanFixture ($listedAddresses.Calls.Count -eq 1 -and $listedAddresses.Calls[0].AddressFamily -ceq "IPv4" -and [string]::IsNullOrEmpty([string]$listedAddresses.Calls[0].IPAddress)) "Address preview did not make exactly one read-only IPv4 enumeration."
  Assert-LanFixture ($listedAddresses.Output.Count -eq 3) "Address preview should list two Preferred RFC1918 addresses and one legacy address without AddressState. Output: $listedText"
  Assert-LanFixture ($listedText.Contains("Ethernet: 10.20.3.7/16") -and $listedText.Contains("Wi-Fi: 192.168.50.21/24") -and $listedText.Contains("Legacy: 192.168.50.23/24")) "Address preview omitted a Preferred/legacy interface, address, or prefix length. Output: $listedText"
  Assert-LanFixture (!$listedText.Contains("192.168.50.22") -and !$listedText.Contains("Duplicate:") -and !$listedText.Contains("169.254.10.2") -and !$listedText.Contains("8.8.8.8")) "Address preview included an address with non-Preferred state or outside RFC1918. Output: $listedText"
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Address preview created local certificate, installer, or share output."
  Write-Host "PASS address preview lists each RFC1918 IPv4 with interface and prefix and filters non-private addresses"
  Write-Host "PASS address preview returns before the instrumented startup TCP port probes"

  $emptyAddressList = Invoke-AddressListFixture "empty"
  Assert-LanFixture ($null -eq $emptyAddressList.Failure) "Address preview should complete normally when no RFC1918 address exists: $($emptyAddressList.Failure.Exception.Message)"
  $emptyAddressListText = [string]::Join("`n", [string[]]$emptyAddressList.Output)
  Assert-LanFixture ($emptyAddressListText -ceq "No RFC1918 IPv4 addresses were found on this computer.") "Empty address preview did not emit its fixed no-address message. Output: $emptyAddressListText"
  Assert-LanFixture ($emptyAddressList.Calls.Count -eq 1 -and $emptyAddressList.Calls[0].AddressFamily -ceq "IPv4") "Empty address preview did not perform exactly one read-only IPv4 enumeration."
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Empty address preview created local output."
  Write-Host "PASS address preview prints a fixed no-address message and exits normally without startup side effects"
  Restore-AddressListMock
  # Existing startup-preflight cases depend on assigned addresses/ports, not the host's actual network policy.
  function global:Get-NetConnectionProfile {
    [CmdletBinding()]
    param([int]$InterfaceIndex)
    [pscustomobject]@{ InterfaceIndex = $InterfaceIndex; NetworkCategory = "Private" }
  }

  $landingPagePath = Join-Path $PSScriptRoot "lan-host-index.html"
  Assert-LanFixture (Test-Path -LiteralPath $landingPagePath -PathType Leaf) "The LAN download landing-page template is missing."
  $landingPage = Get-Content -LiteralPath $landingPagePath -Raw
  foreach ($token in @("__INSTALLER_URL__", "__INSTALLER_HASH_URL__", "__CA_URL__", "__MANIFEST_URL__", "__CRL_URL__")) {
    Assert-LanFixture ([regex]::IsMatch($landingPage, "(?is)<a\b[^>]*href=`"$([regex]::Escape($token))`"")) "The LAN landing page is missing a download link for $token."
  }
  Assert-LanFixture ([regex]::Matches($landingPage, "(?is)<a\b").Count -eq 5) "The LAN landing page must link only the five approved public downloads."
  Assert-LanFixture (!$landingPage.Contains("server.key.pem")) "The LAN landing page must never link or name the private server key."
  foreach ($token in @("__SERVICE_URL__", "__CA_SHA256__", "__CA_EXPIRES_UTC__", "__INSTALLER_SHA256__")) {
    Assert-LanFixture ($landingPage.Contains($token)) "The LAN landing page is missing its $token value."
  }
  foreach ($requirement in @(
    "独立可信渠道.*SHA-256|SHA-256.*独立可信渠道",
    "manifest.*不能证明文件来自可信主机|manifest.*不能替代独立核对",
    "Manifest.*到期时间.*UTC.*仅供参考",
    "不能证明该时间真实或证书有效.*实际 NotAfter|实际 NotAfter.*不能只依赖页面或 manifest",
    "手动.*受信任的根证书|受信任的根证书.*手动",
    "不会安装证书",
    "账号信息.*认证令牌.*屏幕画面.*远程输入",
    "私钥不会.*下载目录"
  )) {
    Assert-LanFixture ([regex]::IsMatch($landingPage, $requirement, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) "The LAN landing page is missing a required security instruction matching '$requirement'."
  }
  Write-Host "PASS LAN landing page links only public downloads and explains independent fingerprint checks and manual trust"

  $startSource = Get-Content -LiteralPath $sourceScript -Raw
  Assert-LanFixture ($startSource.Contains('Join-Path $PSScriptRoot "lan-host-index.html"')) "The LAN host wrapper does not load the reviewed landing-page template."
  Assert-LanFixture ($startSource.Contains('WriteAllText((Join-Path $shareDirectory "index.html")')) "The LAN host wrapper does not write the landing page into the shared download root."
  Assert-LanFixture ([regex]::IsMatch($startSource, '\$certificatePublicFiles\s*=\s*@\("ca\.cert\.cer",\s*"manifest\.json",\s*"lan-ca\.crl"\)')) "The LAN host wrapper's public certificate file list changed unexpectedly."
  Assert-LanFixture ($startSource.Contains('WriteAllText((Join-Path $shareDirectory "$installerName.sha256"), $installerHash')) "The LAN host wrapper does not write the linked installer checksum."
  Assert-LanFixture ([regex]::IsMatch($startSource, '\$expectedNames\s*=\s*@\(@\("index\.html"\)\s*\+\s*\$certificatePublicFiles\s*\+\s*@\(\$installerName,\s*"\$installerName\.sha256"\)')) "The landing page is missing from the exact shared-file allowlist."
  Assert-LanFixture ([regex]::IsMatch($startSource, '\$actualNames\s+-contains\s+"server\.key\.pem"') -and $startSource.Contains("Compare-Object -ReferenceObject `$expectedNames -DifferenceObject `$actualNames")) "The LAN host wrapper no longer rejects unexpected shared files, including private-key material."
  Assert-LanFixture ($startSource.Contains('[System.Net.WebUtility]::HtmlEncode')) "Dynamic landing-page values are not HTML encoded before writing the share page."
  Write-Host "PASS LAN host wrapper writes an escaped index and retains the exact public-file allowlist"

  Assert-LanFixture ([regex]::IsMatch($startSource, '(?is)\[ValidateRange\(1024,\s*65535\)\]\s*\[int\]\$DownloadPort\s*=\s*8090')) "The LAN download port must default to 8090 and accept only valid TCP ports."
  Assert-LanFixture ($startSource.Contains('$Port -eq $DownloadPort')) "The LAN host must reject a download port that conflicts with HTTPS signaling."
  Assert-LanFixture ([regex]::IsMatch($startSource, '(?is)Assert-TcpPortAvailable\s+\$parsedAddress\s+\$DownloadPort')) "The custom download port is not preflighted before local output is created."
  Assert-LanFixture ([regex]::IsMatch($startSource, '(?is)new-lan-test-cert\.py.*?--crl-port\s+\$DownloadPort')) "The selected download port is not passed to certificate generation for its CRL URL."
  Assert-LanFixture ([regex]::IsMatch($startSource, '(?is)-m\s+http\.server\s+\$DownloadPort') -and [regex]::IsMatch($startSource, '(?is)Get-NetTCPConnection.*?-LocalPort\s+\$downloadPort')) "The download server and readiness check do not share the selected port."
  Assert-LanFixture ([regex]::IsMatch($startSource, '(?is)Public installer:\s+http://\$\{Address\}:\$DownloadPort/')) "The printed installer URL does not use the selected download port."
  Assert-LanFixture ($startSource.Contains('[string]$manifest.expiresAt')) "The LAN host wrapper does not read the manifest expiry value."
  Assert-LanFixture ([regex]::IsMatch($startSource, '\$manifestExpiry\.ToUniversalTime\(\)\.ToString\("yyyy-MM-dd HH:mm:ss ''UTC''"')) "The manifest expiry is not formatted as an explicit UTC timestamp."
  Assert-LanFixture ($startSource.Contains('"__CA_EXPIRES_UTC__" = $manifestExpiryUtc') -and $startSource.Contains('[System.Net.WebUtility]::HtmlEncode')) "The manifest expiry is not injected through the HTML-encoded replacement map."
  Assert-LanFixture ([regex]::Matches($landingPage, "(?is)<a\b").Count -eq 5) "Adding the expiry display changed the approved public download link count."
  Assert-LanFixture ($startSource.Contains('$certificatePublicFiles = @("ca.cert.cer", "manifest.json", "lan-ca.crl")')) "Adding the expiry display changed the public certificate file set."
  Write-Host "PASS one configurable download port reaches CRL certificate generation, HTTP listening, readiness checks, and the printed URL"
  Write-Host "PASS LAN landing page displays manifest expiry as a reference-only UTC value without changing public downloads"

  $conflictingPort = 19090
  $message = Invoke-LanPreflight $testAddress @{ Port = $conflictingPort; DownloadPort = $conflictingPort }
  Assert-LanFixture ($message -like "*signaling port and LAN download port must differ*") "Equal HTTPS and download ports were not rejected before startup. Output: $message"
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "An HTTPS/download port conflict created local output."
  Write-Host "PASS an HTTPS/download port conflict is rejected before local output"

  foreach ($downloadPort in @(1023, 65536)) {
    try { & $fixtureScript -Address $testAddress -DownloadPort $downloadPort *> $null; throw "The LAN host accepted invalid download port $downloadPort." } catch {
      if ($_.Exception.Message -like "The LAN host accepted invalid download port*") { throw }
      Assert-LanFixture ($_.Exception.Message -match "DownloadPort|range|ValidateRange|65535|1024") "Download port $downloadPort failed for an unexpected reason."
    }
    Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Download port $downloadPort validation created local output."
  }
  Write-Host "PASS download ports outside 1024-65535 are rejected before local output"

  $message = Invoke-LanPreflight "not-an-ip"
  Assert-LanFixture ($message -like "*canonical IPv4*") "Malformed addresses were not rejected by the IPv4 preflight."
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Malformed address validation created local output."
  Write-Host "PASS malformed address is rejected before local output"

  $message = Invoke-LanPreflight "203.0.113.10"
  Assert-LanFixture ($message -like "*RFC1918 private IPv4*") "A non-private IPv4 address was not rejected."
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Non-private address validation created local output."
  Write-Host "PASS non-RFC1918 address is rejected before local output"

  $message = Invoke-LanPreflight $unassignedAddress
  Assert-LanFixture ($message -like "*not assigned to this computer*") "An unassigned private address was not rejected."
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Unassigned address validation created local output."
  Write-Host "PASS unassigned RFC1918 address is rejected before local output"

  foreach ($port in @(0, 1023, 65536)) {
    try { & $fixtureScript -Address $testAddress -Port $port *> $null; throw "The LAN host accepted invalid port $port." } catch {
      if ($_.Exception.Message -like "The LAN host accepted invalid port*") { throw }
      Assert-LanFixture ($_.Exception.Message -match "Port|range|ValidateRange|65535|1024") "Port $port failed for an unexpected reason."
    }
    Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Port $port validation created local output."
  }
  Write-Host "PASS ports below 1024 and above 65535 are rejected before local output"

  foreach ($days in @(0, 8)) {
    try { & $fixtureScript -Address $testAddress -CertificateDays $days *> $null; throw "The LAN host accepted certificate lifetime $days." } catch {
      if ($_.Exception.Message -like "The LAN host accepted certificate lifetime*") { throw }
      Assert-LanFixture ($_.Exception.Message -match "CertificateDays|range|ValidateRange|7|1") "Certificate lifetime $days failed for an unexpected reason."
    }
    Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Certificate lifetime validation created local output."
  }
  Write-Host "PASS certificate lifetimes outside 1-7 days are rejected before local output"

  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Parse($testAddress), 0)
  try { $listener.Start() } catch {
    $listener = $null
    throw "Could not allocate an ephemeral TCP port for the download collision fixture."
  }
  $occupiedDownloadPort = [int]$listener.LocalEndpoint.Port
  $message = Invoke-LanPreflight $testAddress @{ DownloadPort = $occupiedDownloadPort }
  Assert-LanFixture ($message -like "*TCP port $occupiedDownloadPort is unavailable*") "The selected occupied download port was not rejected."
  Assert-LanFixture (!(Test-Path -LiteralPath (Join-Path $fixtureRoot ".local"))) "Download port collision validation created local output."
  Write-Host "PASS an occupied custom download port is rejected without local output"
  if ($listener) { $listener.Stop(); $listener = $null }

  foreach ($mode in @("certificate", "share")) {
    $env:REMOTEASSIST_START_LAN_HOST_PRECREATE = $mode
    $message = Invoke-LanPreflight $testAddress
    Assert-LanFixture ($message -like "*Refusing to overwrite existing LAN*") "An existing $mode output directory was not rejected."
    Write-Host "PASS existing $mode output is rejected before build or certificate generation"
  }
} finally {
  Restore-AddressListMock
  if ($oldGetNetConnectionProfile) {
    Set-Item Function:\global:Get-NetConnectionProfile -Value $oldGetNetConnectionProfile.ScriptBlock
  } else {
    Remove-Item Function:\global:Get-NetConnectionProfile -ErrorAction SilentlyContinue
  }
  if ($listener) { $listener.Stop() }
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_START_LAN_HOST_PRECREATE", $previousPrecreate, "Process")
  $PSNativeCommandUseErrorActionPreference = $previousNativeErrorPreference
  Remove-Item -LiteralPath Function:\Join-Path -ErrorAction SilentlyContinue
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $fullFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($fullFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and $fullFixtureRoot.Contains("remoteassist-start-lan-host-test-")) {
    Remove-Item -LiteralPath $fullFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
