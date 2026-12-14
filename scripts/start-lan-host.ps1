[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, ParameterSetName = "Start")]
  [string]$Address,
  [Parameter(Mandatory = $true, ParameterSetName = "ListAddresses")]
  [switch]$ListAddresses,
  [Parameter(ParameterSetName = "Start")]
  [ValidateRange(1024, 65535)]
  [int]$Port = 8443,
  [Parameter(ParameterSetName = "Start")]
  [ValidateRange(1024, 65535)]
  [int]$DownloadPort = 8090,
  [Parameter(ParameterSetName = "Start")]
  [ValidateRange(1, 7)]
  [int]$CertificateDays = 2,
  [Parameter(ParameterSetName = "Start")]
  [string]$InstallerPath = ""
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot

if ($ListAddresses) {
  $privateAddressRecords = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object {
    $addressState = $_.PSObject.Properties["AddressState"]
    if ($null -ne $addressState -and [string]$addressState.Value -ne "Preferred") {
      return $false
    }

    $candidateAddress = $null
    if (![Net.IPAddress]::TryParse([string]$_.IPAddress, [ref]$candidateAddress) -or
        $candidateAddress.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
      return $false
    }
    $candidateBytes = $candidateAddress.GetAddressBytes()
    ($candidateBytes[0] -eq 10) -or
      ($candidateBytes[0] -eq 172 -and $candidateBytes[1] -ge 16 -and $candidateBytes[1] -le 31) -or
      ($candidateBytes[0] -eq 192 -and $candidateBytes[1] -eq 168)
  } | Sort-Object InterfaceAlias, IPAddress)

  if (!$privateAddressRecords.Count) {
    Write-Output "No RFC1918 IPv4 addresses were found on this computer."
    return
  }

  foreach ($record in $privateAddressRecords) {
    Write-Output ("{0}: {1}/{2}" -f [string]$record.InterfaceAlias, [string]$record.IPAddress, [int]$record.PrefixLength)
  }
  return
}

$parsedAddress = $null

if (![Net.IPAddress]::TryParse($Address, [ref]$parsedAddress) -or
    $parsedAddress.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
    $parsedAddress.ToString() -cne $Address) {
  throw "Address must be a canonical IPv4 address."
}
$bytes = $parsedAddress.GetAddressBytes()
$isRfc1918 = $bytes[0] -eq 10 -or
  ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
  ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
if (!$isRfc1918) { throw "Address must be an RFC1918 private IPv4 address assigned to this computer." }
$assignedAddressRecords = @(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $Address -ErrorAction SilentlyContinue | Where-Object IPAddress -CEQ $Address | Select-Object -Property IPAddress, InterfaceIndex, InterfaceAlias)
if (!$assignedAddressRecords.Count) {
  throw "Address is not assigned to this computer."
}
if ($Port -eq $DownloadPort) { throw "HTTPS signaling port and LAN download port must differ." }

function Assert-TcpPortAvailable([Net.IPAddress]$BindAddress, [int]$CandidatePort) {
  $probe = [Net.Sockets.TcpListener]::new($BindAddress, $CandidatePort)
  try {
    $probe.Start()
  } catch {
    throw "TCP port $CandidatePort is unavailable on $Address."
  } finally {
    $probe.Stop()
  }
}

Assert-TcpPortAvailable $parsedAddress $Port
Assert-TcpPortAvailable $parsedAddress $DownloadPort

$interfaceIndexes = @($assignedAddressRecords | ForEach-Object { [int]$_.InterfaceIndex } | Where-Object { $_ -gt 0 } | Select-Object -Unique)
if ($interfaceIndexes.Count -ne 1) {
  Write-Warning "Could not determine the selected LAN interface's network category. Run .\scripts\check-lan-host.ps1 -HttpsPort $Port -DownloadPort $DownloadPort for read-only diagnostics. Firewall and network settings will not be changed; startup is stopped."
  throw "Selected LAN interface is missing or ambiguous. No local files or services were started."
}

$selectedInterface = $assignedAddressRecords | Where-Object { [int]$_.InterfaceIndex -eq $interfaceIndexes[0] } | Select-Object -First 1
try {
  $selectedNetworkProfiles = @(Get-NetConnectionProfile -InterfaceIndex $interfaceIndexes[0] -ErrorAction Stop)
} catch {
  Write-Warning "Could not read the selected LAN interface's network category. Run .\scripts\check-lan-host.ps1 -HttpsPort $Port -DownloadPort $DownloadPort for read-only diagnostics. Firewall and network settings will not be changed; startup is stopped."
  throw "Could not determine the selected LAN network category. No local files or services were started."
}

