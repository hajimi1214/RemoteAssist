[CmdletBinding()]
param([switch]$MenuRoutingOnly)

$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$sourcePackager = Join-Path $PSScriptRoot "package-self-hosted-bundle.ps1"
$sourceEntry = Join-Path $PSScriptRoot "start-windows-kit.ps1"
$sourceCmd = Join-Path $PSScriptRoot "Start-RemoteAssist.cmd"
$sourceGuide = Join-Path $sourceRoot "docs\windows-first-run.zh-CN.txt"
$tempParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$tempRoot = Join-Path $tempParent ("remoteassist-windows-starter-test-" + [Guid]::NewGuid().ToString("N"))
$repoRoot = Join-Path $tempRoot "repo"
$extractRoot = Join-Path $tempRoot "extracted-kit"
$outputZip = Join-Path $tempRoot "RemoteAssist-Start-Windows-x64.zip"
$sidecarPath = "$outputZip.sha256"
$assertionCount = 0
$failedAssertions = [System.Collections.Generic.List[string]]::new()
$windowsLanAssets = @(
  "scripts\start-lan-host.ps1",
  "scripts\dev-lan.ps1",
  "scripts\new-lan-test-cert.py",
  "scripts\requirements-lan-cert.txt",
  "scripts\lan-host-index.html",
  "scripts\check-lan-client-trust.ps1",
  "scripts\check-lan-download.ps1",
  "scripts\check-lan-endpoint.ps1",
  "scripts\check-lan-host.ps1",
  "scripts\check-lan-peer.ps1",
  "scripts\download-lan-client.ps1",
  "scripts\install-lan-client-ca.ps1",
  "scripts\remove-lan-test-ca.ps1",
  "docs\lan-two-pc-runbook.md",
  "src-tauri\tauri.conf.json"
)

function Assert-True([bool]$Condition, [string]$Message) {
  if (!$Condition) {
    $script:failedAssertions.Add($Message)
    Write-Host "FAIL: $Message"
    return
  }
  $script:assertionCount++
  Write-Host "PASS: $Message"
}