if ($selectedNetworkProfiles.Count -ne 1 -or [string]::IsNullOrWhiteSpace([string]$selectedNetworkProfiles[0].NetworkCategory)) {
  Write-Warning "Could not determine the selected LAN interface's network category. Run .\scripts\check-lan-host.ps1 -HttpsPort $Port -DownloadPort $DownloadPort for read-only diagnostics. Firewall and network settings will not be changed; startup is stopped."
  throw "Could not determine the selected LAN network category. No local files or services were started."
}

$selectedNetworkCategory = [string]$selectedNetworkProfiles[0].NetworkCategory
$selectedInterfaceAlias = [string]$selectedInterface.InterfaceAlias
if ([string]::IsNullOrWhiteSpace($selectedInterfaceAlias)) { $selectedInterfaceAlias = [string]$selectedNetworkProfiles[0].InterfaceAlias }
if ([string]::IsNullOrWhiteSpace($selectedInterfaceAlias)) { $selectedInterfaceAlias = "interface $($interfaceIndexes[0])" }
Write-Host ("Selected LAN interface: {0} (network category: {1})." -f $selectedInterfaceAlias, $selectedNetworkCategory)

if ($selectedNetworkCategory -eq "Public") {
  Write-Warning "The selected interface is on a Public network. Do not create or allow firewall rules for Public networks. Switch to a trusted Private network or contact your administrator; this script will not change network or firewall settings."
  throw "LAN startup stopped because the selected network category is Public. No local files or services were started."
}

if ($selectedNetworkCategory -notin @("Private", "DomainAuthenticated", "Domain")) {
  Write-Warning "The selected LAN network category is not recognized. Run .\scripts\check-lan-host.ps1 -HttpsPort $Port -DownloadPort $DownloadPort for read-only diagnostics. Firewall and network settings will not be changed; startup is stopped."
  throw "LAN startup stopped because the selected network category could not be safely classified. No local files or services were started."
}