function Get-SyntheticPath([string]$RelativePath) {
  return Join-Path $repoRoot ($RelativePath -replace '/', '\')
}

function Write-SyntheticFile([string]$RelativePath, [string]$Content) {
  $path = Get-SyntheticPath $RelativePath
  $directory = Split-Path -Parent $path
  if (!(Test-Path -LiteralPath $directory -PathType Container)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($path, $Content, [System.Text.UTF8Encoding]::new($false))
  return $path
}

function Write-ClientSidecar([string]$ClientPath) {
  $hash = (Get-FileHash -LiteralPath $ClientPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $sidecar = "$ClientPath.sha256"
  [System.IO.File]::WriteAllText($sidecar, "$hash  $([System.IO.Path]::GetFileName($ClientPath))`n", [System.Text.UTF8Encoding]::new($false))
}

function New-SyntheticManifestRecord([string]$RelativePath) {
  $path = Get-SyntheticPath $RelativePath
  $item = Get-Item -LiteralPath $path -ErrorAction Stop
  return [ordered]@{
    path = $RelativePath.Replace('\', '/')
    bytes = [int64]$item.Length
    sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  }
}

function Write-SyntheticStarterManifest {
  $coreRequiredPaths = @(
    "Start-RemoteAssist.cmd", "scripts\start-windows-kit.ps1", "START-HERE.txt",
    "SERVER-GUIDE.md", "scripts\manage-self-hosted.ps1", "scripts\provision-admin.ps1", "scripts\start-self-hosted.ps1",
    "scripts\status-self-hosted.ps1", "scripts\reconcile-postgres-roles.ps1", "deploy\docker-compose.yml", "deploy\.env.example",
    "server\Dockerfile"
  )
  $requiredPaths = @($coreRequiredPaths + $windowsLanAssets | Select-Object -Unique)
  foreach ($relativePath in $requiredPaths) {
    if (!(Test-Path -LiteralPath (Get-SyntheticPath $relativePath) -PathType Leaf)) {
      [void](Write-SyntheticFile $relativePath "synthetic menu fixture: $relativePath`n")
    }
  }

  $portableRecord = New-SyntheticManifestRecord "client\remoteassist.exe"
  $portableRecord.kind = "portable"
  $installerRecord = New-SyntheticManifestRecord "client\RemoteAssist_0.15.1-alpha_x64-setup.exe"
  $installerRecord.kind = "installer"
  $baseline = @($requiredPaths | ForEach-Object { New-SyntheticManifestRecord $_ })
  $manifest = [ordered]@{
    manifestVersion = 1
    packageKind = "windows-starter"
    applicationVersion = "0.15.1-alpha"
    integrity = [ordered]@{ algorithm = "SHA-256"; signatureStatus = "unsigned"; identityEstablished = $false }
    clientArtifacts = @($portableRecord, $installerRecord)
    serviceBaseline = $baseline
  }
  [System.IO.File]::WriteAllText(
    (Get-SyntheticPath "PACKAGE-MANIFEST.json"),
    ($manifest | ConvertTo-Json -Depth 6),
    [System.Text.UTF8Encoding]::new($false)
  )
}

function Invoke-PackagerExpectFailure([string]$CaseName) {
  $failed = $false
  try {
    & (Join-Path $repoRoot "scripts\package-self-hosted-bundle.ps1") -IncludeWindowsClient -OutputPath $outputZip *> $null
  } catch {
    $failed = $true
  }
  Assert-True $failed "$CaseName is rejected"
  Assert-True ((Get-FileHash -LiteralPath $outputZip -Algorithm SHA256).Hash -ceq $script:baselineZipHash) "$CaseName leaves the existing bundle unchanged"
  Assert-True ([System.IO.File]::ReadAllText($sidecarPath) -ceq $script:baselineSidecar) "$CaseName leaves the existing bundle sidecar unchanged"
}

function Get-ZipEntryText($Archive, [string]$EntryName) {
  $entry = $Archive.GetEntry($EntryName)
  if ($null -eq $entry) { throw "Required ZIP entry is missing: $EntryName" }
  $stream = $entry.Open()
  try {
    $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::UTF8, $true)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally {
    $stream.Dispose()
  }
}

function Invoke-ChildPowerShell([string]$ScriptPath, [string]$Arguments) {
  $hostPath = (Get-Process -Id $PID).Path
  if ([string]::IsNullOrWhiteSpace($hostPath) -or !(Test-Path -LiteralPath $hostPath -PathType Leaf)) {
    throw "Cannot determine the active PowerShell executable for an isolated entry-point check."
  }
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $hostPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$ScriptPath`" $Arguments"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if (!$process.Start()) { throw "Could not start isolated PowerShell check: $ScriptPath" }
  $stdoutTask = $process.StandardOutput.ReadToEndAsync()
  $stderrTask = $process.StandardError.ReadToEndAsync()
  if (!$process.WaitForExit(20000)) {
    try { $process.Kill() } catch { }
    throw "Entry-point check timed out: $ScriptPath $Arguments"
  }
  [pscustomobject]@{
    ExitCode = $process.ExitCode
    Stdout = $stdoutTask.Result
    Stderr = $stderrTask.Result
  }
}

try {
  if ($MenuRoutingOnly) {
    New-Item -ItemType Directory -Path (Join-Path $repoRoot "scripts") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $repoRoot "client") -Force | Out-Null
    Copy-Item -LiteralPath $sourceEntry -Destination (Join-Path $repoRoot "scripts\start-windows-kit.ps1") -Force
    [void](Write-SyntheticFile "scripts\manage-self-hosted.ps1" "synthetic menu target; never executed`n")
    $portableClient = Write-SyntheticFile "client\remoteassist.exe" "synthetic non-executable client payload`n"
    Write-ClientSidecar $portableClient
    $installerName = "RemoteAssist_0.15.1-alpha_x64-setup.exe"
    $installerPath = Write-SyntheticFile "client\$installerName" "synthetic non-installer payload`n"
    Write-ClientSidecar $installerPath

    $entryScript = Join-Path $repoRoot "scripts\start-windows-kit.ps1"
    $expectedManagePath = Join-Path $repoRoot "scripts\manage-self-hosted.ps1"
    $expectedClientPath = Join-Path $repoRoot "client\remoteassist.exe"
    $expectedInstallerPath = Join-Path $repoRoot "client\$installerName"

    $routeState = @{
      Selections = @("1", "2", "7", "0")
      SelectionIndex = 0
      ManageCalls = 0
      ManagePath = ""
      ManageAction = ""
      ClientLaunchCalls = 0
      ClientPath = ""
      InstallerLaunchCalls = 0
      InstallerPath = ""
    }
    $routeInput = {
      $selection = $routeState.Selections[$routeState.SelectionIndex]
      $routeState.SelectionIndex++
      return $selection
    }.GetNewClosure()
    $manageInvoker = {
      param($path, $action)
      $routeState.ManageCalls++
      $routeState.ManagePath = [string]$path
      $routeState.ManageAction = [string]$action
      Write-Output "synthetic manage menu result"
    }.GetNewClosure()
    $clientLauncher = {
      param($path)
      $routeState.ClientLaunchCalls++
      $routeState.ClientPath = [string]$path
    }.GetNewClosure()
    $installerLauncher = {
      param($path)
      $routeState.InstallerLaunchCalls++
      $routeState.InstallerPath = [string]$path
    }.GetNewClosure()
    & $entryScript -Action Menu -InputProvider $routeInput -ManageInvoker $manageInvoker -ClientLauncher $clientLauncher -InstallerLauncher $installerLauncher *> $null
    Assert-True ($routeState.ManageCalls -eq 1) "menu selection 1 invokes the management menu once"
    Assert-True ([string]::Equals($routeState.ManagePath, $expectedManagePath, [StringComparison]::OrdinalIgnoreCase)) "management mock receives the actual packaged script path"
    Assert-True ($routeState.ManageAction -ceq "Menu") "management mock receives the Menu action"
    Assert-True ($routeState.ClientLaunchCalls -eq 1) "menu selection 2 launches a valid portable client exactly once"
    Assert-True ([string]::Equals($routeState.ClientPath, $expectedClientPath, [StringComparison]::OrdinalIgnoreCase)) "client launcher mock receives the packaged portable client path"
    Assert-True ($routeState.InstallerLaunchCalls -eq 1) "explicit menu selection 7 launches a valid installer exactly once"
    Assert-True ([string]::Equals($routeState.InstallerPath, $expectedInstallerPath, [StringComparison]::OrdinalIgnoreCase)) "installer launcher mock receives the actual packaged installer path"
    Assert-True ($routeState.SelectionIndex -eq 4) "menu sequence 1, 2, 7 then 0 reads the exit choice and terminates"

    $noLaunchState = @{
      Selections = @("1", "0")
      SelectionIndex = 0
      ManageCalls = 0
      ManagePath = ""
      ManageAction = ""
      ClientLaunchCalls = 0
      ClientPath = ""
      InstallerLaunchCalls = 0
    }
    $noLaunchInput = {
      $selection = $noLaunchState.Selections[$noLaunchState.SelectionIndex]
      $noLaunchState.SelectionIndex++
      return $selection
    }.GetNewClosure()
    $noLaunchManageInvoker = {
      param($path, $action)
      $noLaunchState.ManageCalls++
      $noLaunchState.ManagePath = [string]$path
      $noLaunchState.ManageAction = [string]$action
      Write-Output "synthetic manage menu result"
    }.GetNewClosure()
    $noLaunchClientLauncher = {
      param($path)
      $noLaunchState.ClientLaunchCalls++
      $noLaunchState.ClientPath = [string]$path
    }.GetNewClosure()
    $noLaunchInstallerLauncher = {
      param($path)
      $noLaunchState.InstallerLaunchCalls++
    }.GetNewClosure()
    & $entryScript -Action Menu -InputProvider $noLaunchInput -ManageInvoker $noLaunchManageInvoker -ClientLauncher $noLaunchClientLauncher -InstallerLauncher $noLaunchInstallerLauncher *> $null
    Assert-True ($noLaunchState.ManageCalls -eq 1) "menu selection 1 still invokes management when the next choice is exit"
    Assert-True ($noLaunchState.SelectionIndex -eq 2) "menu sequence 1 then 0 reads the exit choice and terminates"
    Assert-True ($noLaunchState.ClientLaunchCalls -eq 0) "menu selection 1 followed by exit never starts the client automatically"
    Assert-True ($noLaunchState.InstallerLaunchCalls -eq 0) "menu selection 1 followed by exit never starts the installer automatically"

    Write-SyntheticStarterManifest
    $lanState = @{
      Inputs = @("8", "192.168.10.24", "0")
      InputIndex = 0
      Calls = [System.Collections.Generic.List[object]]::new()
      Events = [System.Collections.Generic.List[string]]::new()
    }
    $lanInput = {
      param($prompt)
      $lanState.InputIndex++
      if ([string]$prompt -like "Enter one RFC1918 IPv4 address*") { $lanState.Events.Add("prompt") }
      return $lanState.Inputs[$lanState.InputIndex - 1]
    }.GetNewClosure()
    $lanHostInvoker = {
      param($path, $arguments)
      $arguments = @($arguments | ForEach-Object { [string]$_ })
      $lanState.Calls.Add([pscustomobject]@{ Path = [string]$path; Arguments = $arguments })
      if ($arguments.Count -eq 1 -and $arguments[0] -ceq "-ListAddresses") {
        $lanState.Events.Add("list")
        return @("Ethernet: 192.168.10.24/24", "Wi-Fi: 172.20.1.7/24")
      }
      $lanState.Events.Add("start")
    }.GetNewClosure()
    $lanOutput = @(& $entryScript -Action Menu -InputProvider $lanInput -LanHostInvoker $lanHostInvoker *>&1 | ForEach-Object { [string]$_ })
    Assert-True ($lanState.Calls.Count -eq 2) "explicit menu selection 8 lists candidate addresses and starts the selected LAN host once"
    Assert-True ($lanState.Calls.Count -ge 2 -and $lanState.Calls[0].Arguments.Count -eq 1 -and $lanState.Calls[0].Arguments[0] -ceq "-ListAddresses") "LAN address discovery occurs before asking for the host address"
    Assert-True (($lanState.Events -join "|") -ceq "list|prompt|start") "LAN flow lists available addresses, prompts, then starts the host in order"
    Assert-True ($lanState.Calls.Count -ge 2 -and ($lanState.Calls[1].Arguments -join "|") -ceq ("-Address|192.168.10.24|-InstallerPath|{0}" -f $expectedInstallerPath)) "LAN host receives the selected listed address and exact bundled installer path"

    $diagnosticsState = @{ Inputs = @("9", "0"); InputIndex = 0; Calls = [System.Collections.Generic.List[object]]::new(); HostCalls = 0 }
    $diagnosticsInput = {
      $diagnosticsState.InputIndex++
      return $diagnosticsState.Inputs[$diagnosticsState.InputIndex - 1]
    }.GetNewClosure()
    $diagnosticsInvoker = {
      param($path, $arguments)
      $diagnosticsState.Calls.Add([pscustomobject]@{
        Path = [string]$path
        Arguments = @($arguments | ForEach-Object { [string]$_ })
      })
      Write-Output "synthetic read-only LAN diagnostic"
    }.GetNewClosure()
    $diagnosticsHostInvoker = {
      param($path, $arguments)
      $diagnosticsState.HostCalls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $diagnosticsInput -LanDiagnosticsInvoker $diagnosticsInvoker -LanHostInvoker $diagnosticsHostInvoker *>&1)
    Assert-True ($diagnosticsState.Calls.Count -eq 1) "explicit menu selection 9 invokes the LAN diagnostics checker once"
    Assert-True ($diagnosticsState.Calls.Count -eq 1 -and [string]::Equals($diagnosticsState.Calls[0].Path, (Get-SyntheticPath "scripts\check-lan-host.ps1"), [StringComparison]::OrdinalIgnoreCase)) "menu option 9 invokes the exact packaged LAN host diagnostics script"
    Assert-True ($diagnosticsState.Calls.Count -eq 1 -and ($diagnosticsState.Calls[0].Arguments -join "|") -ceq "-HttpsPort|8443|-DownloadPort|8090") "menu option 9 checks the starter flow's HTTPS and download ports in read-only mode"
    Assert-True ($diagnosticsState.HostCalls -eq 0) "LAN diagnostics never invokes the LAN host start routine"

    $healthyFollowupState = @{ Inputs = @("9", "Y", "192.168.10.24", "0"); InputIndex = 0; DiagnosticCalls = 0; HostCalls = [System.Collections.Generic.List[object]]::new() }
    $healthyFollowupInput = {
      $healthyFollowupState.InputIndex++
      return $healthyFollowupState.Inputs[$healthyFollowupState.InputIndex - 1]
    }.GetNewClosure()
    $healthyFollowupDiagnostics = {
      param($path, $arguments)
      $healthyFollowupState.DiagnosticCalls++
      return @(
        "LAN host diagnostics (read-only)",
        "HTTPS signaling TCP port: 8443",
        "Optional download TCP port: 8090",
        "HTTPS signaling port 8443: NO LISTENER (service may not be running or may use another port).",
        "This report reflects this computer only; verify actual LAN reachability from a second device."
      )
    }.GetNewClosure()
    $healthyFollowupHost = {
      param($path, $arguments)
      $arguments = @($arguments | ForEach-Object { [string]$_ })
      $healthyFollowupState.HostCalls.Add([pscustomobject]@{ Path = [string]$path; Arguments = $arguments })
      if ($arguments.Count -eq 1 -and $arguments[0] -ceq "-ListAddresses") { return @("Ethernet: 192.168.10.24/24") }
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $healthyFollowupInput -LanDiagnosticsInvoker $healthyFollowupDiagnostics -LanHostInvoker $healthyFollowupHost *>&1)
    Assert-True ($healthyFollowupState.DiagnosticCalls -eq 1) "successful complete LAN diagnostics produce one explicit follow-up"
    Assert-True ($healthyFollowupState.HostCalls.Count -eq 2 -and $healthyFollowupState.HostCalls[1].Arguments -join "|" -eq ("-Address|192.168.10.24|-InstallerPath|{0}" -f $expectedInstallerPath)) "only an explicit yes after diagnostics starts the host with the chosen address and checked installer"

    $warningFollowupState = @{ Inputs = @("9", "Y", "0"); InputIndex = 0; HostCalls = 0 }
    $warningFollowupInput = {
      $warningFollowupState.InputIndex++
      return $warningFollowupState.Inputs[$warningFollowupState.InputIndex - 1]
    }.GetNewClosure()
    $warningFollowupDiagnostics = {
      param($path, $arguments)
      return @("HTTPS signaling port 8443: NO LISTENER", "WARNING: selected interface is Public.", "This report reflects this computer only; verify actual LAN reachability from a second device.")
    }.GetNewClosure()
    $warningFollowupHost = {
      param($path, $arguments)
      $warningFollowupState.HostCalls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $warningFollowupInput -LanDiagnosticsInvoker $warningFollowupDiagnostics -LanHostInvoker $warningFollowupHost *>&1)
    Assert-True ($warningFollowupState.HostCalls -eq 0) "warning diagnostics never starts the LAN host even when input includes yes"

    $declinedFollowupState = @{ Inputs = @("9", "N", "0"); InputIndex = 0; HostCalls = 0 }
    $declinedFollowupInput = {
      $declinedFollowupState.InputIndex++
      return $declinedFollowupState.Inputs[$declinedFollowupState.InputIndex - 1]
    }.GetNewClosure()
    $declinedFollowupDiagnostics = {
      param($path, $arguments)
      return @("LAN host diagnostics (read-only)", "This report reflects this computer only; verify actual LAN reachability from a second device.")
    }.GetNewClosure()
    $declinedFollowupHost = {
      param($path, $arguments)
      $declinedFollowupState.HostCalls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $declinedFollowupInput -LanDiagnosticsInvoker $declinedFollowupDiagnostics -LanHostInvoker $declinedFollowupHost *>&1)
    Assert-True ($declinedFollowupState.HostCalls -eq 0) "declining the diagnostics follow-up leaves the LAN host stopped"

    $downloadInstallerName = "RemoteAssist_0.15.1-alpha_x64-setup.exe"
    $downloadInstallerHash = "a" * 64
    $downloadCertificateHash = "b" * 64
    $downloadOutputDirectory = Join-Path (Get-Location).Path "RemoteAssist-LAN-download"
    $downloadState = @{
      Inputs = @("10", "192.168.10.24", "8090", "", $downloadInstallerHash, $downloadCertificateHash, "", "0")
      InputIndex = 0
      Calls = [System.Collections.Generic.List[object]]::new()
    }
    $downloadInput = {
      $downloadState.InputIndex++
      return $downloadState.Inputs[$downloadState.InputIndex - 1]
    }.GetNewClosure()
    $downloadInvoker = {
      param($path, $arguments)
      $downloadState.Calls.Add([pscustomobject]@{
        Path = [string]$path
        Arguments = @($arguments | ForEach-Object { [string]$_ })
      })
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $downloadInput -LanDownloadInvoker $downloadInvoker *>&1)
    Assert-True ($downloadState.Calls.Count -eq 1) "explicit menu selection 10 invokes the LAN download helper once"
    Assert-True ($downloadState.Calls.Count -eq 1 -and [string]::Equals($downloadState.Calls[0].Path, (Get-SyntheticPath "scripts\download-lan-client.ps1"), [StringComparison]::OrdinalIgnoreCase)) "LAN download invokes the exact packaged helper"
    $expectedDownloadArguments = @(
      "-DownloadUrl", "http://192.168.10.24:8090/",
      "-InstallerName", $downloadInstallerName,
      "-InstallerSha256", $downloadInstallerHash,
      "-CertificateName", "ca.cert.cer",
      "-CertificateSha256", $downloadCertificateHash,
      "-OutputDirectory", $downloadOutputDirectory
    )
    Assert-True ($downloadState.Calls.Count -eq 1 -and ($downloadState.Calls[0].Arguments -join "|") -ceq ($expectedDownloadArguments -join "|")) "download helper receives the selected private host, versioned installer, independent hashes, public CA name, and output directory"

    $invalidDownloadAddressState = @{ Inputs = @("10", "203.0.113.7", "0"); InputIndex = 0; Calls = 0 }
    $invalidDownloadAddressInput = {
      $invalidDownloadAddressState.InputIndex++
      return $invalidDownloadAddressState.Inputs[$invalidDownloadAddressState.InputIndex - 1]
    }.GetNewClosure()
    $invalidDownloadAddressInvoker = {
      param($path, $arguments)
      $invalidDownloadAddressState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $invalidDownloadAddressInput -LanDownloadInvoker $invalidDownloadAddressInvoker *>&1)
    Assert-True ($invalidDownloadAddressState.Calls -eq 0) "a public or non-RFC1918 address is rejected before downloading"

    $invalidDownloadHashState = @{ Inputs = @("10", "192.168.10.24", "8090", $downloadInstallerName, "not-a-sha256", "0"); InputIndex = 0; Calls = 0 }
    $invalidDownloadHashInput = {
      $invalidDownloadHashState.InputIndex++
      return $invalidDownloadHashState.Inputs[$invalidDownloadHashState.InputIndex - 1]
    }.GetNewClosure()
    $invalidDownloadHashInvoker = {
      param($path, $arguments)
      $invalidDownloadHashState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $invalidDownloadHashInput -LanDownloadInvoker $invalidDownloadHashInvoker *>&1)
    Assert-True ($invalidDownloadHashState.Calls -eq 0) "a malformed independently supplied SHA-256 is rejected before downloading"

    $exitDownloadState = @{ Inputs = @("0"); InputIndex = 0; Calls = 0 }
    $exitDownloadInput = {
      $exitDownloadState.InputIndex++
      return $exitDownloadState.Inputs[$exitDownloadState.InputIndex - 1]
    }.GetNewClosure()
    $exitDownloadInvoker = {
      param($path, $arguments)
      $exitDownloadState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $exitDownloadInput -LanDownloadInvoker $exitDownloadInvoker *>&1)
    Assert-True ($exitDownloadState.Calls -eq 0) "ordinary menu exit never invokes the LAN download helper"

    $syntheticCaPath = Write-SyntheticFile "client\ca.cert.cer" "synthetic public CA certificate`n"
    $expectedCaHash = "c" * 64
    $trustCheckState = @{
      Inputs = @("11", $syntheticCaPath, $expectedCaHash, "0")
      InputIndex = 0
      Calls = [System.Collections.Generic.List[object]]::new()
    }
    $trustCheckInput = {
      $trustCheckState.InputIndex++
      return $trustCheckState.Inputs[$trustCheckState.InputIndex - 1]
    }.GetNewClosure()
    $trustCheckInvoker = {
      param($path, $arguments)
      $trustCheckState.Calls.Add([pscustomobject]@{
        Path = [string]$path
        Arguments = @($arguments | ForEach-Object { [string]$_ })
      })
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $trustCheckInput -LanCaTrustCheckInvoker $trustCheckInvoker *>&1)
    Assert-True ($trustCheckState.Calls.Count -eq 1) "explicit menu selection 11 invokes the read-only LAN CA trust checker once"
    Assert-True ($trustCheckState.Calls.Count -eq 1 -and [string]::Equals($trustCheckState.Calls[0].Path, (Get-SyntheticPath "scripts\check-lan-client-trust.ps1"), [StringComparison]::OrdinalIgnoreCase)) "CA trust check invokes the exact packaged helper"
    $expectedTrustCheckArguments = @("-CertificatePath", $syntheticCaPath, "-ExpectedSha256", $expectedCaHash)
    Assert-True ($trustCheckState.Calls.Count -eq 1 -and ($trustCheckState.Calls[0].Arguments -join "|") -ceq ($expectedTrustCheckArguments -join "|")) "CA trust helper receives the selected certificate and independent SHA-256 without apply or mutation flags"

    $invalidTrustHashState = @{ Inputs = @("11", $syntheticCaPath, "not-a-sha256", "0"); InputIndex = 0; Calls = 0 }
    $invalidTrustHashInput = {
      $invalidTrustHashState.InputIndex++
      return $invalidTrustHashState.Inputs[$invalidTrustHashState.InputIndex - 1]
    }.GetNewClosure()
    $invalidTrustHashInvoker = {
      param($path, $arguments)
      $invalidTrustHashState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $invalidTrustHashInput -LanCaTrustCheckInvoker $invalidTrustHashInvoker *>&1)
    Assert-True ($invalidTrustHashState.Calls -eq 0) "malformed CA SHA-256 is rejected before running the trust checker"

    $exitTrustCheckState = @{ Inputs = @("0"); InputIndex = 0; Calls = 0 }
    $exitTrustCheckInput = {
      $exitTrustCheckState.InputIndex++
      return $exitTrustCheckState.Inputs[$exitTrustCheckState.InputIndex - 1]
    }.GetNewClosure()
    $exitTrustCheckInvoker = {
      param($path, $arguments)
      $exitTrustCheckState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $exitTrustCheckInput -LanCaTrustCheckInvoker $exitTrustCheckInvoker *>&1)
    Assert-True ($exitTrustCheckState.Calls -eq 0) "ordinary menu exit never invokes the CA trust checker"

    $peerNoDownloadState = @{
      Inputs = @("12", "192.168.10.24", "", "", "0")
      InputIndex = 0
      Calls = [System.Collections.Generic.List[object]]::new()
    }
    $peerNoDownloadInput = {
      $peerNoDownloadState.InputIndex++
      return $peerNoDownloadState.Inputs[$peerNoDownloadState.InputIndex - 1]
    }.GetNewClosure()
    $peerNoDownloadInvoker = {
      param($path, $arguments)
      $peerNoDownloadState.Calls.Add([pscustomobject]@{
        Path = [string]$path
        Arguments = @($arguments | ForEach-Object { [string]$_ })
        InputIndexAtCall = $peerNoDownloadState.InputIndex
      })
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $peerNoDownloadInput -LanPeerCheckInvoker $peerNoDownloadInvoker *>&1)
    Assert-True ($peerNoDownloadState.Calls.Count -eq 1) "explicit menu selection 12 invokes the LAN peer preflight once"
    Assert-True ($peerNoDownloadState.Calls.Count -eq 1 -and [string]::Equals($peerNoDownloadState.Calls[0].Path, (Get-SyntheticPath "scripts\check-lan-peer.ps1"), [StringComparison]::OrdinalIgnoreCase)) "LAN peer preflight invokes the exact packaged helper"
    $expectedPeerNoDownloadArguments = @("-ServerUrl", "https://192.168.10.24:8443/", "-TimeoutSeconds", "30")
    Assert-True ($peerNoDownloadState.Calls.Count -eq 1 -and ($peerNoDownloadState.Calls[0].Arguments -join "|") -ceq ($expectedPeerNoDownloadArguments -join "|")) "blank HTTPS, download and timeout inputs use default HTTPS 8443 and timeout 30 while omitting the optional download URL"
    Assert-True ($peerNoDownloadState.Calls.Count -eq 1 -and $peerNoDownloadState.Calls[0].InputIndexAtCall -eq 4) "peer preflight runs only after explicit menu choice, host and both port prompts"

    $peerWithDownloadState = @{
      Inputs = @("12", "10.20.30.40", "", "8090", "0")
      InputIndex = 0
      Calls = [System.Collections.Generic.List[object]]::new()
    }
    $peerWithDownloadInput = {
      $peerWithDownloadState.InputIndex++
      return $peerWithDownloadState.Inputs[$peerWithDownloadState.InputIndex - 1]
    }.GetNewClosure()
    $peerWithDownloadInvoker = {
      param($path, $arguments)
      $peerWithDownloadState.Calls.Add([pscustomobject]@{
        Path = [string]$path
        Arguments = @($arguments | ForEach-Object { [string]$_ })
        InputIndexAtCall = $peerWithDownloadState.InputIndex
      })
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $peerWithDownloadInput -LanPeerCheckInvoker $peerWithDownloadInvoker *>&1)
    Assert-True ($peerWithDownloadState.Calls.Count -eq 1) "explicit menu selection 12 with a download port invokes the LAN peer preflight once"
    $expectedPeerWithDownloadArguments = @("-ServerUrl", "https://10.20.30.40:8443/", "-TimeoutSeconds", "30", "-DownloadUrl", "http://10.20.30.40:8090/")
    Assert-True ($peerWithDownloadState.Calls.Count -eq 1 -and ($peerWithDownloadState.Calls[0].Arguments -join "|") -ceq ($expectedPeerWithDownloadArguments -join "|")) "peer preflight receives exact HTTPS and optional HTTP download URLs for the selected private host"
    Assert-True ($peerWithDownloadState.Calls.Count -eq 1 -and $peerWithDownloadState.Calls[0].InputIndexAtCall -eq 4) "peer preflight waits for explicit choice and all selected address and port inputs"

    $publicPeerState = @{ Inputs = @("12", "203.0.113.7", "", "", "0"); InputIndex = 0; Calls = 0 }
    $publicPeerInput = {
      $publicPeerState.InputIndex++
      return $publicPeerState.Inputs[$publicPeerState.InputIndex - 1]
    }.GetNewClosure()
    $publicPeerInvoker = {
      param($path, $arguments)
      $publicPeerState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $publicPeerInput -LanPeerCheckInvoker $publicPeerInvoker *>&1)
    Assert-True ($publicPeerState.Calls -eq 0) "public IPv4 address is rejected before invoking the LAN peer helper"

    $malformedPeerPortState = @{ Inputs = @("12", "192.168.10.24", "08x", "", "0"); InputIndex = 0; Calls = 0 }
    $malformedPeerPortInput = {
      $malformedPeerPortState.InputIndex++
      return $malformedPeerPortState.Inputs[$malformedPeerPortState.InputIndex - 1]
    }.GetNewClosure()
    $malformedPeerPortInvoker = {
      param($path, $arguments)
      $malformedPeerPortState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $malformedPeerPortInput -LanPeerCheckInvoker $malformedPeerPortInvoker *>&1)
    Assert-True ($malformedPeerPortState.Calls -eq 0) "malformed HTTPS port is rejected before invoking the LAN peer helper"

    $invalidDownloadPeerPortState = @{ Inputs = @("12", "192.168.10.24", "", "80", "0"); InputIndex = 0; Calls = 0 }
    $invalidDownloadPeerPortInput = {
      $invalidDownloadPeerPortState.InputIndex++
      return $invalidDownloadPeerPortState.Inputs[$invalidDownloadPeerPortState.InputIndex - 1]
    }.GetNewClosure()
    $invalidDownloadPeerPortInvoker = {
      param($path, $arguments)
      $invalidDownloadPeerPortState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $invalidDownloadPeerPortInput -LanPeerCheckInvoker $invalidDownloadPeerPortInvoker *>&1)
    Assert-True ($invalidDownloadPeerPortState.Calls -eq 0) "out-of-range optional download port is rejected before invoking the LAN peer helper"

    $exitPeerState = @{ Inputs = @("0"); InputIndex = 0; Calls = 0 }
    $exitPeerInput = {
      $exitPeerState.InputIndex++
      return $exitPeerState.Inputs[$exitPeerState.InputIndex - 1]
    }.GetNewClosure()
    $exitPeerInvoker = {
      param($path, $arguments)
      $exitPeerState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $exitPeerInput -LanPeerCheckInvoker $exitPeerInvoker *>&1)
    Assert-True ($exitPeerState.Calls -eq 0) "ordinary menu exit never invokes the LAN peer helper"

    $downloadedInstallerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $installerVerifyState = @{
      Inputs = @("13", $expectedInstallerPath, $downloadedInstallerHash, "RUN", "0")
      InputIndex = 0
      Calls = [System.Collections.Generic.List[object]]::new()
    }
    $installerVerifyInput = {
      param($prompt)
      $installerVerifyState.InputIndex++
      return $installerVerifyState.Inputs[$installerVerifyState.InputIndex - 1]
    }.GetNewClosure()
    $installerVerifyInvoker = {
      param($path)
      $installerVerifyState.Calls.Add([pscustomobject]@{
        Path = [string]$path
        Arguments = @($args | ForEach-Object { [string]$_ })
      })
    }.GetNewClosure()
    $installerVerifyOutput = @(& $entryScript -Action Menu -InputProvider $installerVerifyInput -LanDownloadedInstallerInvoker $installerVerifyInvoker *>&1 | ForEach-Object { [string]$_ })
    Assert-True ($installerVerifyState.Calls.Count -eq 1) "menu option 13 launches the installer only after a matching SHA-256 and explicit RUN"
    Assert-True ($installerVerifyState.Calls.Count -eq 1 -and [string]::Equals($installerVerifyState.Calls[0].Path, $expectedInstallerPath, [StringComparison]::OrdinalIgnoreCase)) "installer verification invoker receives the exact verified downloaded installer path"
    Assert-True ($installerVerifyState.Calls.Count -eq 1 -and $installerVerifyState.Calls[0].Arguments.Count -eq 0) "installer verification never passes silent-install or trust-changing arguments"
    Assert-True (($installerVerifyOutput -join "`n") -match "Installer SHA-256 matched:") "matching installer SHA-256 is explicitly shown before the RUN confirmation"

    $mismatchedInstallerState = @{ Inputs = @("13", $expectedInstallerPath, ("0" * 64), "0"); InputIndex = 0; Calls = 0 }
    $mismatchedInstallerInput = {
      param($prompt)
      $mismatchedInstallerState.InputIndex++
      return $mismatchedInstallerState.Inputs[$mismatchedInstallerState.InputIndex - 1]
    }.GetNewClosure()
    $mismatchedInstallerInvoker = {
      param($path, $arguments)
      $mismatchedInstallerState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $mismatchedInstallerInput -LanDownloadedInstallerInvoker $mismatchedInstallerInvoker *>&1)
    Assert-True ($mismatchedInstallerState.Calls -eq 0) "mismatched installer SHA-256 never invokes the installer"

    $wrongVersionInstallerPath = Join-Path $tempRoot "RemoteAssist_0.15.0-alpha_x64-setup.exe"
    [System.IO.File]::WriteAllText($wrongVersionInstallerPath, "synthetic wrong-version installer payload`n", [System.Text.UTF8Encoding]::new($false))
    $wrongVersionInstallerState = @{ Inputs = @("13", $wrongVersionInstallerPath, (Get-FileHash -LiteralPath $wrongVersionInstallerPath -Algorithm SHA256).Hash, "0"); InputIndex = 0; Calls = 0 }
    $wrongVersionInstallerInput = {
      param($prompt)
      $wrongVersionInstallerState.InputIndex++
      return $wrongVersionInstallerState.Inputs[$wrongVersionInstallerState.InputIndex - 1]
    }.GetNewClosure()
    $wrongVersionInstallerInvoker = {
      param($path, $arguments)
      $wrongVersionInstallerState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $wrongVersionInstallerInput -LanDownloadedInstallerInvoker $wrongVersionInstallerInvoker *>&1)
    Assert-True ($wrongVersionInstallerState.Calls -eq 0) "installer from a different package version is rejected before launch"

    $cancelInstallerState = @{ Inputs = @("13", "", "0"); InputIndex = 0; Calls = 0 }
    $cancelInstallerInput = {
      param($prompt)
      $cancelInstallerState.InputIndex++
      return $cancelInstallerState.Inputs[$cancelInstallerState.InputIndex - 1]
    }.GetNewClosure()
    $cancelInstallerInvoker = {
      param($path, $arguments)
      $cancelInstallerState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $cancelInstallerInput -LanDownloadedInstallerInvoker $cancelInstallerInvoker *>&1)
    Assert-True ($cancelInstallerState.Calls -eq 0) "blank installer path cancels verification without launching"

    $exitInstallerState = @{ Inputs = @("0"); InputIndex = 0; Calls = 0 }
    $exitInstallerInput = {
      param($prompt)
      $exitInstallerState.InputIndex++
      return $exitInstallerState.Inputs[$exitInstallerState.InputIndex - 1]
    }.GetNewClosure()
    $exitInstallerInvoker = {
      param($path, $arguments)
      $exitInstallerState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $exitInstallerInput -LanDownloadedInstallerInvoker $exitInstallerInvoker *>&1)
    Assert-True ($exitInstallerState.Calls -eq 0) "ordinary menu exit never invokes downloaded-installer verification"

    $invalidLanState = @{ Inputs = @("8", "203.0.113.9", "0"); InputIndex = 0; Calls = [System.Collections.Generic.List[object]]::new() }
    $invalidLanInput = {
      param($prompt)
      $invalidLanState.InputIndex++
      return $invalidLanState.Inputs[$invalidLanState.InputIndex - 1]
    }.GetNewClosure()
    $invalidLanInvoker = {
      param($path, $arguments)
      $arguments = @($arguments | ForEach-Object { [string]$_ })
      $invalidLanState.Calls.Add([pscustomobject]@{ Path = [string]$path; Arguments = $arguments })
      if ($arguments.Count -eq 1 -and $arguments[0] -ceq "-ListAddresses") { return @("Ethernet: 192.168.10.24/24") }
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $invalidLanInput -LanHostInvoker $invalidLanInvoker *>&1)
    Assert-True ($invalidLanState.Calls.Count -eq 1) "an address not present in the listed private addresses never starts the LAN host"

    $exitLanState = @{ Inputs = @("0"); InputIndex = 0; Calls = [System.Collections.Generic.List[object]]::new() }
    $exitLanInput = {
      param($prompt)
      $exitLanState.InputIndex++
      return $exitLanState.Inputs[$exitLanState.InputIndex - 1]
    }.GetNewClosure()
    $exitLanInvoker = {
      param($path)
      $exitLanState.Calls.Add([string]$path)
    }.GetNewClosure()
    $exitDiagnosticsState = @{ Calls = 0 }
    $exitDiagnosticsInvoker = {
      param($path, $arguments)
      $exitDiagnosticsState.Calls++
    }.GetNewClosure()
    [void](& $entryScript -Action Menu -InputProvider $exitLanInput -LanHostInvoker $exitLanInvoker -LanDiagnosticsInvoker $exitDiagnosticsInvoker *>&1)
    Assert-True ($exitLanState.Calls.Count -eq 0) "ordinary menu exit never queries or starts the LAN host"
    Assert-True ($exitDiagnosticsState.Calls -eq 0) "ordinary menu exit never runs LAN diagnostics"

    $installerSidecarPath = "$installerPath.sha256"
    Remove-Item -LiteralPath $installerSidecarPath -Force
    $invalidInstallState = @{ Selections = @("7", "0"); SelectionIndex = 0; InstallerLaunchCalls = 0 }
    $invalidInstallInput = {
      $selection = $invalidInstallState.Selections[$invalidInstallState.SelectionIndex]
      $invalidInstallState.SelectionIndex++
      return $selection
    }.GetNewClosure()
    $invalidInstallLauncher = {
      param($path)
      $invalidInstallState.InstallerLaunchCalls++
    }.GetNewClosure()
    $missingSidecarOutput = @(& $entryScript -Action Menu -InputProvider $invalidInstallInput -InstallerLauncher $invalidInstallLauncher *>&1 | ForEach-Object { [string]$_ }) -join "`n"
    Assert-True ($missingSidecarOutput -match 'Windows installer integrity check failed \(sidecar_missing\)') "installer with a missing SHA-256 sidecar is rejected"
    Assert-True ($invalidInstallState.InstallerLaunchCalls -eq 0) "missing installer sidecar never invokes the launcher mock"
    Assert-True ($invalidInstallState.SelectionIndex -eq 2) "menu remains available after missing installer sidecar and accepts exit"

    [System.IO.File]::WriteAllText($installerSidecarPath, ("0" * 64) + "  $installerName`n", [System.Text.UTF8Encoding]::new($false))
    $invalidInstallState.SelectionIndex = 0
    $mismatchedSidecarOutput = @(& $entryScript -Action Menu -InputProvider $invalidInstallInput -InstallerLauncher $invalidInstallLauncher *>&1 | ForEach-Object { [string]$_ }) -join "`n"
    Assert-True ($mismatchedSidecarOutput -match 'Windows installer integrity check failed \(hash_mismatch\)') "installer with an incorrect SHA-256 sidecar is rejected"
    Assert-True ($invalidInstallState.InstallerLaunchCalls -eq 0) "incorrect installer hash never invokes the launcher mock"
    Assert-True ($invalidInstallState.SelectionIndex -eq 2) "menu remains available after installer hash mismatch and accepts exit"

    Write-Host "Windows starter menu routing assertions passed: $assertionCount; failed: $($failedAssertions.Count)"
    if ($failedAssertions.Count -gt 0) {
      throw ("Windows starter menu routing fixture found {0} failed assertion(s): {1}" -f $failedAssertions.Count, ($failedAssertions -join "; "))
    }
    return
  }

  New-Item -ItemType Directory -Path $tempRoot -ErrorAction Stop | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $repoRoot "scripts") -Force | Out-Null
  Copy-Item -LiteralPath $sourcePackager -Destination (Join-Path $repoRoot "scripts\package-self-hosted-bundle.ps1") -Force

  foreach ($relativePath in @(
    "README.md", "README.zh-CN.md", "LICENSE", "LICENSES.md",
    "docs\self-hosted-bundle-quickstart.md", "docs\public-server-deployment.md", "docs\database.md",
    "docs\third-party-components.csv", "docs\third-party-licenses\MPL-2.0.txt",
    "deploy\docker-compose.yml", "deploy\.env.example", "deploy\caddy\Caddyfile",
    "deploy\coturn\turnserver.conf.template", "deploy\postgres\10-remoteassist-roles.sh",
    "scripts\new-self-hosted-env.ps1", "scripts\verify-deploy-config.ps1", "scripts\postgres-maintenance.ps1",
    "scripts\self-hosted-health.ps1", "scripts\self-hosted-health-endpoint.ps1", "scripts\self-hosted-health-endpoint-worker.ps1",
    "scripts\postgres-role-preflight.ps1", "scripts\manage-self-hosted.ps1", "scripts\provision-admin.ps1", "scripts\start-self-hosted.ps1",
    "scripts\start-selected-self-hosted.ps1", "scripts\restart-self-hosted.ps1", "scripts\status-self-hosted.ps1",
    "scripts\report-self-hosted-resources.ps1", "scripts\check-public-server-dns.ps1", "scripts\compare-deploy-env.ps1",
    "scripts\check-self-hosted-image-drift.ps1", "scripts\check-self-hosted-storage.ps1", "scripts\check-postgres-backup-freshness.ps1",
    "scripts\logs-self-hosted.ps1", "scripts\stop-self-hosted.ps1", "scripts\backup-postgres.ps1",
    "scripts\verify-postgres-backup.ps1", "scripts\restore-postgres.ps1", "scripts\reconcile-postgres-roles.ps1", "scripts\upgrade-postgres-roles.ps1",
    "scripts\upgrade-self-hosted.ps1"
  )) {
    [void](Write-SyntheticFile $relativePath "synthetic fixture: $relativePath`n")
  }
  foreach ($relativePath in $windowsLanAssets) {
    [void](Write-SyntheticFile $relativePath "synthetic fixture: $relativePath`n")
  }

  foreach ($serverRelativePath in @(
    "server\Dockerfile", "server\go.mod", "server\go.sum", "server\cmd\signaling\main.go",
    "server\internal\database\migrations\001_synthetic.sql", "server\third_party\libpq\go.mod",
    "server\third_party\libpq\README.md", "server\third_party\libpq\LICENSE.md",
    "server\third_party\libpq-provenance\Apache-2.0.txt", "server\internal\secret_test.go"
  )) {
    [void](Write-SyntheticFile $serverRelativePath "synthetic server input: $serverRelativePath`n")
  }
  [void](Write-SyntheticFile "server\internal\database\migrations\local.dump" "must not enter bundle")
  [void](Write-SyntheticFile ".local\lan-certs\synthetic\server.key.pem" "private synthetic LAN signing key must not enter bundle")
  [void](Write-SyntheticFile "scripts\lan-certs\ca.key.pem" "private synthetic CA key must not enter bundle")
  [System.IO.File]::WriteAllText((Get-SyntheticPath "src-tauri\tauri.conf.json"), '{"version":"0.15.1-alpha"}', [System.Text.UTF8Encoding]::new($false))

  if (!(Test-Path -LiteralPath $sourceEntry -PathType Leaf) -or !(Test-Path -LiteralPath $sourceCmd -PathType Leaf) -or !(Test-Path -LiteralPath $sourceGuide -PathType Leaf)) {
    throw "Windows starter entry or first-run guide is not available yet; refusing to test a placeholder implementation."
  }
  Copy-Item -LiteralPath $sourceEntry -Destination (Get-SyntheticPath "scripts\start-windows-kit.ps1") -Force
  Copy-Item -LiteralPath $sourceCmd -Destination (Get-SyntheticPath "scripts\Start-RemoteAssist.cmd") -Force
  Copy-Item -LiteralPath $sourceGuide -Destination (Get-SyntheticPath "docs\windows-first-run.zh-CN.txt") -Force

  $clientPath = Write-SyntheticFile "src-tauri\target\release\remoteassist.exe" "not an executable; synthetic package fixture`n"
  $installerPath = Write-SyntheticFile "src-tauri\target\release\bundle\nsis\RemoteAssist_0.15.1-alpha_x64-setup.exe" "not an installer; synthetic package fixture`n"
  Write-ClientSidecar $clientPath
  Write-ClientSidecar $installerPath

  & (Join-Path $repoRoot "scripts\package-self-hosted-bundle.ps1") -IncludeWindowsClient -OutputPath $outputZip | Out-Null
  Assert-True (Test-Path -LiteralPath $outputZip -PathType Leaf) "combined packager creates the requested ZIP"
  Assert-True (Test-Path -LiteralPath $sidecarPath -PathType Leaf) "combined package writes the adjacent SHA-256 record"

  $checksumRecord = [System.IO.File]::ReadAllText($sidecarPath).Trim()
  $checksumMatch = [regex]::Match($checksumRecord, '\A(?<hash>[0-9a-fA-F]{64})  (?<file>[^\s]+)\z')
  $actualZipHash = (Get-FileHash -LiteralPath $outputZip -Algorithm SHA256).Hash
  Assert-True ($checksumMatch.Success -and $checksumMatch.Groups["hash"].Value -ieq $actualZipHash) "outer checksum matches the generated ZIP"
  Assert-True ($checksumMatch.Groups["file"].Value -ceq [System.IO.Path]::GetFileName($outputZip)) "outer checksum names the generated ZIP"
  $script:baselineZipHash = $actualZipHash
  $script:baselineSidecar = [System.IO.File]::ReadAllText($sidecarPath)

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($outputZip)
  try {
    $starterGuide = Get-ZipEntryText $archive "START-HERE.txt"
    $firstRunGuide = Get-ZipEntryText $archive "docs/windows-first-run.zh-CN.txt"
    $entries = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $archive.Entries) { [void]$entries.Add($entry.FullName.Replace('\', '/')) }
    foreach ($requiredEntry in @(
      "Start-RemoteAssist.cmd", "START-HERE.txt", "SERVER-GUIDE.md", "scripts/start-windows-kit.ps1",
      "PACKAGE-MANIFEST.json",
      "client/remoteassist.exe", "client/remoteassist.exe.sha256",
      "client/RemoteAssist_0.15.1-alpha_x64-setup.exe", "client/RemoteAssist_0.15.1-alpha_x64-setup.exe.sha256",
      "deploy/.env.example", "deploy/docker-compose.yml", "server/Dockerfile", "server/cmd/signaling/main.go",
      "scripts/reconcile-postgres-roles.ps1"
    )) {
      Assert-True $entries.Contains($requiredEntry) "combined archive contains $requiredEntry"
    }
    foreach ($relativePath in $windowsLanAssets) {
      $archivePath = $relativePath -replace '\\', '/'
      Assert-True $entries.Contains($archivePath) "combined archive contains LAN workflow asset $archivePath"
    }
    Assert-True ($starterGuide.Contains("已过期但尚未使用的码，可直接在本页选择") -and $starterGuide.Contains("重新生成操控码")) "START-HERE guides direct renewal of an expired unused code"
    Assert-True ($starterGuide.Contains("已使用的码不可复用，结束当前协助后再生成新码。")) "START-HERE requires ending used-code assistance before creating a new code"
    Assert-True (
      $starterGuide.Contains('```powershell') -and
      $starterGuide.Contains('$sidecarMatch = [regex]::Match($sidecarText,') -and
      $starterGuide.Contains("[System.IO.Path]::GetFileName(`$zipPath)") -and
      $starterGuide.Contains('(Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash') -and
      $starterGuide.Contains('[string]::Equals($actualHash, $sidecarMatch.Groups[''hash''].Value, [System.StringComparison]::OrdinalIgnoreCase)') -and
      $starterGuide.Contains("throw 'ZIP SHA-256 does not match its sidecar; do not extract or run it.'")
    ) "combined START-HERE contains a copyable sidecar parser, basename check, computed hash comparison, and mismatch failure"
    Assert-True ($starterGuide.Contains("独立可信渠道") -and $starterGuide.Contains("不能证明包来自谁")) "combined START-HERE requires an independent trusted channel to establish publisher identity"
    Assert-True ($firstRunGuide.Contains("校验通过后再完整解压 ZIP") -and $firstRunGuide.Contains('选择 4 核验包内 `PACKAGE-MANIFEST.json`')) "first-run guide requires ZIP validation before extraction and package manifest Check after extraction"
    Assert-True (
      $firstRunGuide.Contains('操控码加入提示登录状态失效（HTTP 401，自动刷新并重试后仍失败）') -and
      $firstRunGuide.Contains('登录成功后回到“远程协助”') -and
      $firstRunGuide.Contains('取消登录也不会重试旧码') -and
      !$firstRunGuide.Contains('一次性操控码流程不提供此按钮')
    ) "packaged first-run guide documents explicit one-time-code reauthentication and manual new-code recovery"
    Assert-True (!$entries.Contains("START-HERE.md")) "combined archive names the service-only guide SERVER-GUIDE.md"
    Assert-True (!$entries.Contains("server/internal/secret_test.go")) "combined archive excludes synthetic test source"
    Assert-True (!$entries.Contains("server/internal/database/migrations/local.dump")) "combined archive excludes synthetic local dump"
    Assert-True (@($archive.Entries | Where-Object {
      $_.FullName -match '(^|/)\.local(/|$)' -or
      $_.FullName -match '(^|/)lan-certs(/|$)' -or
      $_.FullName -match '(^|/)[^/]*(?:\.key|private)[^/]*$'
    }).Count -eq 0) "combined archive excludes local LAN output and private certificate keys"

    $packageManifest = Get-ZipEntryText $archive "PACKAGE-MANIFEST.json"
    try {
      $manifestObject = $packageManifest | ConvertFrom-Json
    } catch {
      throw "The Windows starter package manifest is not valid JSON: $($_.Exception.Message)"
    }
    Assert-True ([int]$manifestObject.manifestVersion -eq 1) "combined manifest uses version 1"
    Assert-True ([string]$manifestObject.packageKind -ceq "windows-starter") "combined manifest identifies a Windows starter package"
    Assert-True ([string]$manifestObject.applicationVersion -ceq "0.15.1-alpha") "combined manifest exposes the packaged Tauri version for version-matched installer use"
    Assert-True (@($manifestObject.clientArtifacts).Count -eq 2) "combined manifest records portable and installer artifacts"
    Assert-True (@($manifestObject.clientArtifacts | Where-Object { [string]$_.kind -ceq "portable" }).Count -eq 1) "combined manifest records one portable artifact"
    Assert-True (@($manifestObject.clientArtifacts | Where-Object { [string]$_.kind -ceq "installer" }).Count -eq 1) "combined manifest records one installer artifact"
    foreach ($baselinePath in @(
      "scripts/manage-self-hosted.ps1",
      "scripts/start-self-hosted.ps1",
      "scripts/status-self-hosted.ps1",
      "scripts/reconcile-postgres-roles.ps1",
      "deploy/docker-compose.yml",
      "SERVER-GUIDE.md"
    )) {
      Assert-True (@($manifestObject.serviceBaseline | Where-Object { [string]$_.path -ceq $baselinePath }).Count -eq 1) "combined manifest records baseline $baselinePath"
    }
    foreach ($relativePath in $windowsLanAssets) {
      $baselinePath = $relativePath -replace '\\', '/'
      Assert-True (@($manifestObject.serviceBaseline | Where-Object { [string]$_.path -ceq $baselinePath }).Count -eq 1) "combined manifest records baseline $baselinePath"
    }
    Assert-True ([string]$manifestObject.integrity.signatureStatus -ceq "unsigned" -and [bool]$manifestObject.integrity.identityEstablished -eq $false) "combined manifest states the unsigned integrity boundary"

    foreach ($clientEntry in @(
      "client/remoteassist.exe",
      "client/RemoteAssist_0.15.1-alpha_x64-setup.exe"
    )) {
      $manifest = Get-ZipEntryText $archive "$clientEntry.sha256"
      $manifestMatch = [regex]::Match($manifest.Trim(), '\A(?<hash>[0-9a-fA-F]{64})  (?<name>[^\s]+)\z')
      Assert-True ($manifestMatch.Success -and $manifestMatch.Groups["name"].Value -ceq [System.IO.Path]::GetFileName($clientEntry)) "$clientEntry sidecar uses the package basename"
      $entryStream = $archive.GetEntry($clientEntry).Open()
      try {
        $memory = [System.IO.MemoryStream]::new()
        try {
          $entryStream.CopyTo($memory)
          $entryHash = [System.Security.Cryptography.SHA256]::Create()
          try { $actualClientHash = [System.BitConverter]::ToString($entryHash.ComputeHash($memory.ToArray())).Replace('-', '') } finally { $entryHash.Dispose() }
        } finally { $memory.Dispose() }
      } finally { $entryStream.Dispose() }
      Assert-True ($manifestMatch.Groups["hash"].Value -ieq $actualClientHash) "$clientEntry payload matches its bundled sidecar"
    }
  } finally {
    $archive.Dispose()
  }

  $savedClientBytes = [System.IO.File]::ReadAllBytes($clientPath)
  Remove-Item -LiteralPath $clientPath -Force
  Invoke-PackagerExpectFailure "a missing portable client"
  [System.IO.File]::WriteAllBytes($clientPath, $savedClientBytes)

  $missingInstallerSidecar = "$installerPath.sha256"
  Remove-Item -LiteralPath $missingInstallerSidecar -Force
  Invoke-PackagerExpectFailure "a missing client sidecar"
  Write-ClientSidecar $installerPath

  $goodClientSidecar = [System.IO.File]::ReadAllText("$clientPath.sha256")
  [System.IO.File]::WriteAllText("$clientPath.sha256", ("0" * 64) + "  remoteassist.exe`n", [System.Text.UTF8Encoding]::new($false))
  Invoke-PackagerExpectFailure "a client checksum mismatch"
  [System.IO.File]::WriteAllText("$clientPath.sha256", $goodClientSidecar, [System.Text.UTF8Encoding]::new($false))

  foreach ($missingLanAsset in @("scripts\start-lan-host.ps1", "scripts\check-lan-client-trust.ps1")) {
    $lanSourcePath = Get-SyntheticPath $missingLanAsset
    $lanSourceBytes = [System.IO.File]::ReadAllBytes($lanSourcePath)
    Remove-Item -LiteralPath $lanSourcePath -Force
    Invoke-PackagerExpectFailure "missing required LAN asset $missingLanAsset"
    [System.IO.File]::WriteAllBytes($lanSourcePath, $lanSourceBytes)
  }

  New-Item -ItemType Directory -Path $extractRoot -ErrorAction Stop | Out-Null
  [System.IO.Compression.ZipFile]::ExtractToDirectory($outputZip, $extractRoot)
  $entryScript = Join-Path $extractRoot "scripts\start-windows-kit.ps1"
  $beforeCheck = @(Get-ChildItem -LiteralPath $extractRoot -File -Recurse | ForEach-Object {
    "{0}|{1}" -f $_.FullName.Substring($extractRoot.Length), (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
  } | Sort-Object)
  $checkResult = Invoke-ChildPowerShell $entryScript "-Action Check"
  Assert-True ($checkResult.ExitCode -eq 0) ("starter kit Check succeeds for a valid, extracted synthetic bundle (exit {0}; {1})" -f $checkResult.ExitCode, (($checkResult.Stdout + $checkResult.Stderr).Trim() -replace '[\r\n]+', ' '))
  $afterCheck = @(Get-ChildItem -LiteralPath $extractRoot -File -Recurse | ForEach-Object {
    "{0}|{1}" -f $_.FullName.Substring($extractRoot.Length), (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
  } | Sort-Object)
  Assert-True (($beforeCheck -join "`n") -ceq ($afterCheck -join "`n")) "starter kit Check is read-only"

  $manifestPath = Join-Path $extractRoot "PACKAGE-MANIFEST.json"
  $validManifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
  [System.IO.File]::WriteAllText($manifestPath, $validManifest.Replace('"packageKind": "windows-starter"', '"packageKind": "tampered"'), [System.Text.UTF8Encoding]::new($false))
  $tamperedManifestCheck = Invoke-ChildPowerShell $entryScript "-Action Check"
  Assert-True ($tamperedManifestCheck.ExitCode -ne 0) "starter kit Check rejects a tampered package manifest before launch"
  [System.IO.File]::WriteAllText($manifestPath, $validManifest, [System.Text.UTF8Encoding]::new($false))

  $manifestObject = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $manifestObject.serviceBaseline = @($manifestObject.serviceBaseline | Where-Object {
    [string]$_.path -cne "scripts/check-lan-client-trust.ps1"
  })
  [System.IO.File]::WriteAllText(
    $manifestPath,
    ($manifestObject | ConvertTo-Json -Depth 8),
    [System.Text.UTF8Encoding]::new($false)
  )
  $missingLanBaselineCheck = Invoke-ChildPowerShell $entryScript "-Action Check"
  Assert-True ($missingLanBaselineCheck.ExitCode -ne 0) "starter kit Check rejects a missing LAN trust-helper baseline record"
  Assert-True (($missingLanBaselineCheck.Stdout + $missingLanBaselineCheck.Stderr) -match 'manifest_baseline_missing') "missing LAN trust-helper record reports manifest_baseline_missing"
  [System.IO.File]::WriteAllText($manifestPath, $validManifest, [System.Text.UTF8Encoding]::new($false))

  [System.IO.File]::AppendAllText((Join-Path $extractRoot "client\remoteassist.exe"), "corruption")
  $corruptCheck = Invoke-ChildPowerShell $entryScript "-Action Check"
  Assert-True ($corruptCheck.ExitCode -ne 0) "starter kit Check rejects a client that no longer matches its checksum"

  $menuState = @{ Selections = @("2", "0"); SelectionIndex = 0; ClientLaunchCount = 0 }
  $menuInput = {
    $selection = $menuState.Selections[$menuState.SelectionIndex]
    $menuState.SelectionIndex++
    return $selection
  }.GetNewClosure()
  $clientLauncher = {
    param($path)
    $menuState.ClientLaunchCount++
  }.GetNewClosure()
  & $entryScript -Action Menu -InputProvider $menuInput -ClientLauncher $clientLauncher *> $null
  Assert-True ($menuState.ClientLaunchCount -eq 0) "menu rejects a corrupt portable client before invoking the launcher mock"
  Assert-True ($menuState.SelectionIndex -eq 2) "menu remains interactive after a rejected launch and allows the user to exit"

  Write-Host "Windows starter kit synthetic assertions passed: $assertionCount; failed: $($failedAssertions.Count)"
  if ($failedAssertions.Count -gt 0) {
    throw ("Windows starter kit synthetic fixture found {0} failed assertion(s): {1}" -f $failedAssertions.Count, ($failedAssertions -join "; "))
  }
} finally {
  $resolvedTempParent = [System.IO.Path]::GetFullPath($tempParent).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedTempRoot = [System.IO.Path]::GetFullPath($tempRoot)
  if (!$resolvedTempRoot.StartsWith($resolvedTempParent, [System.StringComparison]::OrdinalIgnoreCase) -or
      [System.IO.Path]::GetFileName($resolvedTempRoot) -notmatch '^remoteassist-windows-starter-test-[0-9a-f]{32}$') {
    throw "Refusing to clean a test path outside this test's unique system temp directory."
  }
  if (Test-Path -LiteralPath $resolvedTempRoot) {
    Remove-Item -LiteralPath $resolvedTempRoot -Recurse -Force
  }
}