$reuseInstaller = $PSBoundParameters.ContainsKey("InstallerPath")
$packageWindowsScript = Join-Path $PSScriptRoot "package-windows.ps1"
if (!$reuseInstaller -and !(Test-Path -LiteralPath $packageWindowsScript -PathType Leaf)) {
  throw "This bundle does not include the source-build tools. Pass -InstallerPath to reuse the included, checksum-verified Windows installer."
}
$verifiedInstallerHash = $null
if ($reuseInstaller) {
  if ([string]::IsNullOrWhiteSpace($InstallerPath)) { throw "InstallerPath must identify an existing Windows installer." }
  $selectedInstallerPath = if ([System.IO.Path]::IsPathRooted($InstallerPath)) { $InstallerPath } else { Join-Path $root $InstallerPath }
  $selectedInstallerPath = [System.IO.Path]::GetFullPath($selectedInstallerPath)
  $tauriConfig = Get-Content -LiteralPath (Join-Path $root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
  $installerName = "RemoteAssist_{0}_x64-setup.exe" -f $tauriConfig.version
  if ([System.IO.Path]::GetFileName($selectedInstallerPath) -cne $installerName) {
    throw "InstallerPath must use the current application version filename: $installerName"
  }
  if (!(Test-Path -LiteralPath $selectedInstallerPath -PathType Leaf)) { throw "The selected Windows installer is missing." }
  $installerSidecarPath = "$selectedInstallerPath.sha256"
  if (!(Test-Path -LiteralPath $installerSidecarPath -PathType Leaf)) { throw "The selected Windows installer SHA-256 sidecar is missing." }
  $installerSidecarText = [System.IO.File]::ReadAllText($installerSidecarPath).TrimEnd([char[]]@("`r", "`n"))
  $installerSidecarMatch = [regex]::Match($installerSidecarText, '\A(?<hash>[0-9a-fA-F]{64})  (?<basename>[^\\/:]+)\z')
  if (!$installerSidecarMatch.Success -or $installerSidecarMatch.Groups["basename"].Value -cne $installerName) {
    throw "The selected Windows installer SHA-256 sidecar is malformed or names a different file."
  }
  $verifiedInstallerHash = (Get-FileHash -LiteralPath $selectedInstallerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($verifiedInstallerHash -cne $installerSidecarMatch.Groups["hash"].Value.ToLowerInvariant()) {
    throw "The selected Windows installer SHA-256 does not match its sidecar."
  }
  Write-Host "Reusing the selected Windows installer without rebuilding it. Use only a trusted source; the SHA-256 sidecar checks integrity, not publisher identity."
}

$localRoot = Join-Path $root ".local"
$runId = "{0}-{1}" -f (Get-Date -Format "yyyyMMdd-HHmmss"), ([Guid]::NewGuid().ToString("N").Substring(0, 8))
$certificateRoot = Join-Path $localRoot "lan-certs\$Address"
$certificateDirectory = Join-Path $certificateRoot $runId
$shareRoot = Join-Path $localRoot "lan-host\$Address"
$shareDirectory = Join-Path $shareRoot $runId
if (Test-Path -LiteralPath $certificateDirectory) {
  throw "Refusing to overwrite existing LAN certificate material: $certificateDirectory"
}
if (Test-Path -LiteralPath $shareDirectory) {
  throw "Refusing to overwrite existing LAN share output: $shareDirectory"
}

$pythonCommand = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$pythonCommand) { throw "Python was not found on PATH. Install Python 3, then run this script again." }
$requiredTools = if ($reuseInstaller) { @("go.exe") } else { @("node.exe", "npm.cmd", "go.exe") }
foreach ($tool in $requiredTools) {
  if (!(Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) {
    throw "$tool was not found on PATH. Install the Windows build and runtime tools before starting the LAN host."
  }
}
if (!$reuseInstaller) {
  $cargo = Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe"
  if (!(Test-Path -LiteralPath $cargo -PathType Leaf)) { throw "Rust/Cargo was not found in the current user's .cargo\bin directory." }
}

$virtualEnvironment = Join-Path $localRoot "lan-cert-venv"
$python = Join-Path $virtualEnvironment "Scripts\python.exe"
if (!(Test-Path -LiteralPath $python -PathType Leaf)) {
  New-Item -ItemType Directory -Path $localRoot -Force | Out-Null
  & $pythonCommand.Source -m venv $virtualEnvironment
  if ($LASTEXITCODE -ne 0) { throw "Could not prepare the isolated LAN certificate Python environment." }
}
& $python -c "import cryptography" *> $null
if ($LASTEXITCODE -ne 0) {
  & $python -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot "requirements-lan-cert.txt")
  if ($LASTEXITCODE -ne 0) { throw "Could not install the pinned LAN certificate dependencies." }
}

$serviceUrl = "https://${Address}:$Port"
if (!$reuseInstaller) {
  & $packageWindowsScript -SignalingUrl $serviceUrl
  if ($LASTEXITCODE -ne 0) { throw "Normal HTTPS Windows client packaging failed." }

  $tauriConfig = Get-Content -LiteralPath (Join-Path $root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
  $installerName = "RemoteAssist_{0}_x64-setup.exe" -f $tauriConfig.version
  $selectedInstallerPath = Join-Path $root ("src-tauri\target\release\bundle\nsis\{0}" -f $installerName)
  if (!(Test-Path -LiteralPath $selectedInstallerPath -PathType Leaf)) { throw "The normal Windows installer was not produced." }
}

$certificateGenerator = Join-Path $PSScriptRoot "new-lan-test-cert.py"
& $python $certificateGenerator $Address --out $certificateDirectory --days $CertificateDays --crl-port $DownloadPort
if ($LASTEXITCODE -ne 0) { throw "Could not generate the short-lived LAN certificate." }

$certificatePublicFiles = @("ca.cert.cer", "manifest.json", "lan-ca.crl")
foreach ($name in $certificatePublicFiles + @("server.cert.pem", "server.key.pem")) {
  if (!(Test-Path -LiteralPath (Join-Path $certificateDirectory $name) -PathType Leaf)) {
    throw "The LAN certificate generator did not produce its expected output."
  }
}
$manifest = Get-Content -LiteralPath (Join-Path $certificateDirectory "manifest.json") -Raw | ConvertFrom-Json
if ($manifest.ip -cne $Address) { throw "Generated LAN certificate does not match the selected address." }
$manifestExpiry = [DateTimeOffset]::MinValue
if (![DateTimeOffset]::TryParse(
    [string]$manifest.expiresAt,
    [System.Globalization.CultureInfo]::InvariantCulture,
    [System.Globalization.DateTimeStyles]::AssumeUniversal,
    [ref]$manifestExpiry
  )) {
  throw "Generated LAN certificate manifest has an invalid expiry value."
}
$manifestExpiryUtc = $manifestExpiry.ToUniversalTime().ToString("yyyy-MM-dd HH:mm:ss 'UTC'", [System.Globalization.CultureInfo]::InvariantCulture)

New-Item -ItemType Directory -Path $shareDirectory | Out-Null
$downloader = $null
try {
  foreach ($name in $certificatePublicFiles) {
    Copy-Item -LiteralPath (Join-Path $certificateDirectory $name) -Destination (Join-Path $shareDirectory $name)
  }
  $installerHash = if ($reuseInstaller) { $verifiedInstallerHash } else { (Get-FileHash -LiteralPath $selectedInstallerPath -Algorithm SHA256).Hash.ToLowerInvariant() }
  Copy-Item -LiteralPath $selectedInstallerPath -Destination (Join-Path $shareDirectory $installerName)
  $sharedInstallerHash = (Get-FileHash -LiteralPath (Join-Path $shareDirectory $installerName) -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($sharedInstallerHash -cne $installerHash) { throw "The shared Windows installer SHA-256 does not match the validated source." }
  [System.IO.File]::WriteAllText((Join-Path $shareDirectory "$installerName.sha256"), $installerHash, [System.Text.Encoding]::ASCII)

  $indexTemplatePath = Join-Path $PSScriptRoot "lan-host-index.html"
  if (!(Test-Path -LiteralPath $indexTemplatePath -PathType Leaf)) {
    throw "The LAN host download landing page template is missing."
  }
  $html = Get-Content -LiteralPath $indexTemplatePath -Raw
  $installerUrl = "./$([Uri]::EscapeDataString($installerName))"
  $installerHashUrl = "./$([Uri]::EscapeDataString("$installerName.sha256"))"
  $replacements = @{
    "__SERVICE_URL__" = $serviceUrl
    "__INSTALLER_URL__" = $installerUrl
    "__INSTALLER_HASH_URL__" = $installerHashUrl
    "__CA_URL__" = "./ca.cert.cer"
    "__MANIFEST_URL__" = "./manifest.json"
    "__CRL_URL__" = "./lan-ca.crl"
    "__CA_SHA256__" = [string]$manifest.caSha256
    "__CA_EXPIRES_UTC__" = $manifestExpiryUtc
    "__INSTALLER_SHA256__" = $installerHash
  }
  foreach ($token in $replacements.Keys) {
    $html = $html.Replace($token, [System.Net.WebUtility]::HtmlEncode([string]$replacements[$token]))
  }
  if ($html -match "__[A-Z0-9_]+__") { throw "The LAN host download landing page contains an unresolved value." }
  [System.IO.File]::WriteAllText((Join-Path $shareDirectory "index.html"), $html, [System.Text.UTF8Encoding]::new($false))

  $actualNames = @(Get-ChildItem -LiteralPath $shareDirectory -Force -Recurse | ForEach-Object {
    $_.FullName.Substring($shareDirectory.Length).TrimStart([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
  } | Sort-Object)
  if ($actualNames -contains "server.key.pem") {
    throw "Private server-key material must never be copied to the LAN share directory."
  }
  $expectedNames = @(@("index.html") + $certificatePublicFiles + @($installerName, "$installerName.sha256") | Sort-Object)
  if (Compare-Object -ReferenceObject $expectedNames -DifferenceObject $actualNames) {
    throw "LAN share output contains an unexpected file set."
  }

  $certificateDirectory = (Resolve-Path -LiteralPath $certificateDirectory).Path
  $shareDirectory = (Resolve-Path -LiteralPath $shareDirectory).Path
  $tlsCertificate = Join-Path $certificateDirectory "server.cert.pem"
  $tlsPrivateKey = Join-Path $certificateDirectory "server.key.pem"

  $quotedShareDirectory = '"' + $shareDirectory + '"'
  $arguments = "-m http.server $DownloadPort --bind $Address --directory $quotedShareDirectory"
  $downloader = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $root -PassThru -WindowStyle Hidden
  $downloadReady = $false
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if ($downloader.HasExited) { throw "The public LAN download server exited before it started listening." }
    $listener = @(Get-NetTCPConnection -State Listen -LocalPort $downloadPort -ErrorAction SilentlyContinue | Where-Object {
      $_.LocalAddress -ceq $Address -and $_.OwningProcess -eq $downloader.Id
    })
    if ($listener.Count -gt 0) { $downloadReady = $true; break }
    Start-Sleep -Milliseconds 250
  }
  if (!$downloadReady) { throw "The public LAN download server did not start on TCP port $DownloadPort." }

  Write-Host "Client service URL: $serviceUrl"
  if ($reuseInstaller) { Write-Host "The reused installer may have a different default service. In each client, manually set and verify this service URL before signing in: $serviceUrl" }
  Write-Host "Public installer: http://${Address}:$DownloadPort/$installerName"
  Write-Host "Installer SHA-256 (share separately over a trusted channel): $installerHash"
  Write-Host "Public CA fingerprint: $($manifest.caSha256)"
  Write-Host "Public files: $shareDirectory"
  Write-Host "HTTPS signaling and the public-file server run while this foreground window remains open. Press Ctrl+C to stop them."
  Write-Host "Import only ca.cert.cer into CurrentUser\Root after independently checking the fingerprint; this script does not install trust or change firewall rules."
  & (Join-Path $PSScriptRoot "dev-lan.ps1") -Address $Address -Port $Port -TlsCertFile $tlsCertificate -TlsKeyFile $tlsPrivateKey
  if ($LASTEXITCODE -ne 0) { throw "The foreground HTTPS LAN signaling server exited with code $LASTEXITCODE." }
} finally {
  if ($downloader -and !$downloader.HasExited) {
    Stop-Process -Id $downloader.Id -Force -ErrorAction SilentlyContinue
    $downloader.WaitForExit()
  }
}
