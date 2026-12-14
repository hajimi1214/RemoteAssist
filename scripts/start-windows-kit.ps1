[CmdletBinding()]
param(
  [ValidateSet("Menu", "Check", "Guide")]
  [string]$Action = "Menu",
  [scriptblock]$InputProvider,
  [scriptblock]$ManageInvoker,
  [scriptblock]$ClientLauncher,
  [scriptblock]$InstallerLauncher,
  [scriptblock]$LanHostInvoker,
  [scriptblock]$LanDiagnosticsInvoker,
  [scriptblock]$LanDownloadInvoker,
  [scriptblock]$LanCaTrustCheckInvoker,
  [scriptblock]$LanPeerCheckInvoker,
  [scriptblock]$LanDownloadedInstallerInvoker
)

$ErrorActionPreference = "Stop"
$kitRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$clientDirectory = Join-Path $kitRoot "client"

function Get-KitRequiredPaths {
  return @(
    @{ Path = "Start-RemoteAssist.cmd"; Type = "Leaf" },
    @{ Path = "scripts\start-windows-kit.ps1"; Type = "Leaf" },
    @{ Path = "START-HERE.txt"; Type = "Leaf" },
    @{ Path = "PACKAGE-MANIFEST.json"; Type = "Leaf" },
    @{ Path = "SERVER-GUIDE.md"; Type = "Leaf" },
    @{ Path = "scripts\manage-self-hosted.ps1"; Type = "Leaf" },
    @{ Path = "deploy\docker-compose.yml"; Type = "Leaf" },
    @{ Path = "deploy\.env.example"; Type = "Leaf" },
    @{ Path = "server\Dockerfile"; Type = "Leaf" }
  )
}

function Test-KitManifestPath([object]$Record) {
  if ($null -eq $Record -or $Record.path -isnot [string] -or [string]::IsNullOrWhiteSpace($Record.path)) { return $false }
  $path = [string]$Record.path
  return $path -notmatch '\\' -and $path -notmatch '\A/' -and $path -notmatch '\A[A-Za-z]:' -and $path -notmatch '(^|/)\.\.(?:/|$)'
}

function Test-KitManifestRecord([object]$Record, [string]$Category) {
  if (!(Test-KitManifestPath $Record)) {
    Write-Host ("FAIL: manifest_{0}_path_invalid" -f $Category)
    return $false
  }
  if ($Record.bytes -isnot [int] -and $Record.bytes -isnot [long] -and $Record.bytes -isnot [double]) {
    Write-Host ("FAIL: manifest_{0}_size_mismatch" -f $Category)
    return $false
  }
  if ([int64]$Record.bytes -lt 0 -or [string]$Record.sha256 -notmatch '\A[0-9a-f]{64}\z') {
    Write-Host ("FAIL: manifest_{0}_malformed" -f $Category)
    return $false
  }
  $relativePath = ([string]$Record.path) -replace '/', '\'
  $filePath = Join-Path $kitRoot $relativePath
  if (!(Test-Path -LiteralPath $filePath -PathType Leaf)) {
    Write-Host ("FAIL: manifest_{0}_missing" -f $Category)
    return $false
  }
  $file = Get-Item -LiteralPath $filePath -Force
  if ([int64]$file.Length -ne [int64]$Record.bytes) {
    Write-Host ("FAIL: manifest_{0}_size_mismatch" -f $Category)
    return $false
  }
  $actualHash = (Get-FileHash -LiteralPath $filePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -cne [string]$Record.sha256) {
    Write-Host ("FAIL: manifest_{0}_hash_mismatch" -f $Category)
    return $false
  }
  return $true
}

function Test-KitManifest {
  $manifestPath = Join-Path $kitRoot "PACKAGE-MANIFEST.json"
  if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Write-Host "FAIL: manifest_missing"
    return $false
  }
  try {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    Write-Host "FAIL: manifest_unreadable"
    return $false
  }
  if ($null -eq $manifest -or [int]$manifest.manifestVersion -ne 1) {
    Write-Host "FAIL: manifest_version_unsupported"
    return $false
  }
  if ([string]$manifest.packageKind -notin @("self-hosted", "windows-starter")) {
    Write-Host "FAIL: manifest_malformed"
    return $false
  }
  if ([string]$manifest.integrity.algorithm -cne "SHA-256" -or [string]$manifest.integrity.signatureStatus -cne "unsigned" -or [bool]$manifest.integrity.identityEstablished) {
    Write-Host "FAIL: manifest_malformed"
    return $false
  }
  $baseline = @($manifest.serviceBaseline)
  $requiredBaseline = @("scripts/manage-self-hosted.ps1", "scripts/start-self-hosted.ps1", "scripts/status-self-hosted.ps1", "deploy/docker-compose.yml", $(if ($manifest.packageKind -ceq "windows-starter") { "SERVER-GUIDE.md" } else { "START-HERE.md" }))
  if ($manifest.packageKind -ceq "windows-starter") {
    $requiredBaseline += @(
      "scripts/start-lan-host.ps1",
      "scripts/dev-lan.ps1",
      "scripts/new-lan-test-cert.py",
      "scripts/requirements-lan-cert.txt",
      "scripts/lan-host-index.html",
      "scripts/check-lan-client-trust.ps1",
      "scripts/check-lan-download.ps1",
      "scripts/check-lan-endpoint.ps1",
      "scripts/check-lan-host.ps1",
      "scripts/check-lan-peer.ps1",
      "scripts/download-lan-client.ps1",
      "scripts/install-lan-client-ca.ps1",
      "scripts/remove-lan-test-ca.ps1",
      "docs/lan-two-pc-runbook.md",
      "src-tauri/tauri.conf.json"
    )
  }
  foreach ($requiredPath in $requiredBaseline) {
    $matchingRecords = @($baseline | Where-Object { [string]$_.path -ceq $requiredPath })
    if ($matchingRecords.Count -eq 0) {
      Write-Host "FAIL: manifest_baseline_missing"
      return $false
    }
    if ($matchingRecords.Count -ne 1) {
      Write-Host "FAIL: manifest_baseline_duplicate"
      return $false
    }
  }
  foreach ($record in $baseline) {
    if (!(Test-KitManifestRecord $record "baseline")) { return $false }
  }
  $clients = @($manifest.clientArtifacts)
  if ($manifest.packageKind -ceq "windows-starter") {
    if ($clients.Count -ne 2 -or @($clients | Where-Object { [string]$_.kind -ceq "portable" }).Count -ne 1 -or @($clients | Where-Object { [string]$_.kind -ceq "installer" }).Count -ne 1) {
      Write-Host "FAIL: manifest_artifact_missing"
      return $false
    }
    foreach ($client in $clients) {
      if (!(Test-KitManifestRecord $client "artifact")) { return $false }
      $artifactPath = Join-Path $kitRoot (([string]$client.path) -replace '/', '\')
      $validation = Get-KitArtifactValidation $artifactPath
      if (!$validation.Valid) {
        Write-Host "FAIL: manifest_sidecar_invalid"
        return $false
      }
    }
  } elseif ($clients.Count -ne 0) {
    Write-Host "FAIL: manifest_artifact_missing"
    return $false
  }
  Write-Host "PASS: PACKAGE-MANIFEST.json and package file hashes"
  Write-Host "PASS: package artifacts are unsigned; SHA-256 proves integrity only, not publisher identity"
  return $true
}

function Get-KitArtifactValidation([string]$ArtifactPath) {
  if (!(Test-Path -LiteralPath $ArtifactPath -PathType Leaf)) {
    return [pscustomobject]@{ Valid = $false; Reason = "artifact_missing" }
  }

  $sidecarPath = "$ArtifactPath.sha256"
  if (!(Test-Path -LiteralPath $sidecarPath -PathType Leaf)) {
    return [pscustomobject]@{ Valid = $false; Reason = "sidecar_missing" }
  }

  try {
    $record = [System.IO.File]::ReadAllText($sidecarPath, [System.Text.Encoding]::ASCII)
    $record = $record.TrimEnd([char[]]@("`r", "`n"))
    $match = [regex]::Match($record, "\A(?<hash>[0-9a-fA-F]{64})  (?<basename>[^\\/:]+)\z")
    if (!$match.Success) {
      return [pscustomobject]@{ Valid = $false; Reason = "sidecar_malformed" }
    }

    $basename = [System.IO.Path]::GetFileName($ArtifactPath)
    if (![string]::Equals($match.Groups["basename"].Value, $basename, [System.StringComparison]::Ordinal)) {
      return [pscustomobject]@{ Valid = $false; Reason = "sidecar_name_mismatch" }
    }

    $actualHash = (Get-FileHash -LiteralPath $ArtifactPath -Algorithm SHA256).Hash
    if (![string]::Equals($actualHash, $match.Groups["hash"].Value, [System.StringComparison]::OrdinalIgnoreCase)) {
      return [pscustomobject]@{ Valid = $false; Reason = "hash_mismatch" }
    }

    return [pscustomobject]@{ Valid = $true; Reason = "ok" }
  } catch {
    return [pscustomobject]@{ Valid = $false; Reason = "artifact_unreadable" }
  }
}

function Get-KitInstallerPath {
  if (!(Test-Path -LiteralPath $clientDirectory -PathType Container)) { return $null }
  $installers = @(Get-ChildItem -LiteralPath $clientDirectory -Force -File -Filter "RemoteAssist_*_x64-setup.exe" -ErrorAction SilentlyContinue)
  if ($installers.Count -ne 1) { return $null }
  return $installers[0].FullName
}

function Test-KitPackage {
  $allValid = $true
  foreach ($required in (Get-KitRequiredPaths)) {
    $requiredPath = Join-Path $kitRoot $required.Path
    $exists = Test-Path -LiteralPath $requiredPath -PathType $required.Type
    if ($exists) {
      Write-Host ("PASS: required entry {0}" -f $required.Path)
    } else {
      Write-Host ("FAIL: required entry {0}" -f $required.Path)
      $allValid = $false
    }
  }

  if (!(Test-KitManifest)) { $allValid = $false }

  $portablePath = Join-Path $clientDirectory "remoteassist.exe"
  $portableValidation = Get-KitArtifactValidation $portablePath
  if ($portableValidation.Valid) {
    Write-Host "PASS: portable client SHA-256"
  } else {
    Write-Host "FAIL: portable client or its basename-bound SHA-256 sidecar is invalid"
    $allValid = $false
  }

  $installerPath = Get-KitInstallerPath
  if ([string]::IsNullOrWhiteSpace($installerPath)) {
    Write-Host "FAIL: exactly one versioned Windows installer is required"
    $allValid = $false
  } else {
    $installerValidation = Get-KitArtifactValidation $installerPath
    if ($installerValidation.Valid) {
      Write-Host "PASS: Windows installer SHA-256"
    } else {
      Write-Host "FAIL: Windows installer or its basename-bound SHA-256 sidecar is invalid"
      $allValid = $false
    }
  }

  if ($allValid) { Write-Host "Package check passed. No services or applications were started." }
  else { Write-Host "Package check failed. No services or applications were started." }
  return $allValid
}

function Show-KitGuide {
  $startHere = Join-Path $kitRoot "START-HERE.txt"
  $localizedGuide = Join-Path $kitRoot "docs\windows-first-run.zh-CN.txt"
  $guidePath = if (Test-Path -LiteralPath $startHere -PathType Leaf) { $startHere } else { $localizedGuide }
  if (!(Test-Path -LiteralPath $guidePath -PathType Leaf)) {
    throw "The first-run guide is missing."
  }

  Write-Host ([System.IO.File]::ReadAllText($guidePath, [System.Text.Encoding]::UTF8))
}

function Read-KitInput([string]$Prompt) {
  if ($null -ne $InputProvider) { return [string](& $InputProvider $Prompt) }
  return Read-Host $Prompt
}

function Invoke-KitManageMenu {
  $managePath = Join-Path $kitRoot "scripts\manage-self-hosted.ps1"
  if (!(Test-Path -LiteralPath $managePath -PathType Leaf)) {
    throw "The self-hosted management entry is missing."
  }

  if ($null -ne $ManageInvoker) {
    & $ManageInvoker $managePath "Menu"
  } else {
    & $managePath -Action Menu
  }
}

function Show-KitClientAddress {
  $managePath = Join-Path $kitRoot "scripts\manage-self-hosted.ps1"
  try {
    if (!(Test-Path -LiteralPath $managePath -PathType Leaf)) {
      throw "The self-hosted management entry is missing."
    }

    if ($null -ne $ManageInvoker) {
      & $ManageInvoker $managePath "ClientAddress"
    } else {
      & $managePath -Action ClientAddress
    }
  } catch {
    Write-Host "Client address is unavailable. Check the selected environment file and PUBLIC_BASE_URL; the configured value was not displayed."
  }
}

function Copy-KitClientAddress {
  $managePath = Join-Path $kitRoot "scripts\manage-self-hosted.ps1"
  try {
    if (!(Test-Path -LiteralPath $managePath -PathType Leaf)) {
      throw "The self-hosted management entry is missing."
    }

    if ($null -ne $ManageInvoker) {
      & $ManageInvoker $managePath "CopyClientAddress"
    } else {
      & $managePath -Action CopyClientAddress
    }
  } catch {
    Write-Host "Client address could not be copied. Check the selected environment file, PUBLIC_BASE_URL, and clipboard availability."
  }
}

function Start-KitPortableClient {
  $portablePath = Join-Path $clientDirectory "remoteassist.exe"
  $validation = Get-KitArtifactValidation $portablePath
  if (!$validation.Valid) {
    throw "Portable client integrity check failed ($($validation.Reason)); the client was not started."
  }

  if ($null -ne $ClientLauncher) {
    & $ClientLauncher $portablePath
  } else {
    Start-Process -FilePath $portablePath
  }
}

function Start-KitInstaller {
  $installerPath = Get-KitInstallerPath
  if ([string]::IsNullOrWhiteSpace($installerPath)) {
    throw "Exactly one versioned Windows installer is required; the installer was not started."
  }

  $validation = Get-KitArtifactValidation $installerPath
  if (!$validation.Valid) {
    throw "Windows installer integrity check failed ($($validation.Reason)); the installer was not started."
  }

  if ($null -ne $InstallerLauncher) {
    & $InstallerLauncher $installerPath
  } else {
    Start-Process -FilePath $installerPath
  }
}

function Start-KitLanHost {
  $lanHostScript = Join-Path $kitRoot "scripts\start-lan-host.ps1"
  if (!(Test-Path -LiteralPath $lanHostScript -PathType Leaf)) {
    throw "The packaged LAN host entry is missing. Check the Starter ZIP contents before continuing."
  }
  if (!(Test-KitPackage)) {
    throw "The Starter ZIP failed its read-only integrity check. The LAN host was not started."
  }

  $manifest = Get-Content -LiteralPath (Join-Path $kitRoot "PACKAGE-MANIFEST.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$manifest.packageKind -cne "windows-starter" -or [string]::IsNullOrWhiteSpace([string]$manifest.applicationVersion)) {
    throw "The package manifest does not describe a versioned Windows Starter ZIP."
  }
  $lanHostRecord = @($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq "scripts/start-lan-host.ps1" })
  if ($lanHostRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one LAN host entry point."
  }

  $installerName = "RemoteAssist_{0}_x64-setup.exe" -f [string]$manifest.applicationVersion
  $installerPath = Get-KitInstallerPath
  if ([string]::IsNullOrWhiteSpace($installerPath) -or
      [System.IO.Path]::GetFileName($installerPath) -cne $installerName) {
    throw "The packaged installer does not match the Windows client version in PACKAGE-MANIFEST.json."
  }

  $installerRecord = @($manifest.clientArtifacts | Where-Object {
    [string]$_.kind -ceq "installer" -and [string]$_.path -ceq "client/$installerName"
  })
  if ($installerRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one matching Windows installer."
  }

  $installerValidation = Get-KitArtifactValidation $installerPath
  if (!$installerValidation.Valid) {
    throw "Windows installer integrity check failed ($($installerValidation.Reason)); the LAN host was not started."
  }

  $addressLines = if ($null -ne $LanHostInvoker) {
    @(& $LanHostInvoker $lanHostScript @("-ListAddresses"))
  } else {
    @(& $lanHostScript -ListAddresses)
  }
  foreach ($line in $addressLines) { Write-Host ([string]$line) }

  $listedAddresses = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  foreach ($line in $addressLines) {
    $match = [regex]::Match([string]$line, '(?<address>(?:\d{1,3}\.){3}\d{1,3})/\d{1,2}\s*\z')
    if (!$match.Success) { continue }
    $parsed = $null
    $candidate = $match.Groups["address"].Value
    if (![Net.IPAddress]::TryParse($candidate, [ref]$parsed) -or
        $parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
        $parsed.ToString() -cne $candidate) {
      continue
    }
    $octets = $parsed.GetAddressBytes()
    $isPrivate = $octets[0] -eq 10 -or
      ($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31) -or
      ($octets[0] -eq 192 -and $octets[1] -eq 168)
    if ($isPrivate) { [void]$listedAddresses.Add($candidate) }
  }
  if ($listedAddresses.Count -eq 0) {
    throw "No RFC1918 IPv4 address is available for the LAN host. No service was started."
  }

  $address = (Read-KitInput "Enter one RFC1918 IPv4 address from the list above").Trim()
  if (!$listedAddresses.Contains($address)) {
    throw "Choose one of the listed RFC1918 IPv4 addresses. No service was started."
  }

  Write-Host "Starting the LAN test host with the bundled installer. Keep this window open; press Ctrl+C to stop it."
  if ($null -ne $LanHostInvoker) {
    & $LanHostInvoker $lanHostScript @("-Address", $address, "-InstallerPath", $installerPath)
  } else {
    & $lanHostScript -Address $address -InstallerPath $installerPath
  }
  Write-Host "The LAN host has stopped. No client was installed and no certificate trust was changed by the starter menu."
}

function Invoke-KitLanDiagnostics {
  $diagnosticsScript = Join-Path $kitRoot "scripts\check-lan-host.ps1"
  if (!(Test-Path -LiteralPath $diagnosticsScript -PathType Leaf)) {
    throw "The packaged LAN diagnostics entry is missing. Check the Starter ZIP contents before continuing."
  }
  if (!(Test-KitPackage)) {
    throw "The Starter ZIP failed its read-only integrity check. LAN diagnostics were not run."
  }

  $manifest = Get-Content -LiteralPath (Join-Path $kitRoot "PACKAGE-MANIFEST.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  $diagnosticsRecord = @($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq "scripts/check-lan-host.ps1" })
  if ($diagnosticsRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one LAN diagnostics entry point."
  }

  Write-Host "Running read-only local LAN diagnostics for HTTPS port 8443 and download port 8090. No settings will be changed."
  if ($null -ne $LanDiagnosticsInvoker) {
    & $LanDiagnosticsInvoker $diagnosticsScript @("-HttpsPort", "8443", "-DownloadPort", "8090") |
      Tee-Object -Variable diagnosticsOutput | Out-Host
  } else {
    & $diagnosticsScript -HttpsPort 8443 -DownloadPort 8090 |
      Tee-Object -Variable diagnosticsOutput | Out-Host
  }
  Write-Host "This local report does not prove reachability from another device."

  $completionMarker = "This report reflects this computer only; verify actual LAN reachability from a second device."
  $diagnosticLines = @($diagnosticsOutput | ForEach-Object { [string]$_ })
  $hasCompletedReport = $diagnosticLines -contains $completionMarker
  $hasUnsafeProfile = @($diagnosticLines | ForEach-Object {
    if ($_ -match '^\s*[^:]+:\s*(?<category>[^()\s]+)\s+\(IPv4:') {
      $Matches.category -notin @("Private", "Domain", "DomainAuthenticated")
    }
  } | Where-Object { $_ -eq $true }).Count -gt 0
  $hasWarnings = @($diagnosticLines | Where-Object {
    $_ -match '\bWARNING:|No active network profile was returned\.|No firewall profile was returned\.'
  }).Count -gt 0
  if (!$hasCompletedReport -or $hasWarnings -or $hasUnsafeProfile) {
    Write-Host "Review the LAN diagnostic findings before starting. No host was started. You can choose option 8 later."
    return
  }

  Write-Host "Review the diagnostics above. A missing listener can be expected before startup; continue only if you are ready to start the LAN test host."
  $startHost = (Read-KitInput "After reviewing the diagnostics, start the LAN test host now? Enter Y to continue; any other answer returns to the menu").Trim()
  if ($startHost -ceq "Y" -or $startHost -ceq "y") {
    Start-KitLanHost | Out-Host
  } else {
    Write-Host "LAN host was not started. You can choose option 8 later."
  }
}

function Invoke-KitLanDownload {
  $downloadScript = Join-Path $kitRoot "scripts\download-lan-client.ps1"
  if (!(Test-Path -LiteralPath $downloadScript -PathType Leaf)) {
    throw "The packaged LAN download helper is missing. Check the Starter ZIP contents before continuing."
  }
  if (!(Test-KitPackage)) {
    throw "The Starter ZIP failed its read-only integrity check. No files were downloaded."
  }

  $manifest = Get-Content -LiteralPath (Join-Path $kitRoot "PACKAGE-MANIFEST.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$manifest.packageKind -cne "windows-starter" -or [string]::IsNullOrWhiteSpace([string]$manifest.applicationVersion)) {
    throw "The package manifest does not describe a versioned Windows Starter ZIP."
  }
  $downloadRecord = @($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq "scripts/download-lan-client.ps1" })
  if ($downloadRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one LAN download helper."
  }

  $expectedInstallerName = "RemoteAssist_{0}_x64-setup.exe" -f [string]$manifest.applicationVersion
  if ($expectedInstallerName -cnotmatch '\ARemoteAssist_[A-Za-z0-9][A-Za-z0-9.+-]*_x64-setup\.exe\z') {
    throw "The packaged client version cannot form a safe installer filename."
  }

  Write-Host "Enter values provided by the LAN host operator through an independent trusted channel. Do not take fingerprints from the HTTP page, its manifest, or same-origin checksum file."
  $address = (Read-KitInput "Current host RFC1918 IPv4 address").Trim()
  if ([string]::IsNullOrWhiteSpace($address)) {
    Write-Host "LAN download cancelled; no files were downloaded."
    return
  }
  $parsedAddress = $null
  if (![Net.IPAddress]::TryParse($address, [ref]$parsedAddress) -or
      $parsedAddress.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
      $parsedAddress.ToString() -cne $address) {
    throw "Enter a canonical RFC1918 IPv4 address. No files were downloaded."
  }
  $addressBytes = $parsedAddress.GetAddressBytes()
  $isPrivateAddress = $addressBytes[0] -eq 10 -or
    ($addressBytes[0] -eq 172 -and $addressBytes[1] -ge 16 -and $addressBytes[1] -le 31) -or
    ($addressBytes[0] -eq 192 -and $addressBytes[1] -eq 168)
  if (!$isPrivateAddress) { throw "Enter an RFC1918 private IPv4 address. No files were downloaded." }

  $portText = (Read-KitInput "Host HTTP download port (1024-65535; default 8090)").Trim()
  if ([string]::IsNullOrWhiteSpace($portText)) { $portText = "8090" }
  $port = 0
  if (![int]::TryParse($portText, [ref]$port) -or $port -lt 1024 -or $port -gt 65535 -or $portText -cne [string]$port) {
    throw "Enter a canonical TCP port from 1024 through 65535. No files were downloaded."
  }

  $installerName = (Read-KitInput "Installer filename (expected: $expectedInstallerName)").Trim()
  if ([string]::IsNullOrWhiteSpace($installerName)) { $installerName = $expectedInstallerName }
  if ($installerName -cnotmatch '\ARemoteAssist_[A-Za-z0-9][A-Za-z0-9.+-]*_x64-setup\.exe\z' -or
      $installerName -cne $expectedInstallerName) {
    throw "Installer filename must exactly match this package version ($expectedInstallerName). No files were downloaded."
  }

  $installerHash = (Read-KitInput "Installer SHA-256 from a separate trusted channel (64 hex characters)").Trim()
  if ($installerHash -cnotmatch '\A[0-9a-fA-F]{64}\z') {
    throw "The independently supplied installer SHA-256 must contain exactly 64 hexadecimal characters. No files were downloaded."
  }
  $certificateHash = (Read-KitInput "Public CA SHA-256 from a separate trusted channel (64 hex characters)").Trim()
  if ($certificateHash -cnotmatch '\A[0-9a-fA-F]{64}\z') {
    throw "The independently supplied CA SHA-256 must contain exactly 64 hexadecimal characters. No files were downloaded."
  }

  $defaultOutputDirectory = Join-Path (Get-Location).Path "RemoteAssist-LAN-download"
  $outputDirectory = (Read-KitInput "Output directory (default: $defaultOutputDirectory)").Trim()
  if ([string]::IsNullOrWhiteSpace($outputDirectory)) { $outputDirectory = $defaultOutputDirectory }
  $downloadUrl = "http://${address}:$port/"
  $arguments = @(
    "-DownloadUrl", $downloadUrl,
    "-InstallerName", $installerName,
    "-InstallerSha256", $installerHash,
    "-CertificateName", "ca.cert.cer",
    "-CertificateSha256", $certificateHash,
    "-OutputDirectory", $outputDirectory
  )

  Write-Host "The helper fetches only the installer and public CA, checks both independent SHA-256 values, and never installs the client or trusts the certificate. Existing destination files are not overwritten."
  if ($null -ne $LanDownloadInvoker) {
    & $LanDownloadInvoker $downloadScript $arguments | Out-Host
  } else {
    & $downloadScript @arguments | Out-Host
  }
}

function Invoke-KitLanCaTrustCheck {
  $trustCheckScript = Join-Path $kitRoot "scripts\check-lan-client-trust.ps1"
  if (!(Test-Path -LiteralPath $trustCheckScript -PathType Leaf)) {
    throw "The packaged LAN CA trust-check entry is missing. Check the Starter ZIP contents before continuing."
  }
  if (!(Test-KitPackage)) {
    throw "The Starter ZIP failed its read-only integrity check. No certificate trust check was run."
  }

  $manifest = Get-Content -LiteralPath (Join-Path $kitRoot "PACKAGE-MANIFEST.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$manifest.packageKind -cne "windows-starter") {
    throw "The package manifest does not describe a Windows Starter ZIP."
  }
  $trustCheckRecord = @($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq "scripts/check-lan-client-trust.ps1" })
  if ($trustCheckRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one LAN CA trust-check helper."
  }

  Write-Host "This is a read-only check for the current Windows user's trust store. It will not import or remove certificates."
  Write-Host "Enter the expected CA SHA-256 received through an independent trusted channel; do not copy it from the HTTP page, its manifest, or same-origin checksum file."
  $certificatePath = (Read-KitInput "Downloaded public CA certificate path (blank cancels)").Trim()
  if ([string]::IsNullOrWhiteSpace($certificatePath)) {
    Write-Host "LAN CA trust check cancelled. No certificate settings were changed."
    return
  }

  $expectedSha256 = (Read-KitInput "Independently verified CA SHA-256 (exactly 64 hexadecimal characters)").Trim()
  if ($expectedSha256 -cnotmatch '\A[0-9a-fA-F]{64}\z') {
    throw "The independently supplied CA SHA-256 must contain exactly 64 hexadecimal characters. No trust check was run."
  }

  $arguments = @("-CertificatePath", $certificatePath, "-ExpectedSha256", $expectedSha256)
  Write-Host "Checking the CA fingerprint, validity, and current-user trust status only; no trust changes will be made."
  if ($null -ne $LanCaTrustCheckInvoker) {
    & $LanCaTrustCheckInvoker $trustCheckScript $arguments | Out-Host
  } else {
    & $trustCheckScript @arguments | Out-Host
  }
}

function Invoke-KitLanPeerCheck {
  $peerCheckScript = Join-Path $kitRoot "scripts\check-lan-peer.ps1"
  if (!(Test-Path -LiteralPath $peerCheckScript -PathType Leaf)) {
    throw "The packaged LAN peer preflight entry is missing. Check the Starter ZIP contents before continuing."
  }
  if (!(Test-KitPackage)) {
    throw "The Starter ZIP failed its read-only integrity check. No peer preflight was run."
  }

  $manifest = Get-Content -LiteralPath (Join-Path $kitRoot "PACKAGE-MANIFEST.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$manifest.packageKind -cne "windows-starter") {
    throw "The package manifest does not describe a Windows Starter ZIP."
  }
  $peerCheckRecord = @($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq "scripts/check-lan-peer.ps1" })
  if ($peerCheckRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one LAN peer preflight helper."
  }

  Write-Host "This bounded peer preflight is read-only. It preserves normal HTTPS certificate validation and will not download files, change trust, start services, or connect a client."
  $hostAddress = (Read-KitInput "Host RFC1918 IPv4 address (canonical dotted-decimal form)").Trim()
  $parsedAddress = $null
  if ($hostAddress -notmatch '\A[0-9]{1,3}(?:\.[0-9]{1,3}){3}\z' -or
    ![System.Net.IPAddress]::TryParse($hostAddress, [ref]$parsedAddress) -or
    $parsedAddress.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or
    $parsedAddress.ToString() -cne $hostAddress) {
    throw "Enter a canonical RFC1918 IPv4 address. No peer preflight was run."
  }
  $addressBytes = $parsedAddress.GetAddressBytes()
  $isPrivateAddress = $addressBytes[0] -eq 10 -or
    ($addressBytes[0] -eq 172 -and $addressBytes[1] -ge 16 -and $addressBytes[1] -le 31) -or
    ($addressBytes[0] -eq 192 -and $addressBytes[1] -eq 168)
  if (!$isPrivateAddress) {
    throw "Enter an RFC1918 private IPv4 address. No peer preflight was run."
  }

  $httpsPortText = (Read-KitInput "Host HTTPS port (default 8443)").Trim()
  if ([string]::IsNullOrEmpty($httpsPortText)) { $httpsPortText = "8443" }
  $httpsPort = 0
  if (![int]::TryParse($httpsPortText, [ref]$httpsPort) -or
    $httpsPort -lt 1 -or $httpsPort -gt 65535 -or
    $httpsPortText -cne [string]$httpsPort) {
    throw "Enter a canonical HTTPS port from 1 through 65535. No peer preflight was run."
  }

  $downloadPortText = (Read-KitInput "Optional HTTP download port (blank omits download checks; otherwise 1024-65535)").Trim()
  $downloadPort = $null
  if (![string]::IsNullOrEmpty($downloadPortText)) {
    $parsedDownloadPort = 0
    if (![int]::TryParse($downloadPortText, [ref]$parsedDownloadPort) -or
      $parsedDownloadPort -lt 1024 -or $parsedDownloadPort -gt 65535 -or
      $downloadPortText -cne [string]$parsedDownloadPort) {
      throw "Enter a canonical HTTP download port from 1024 through 65535, or leave it blank. No peer preflight was run."
    }
    $downloadPort = $parsedDownloadPort
  }

  $timeoutSeconds = 30
  $serverUrl = "https://$hostAddress`:$httpsPort/"
  $arguments = @("-ServerUrl", $serverUrl, "-TimeoutSeconds", [string]$timeoutSeconds)
  if ($null -ne $downloadPort) {
    $arguments += @("-DownloadUrl", "http://$hostAddress`:$downloadPort/")
  }

  Write-Host "Running the read-only peer preflight in human-readable mode. A healthy result confirms checks from this computer only."
  if ($null -ne $LanPeerCheckInvoker) {
    & $LanPeerCheckInvoker $peerCheckScript $arguments | Out-Host
  } else {
    & $peerCheckScript @arguments | Out-Host
  }
}

function Invoke-KitLanDownloadedInstallerVerification {
  $downloadScript = Join-Path $kitRoot "scripts\download-lan-client.ps1"
  if (!(Test-Path -LiteralPath $downloadScript -PathType Leaf)) {
    throw "The packaged LAN download helper is missing. Check the Starter ZIP contents before continuing."
  }
  if (!(Test-KitPackage)) {
    throw "The Starter ZIP failed its read-only integrity check. No installer was started."
  }

  $manifest = Get-Content -LiteralPath (Join-Path $kitRoot "PACKAGE-MANIFEST.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$manifest.packageKind -cne "windows-starter" -or [string]::IsNullOrWhiteSpace([string]$manifest.applicationVersion)) {
    throw "The package manifest does not describe a versioned Windows Starter ZIP."
  }
  $downloadRecord = @($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq "scripts/download-lan-client.ps1" })
  if ($downloadRecord.Count -ne 1) {
    throw "The package manifest does not identify exactly one LAN download helper."
  }

  $expectedInstallerName = "RemoteAssist_{0}_x64-setup.exe" -f [string]$manifest.applicationVersion
  if ($expectedInstallerName -cnotmatch '\ARemoteAssist_[A-Za-z0-9][A-Za-z0-9.+-]*_x64-setup\.exe\z') {
    throw "The packaged client version cannot form a safe installer filename."
  }

  $installerInput = (Read-KitInput "Downloaded installer full path (blank cancels)").Trim()
  if ([string]::IsNullOrWhiteSpace($installerInput)) {
    Write-Host "Installer verification cancelled. The installer was not started."
    return
  }
  if (![System.IO.Path]::IsPathRooted($installerInput) -or
    @([regex]::Matches($installerInput, '(?i)(^|[\\/])\.\.(?:[\\/]|$)')).Count -gt 0) {
    throw "Enter a rooted installer path without directory traversal. The installer was not started."
  }
  try {
    $installerPath = [System.IO.Path]::GetFullPath($installerInput)
  } catch {
    throw "The installer path is invalid. The installer was not started."
  }
  if ([System.IO.Path]::GetFileName($installerPath) -cne $expectedInstallerName) {
    throw "The installer filename must exactly match the current package version ($expectedInstallerName). The installer was not started."
  }
  if (!(Test-Path -LiteralPath $installerPath -PathType Leaf)) {
    throw "The downloaded installer was not found. The installer was not started."
  }

  $expectedSha256 = (Read-KitInput "Installer SHA-256 from a separate trusted channel (64 hex characters)").Trim()
  if ($expectedSha256 -cnotmatch '\A[0-9a-fA-F]{64}\z') {
    throw "The independently supplied installer SHA-256 must contain exactly 64 hexadecimal characters. The installer was not started."
  }
  try {
    $actualSha256 = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
  } catch {
    throw "The downloaded installer could not be hashed. The installer was not started."
  }
  if (![string]::Equals($actualSha256, $expectedSha256, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "The downloaded installer SHA-256 does not match the independently supplied value. The installer was not started."
  }

  Write-Host ("Installer SHA-256 matched: {0}" -f $actualSha256)
  Write-Host ("Verified installer path: {0}" -f $installerPath)
  $runConfirmation = (Read-KitInput "Type RUN to open this installer interactively; any other answer cancels").Trim()
  if ($runConfirmation -cne "RUN") {
    Write-Host "Installer launch cancelled. The verified installer was not started."
    return
  }

  if ($null -ne $LanDownloadedInstallerInvoker) {
    & $LanDownloadedInstallerInvoker $installerPath
  } else {
    Start-Process -FilePath $installerPath
  }
  Write-Host "The verified installer was opened interactively. No silent installation or certificate trust change was requested."
}

function Invoke-KitMenuChoice([string]$Selection) {
  switch -CaseSensitive ($Selection) {
    "1" {
      Write-Host "Self-hosted setup and operations: configure, start, check status, diagnose, or stop."
      Invoke-KitManageMenu | Out-Host
    }
    "2" {
      Start-KitPortableClient
      Write-Host "The portable client was started."
    }
    "3" { Show-KitGuide }
    "4" { [void](Test-KitPackage) }
    "5" { Show-KitClientAddress }
    "6" {
      Copy-KitClientAddress
    }
    "7" {
      Start-KitInstaller
      Write-Host "The selected Windows installer was started."
    }
    "9" { Invoke-KitLanDiagnostics }
    "10" { Invoke-KitLanDownload }
    "11" { Invoke-KitLanCaTrustCheck }
    "12" { Invoke-KitLanPeerCheck }
    "13" { Invoke-KitLanDownloadedInstallerVerification }
    "0" { return $false }
    default { Write-Host "Choose 0 through 13." }
  }
  return $true
}

switch ($Action) {
  "Check" {
    if (!(Test-KitPackage)) { throw "Windows kit package check failed." }
    return
  }
  "Guide" {
    Show-KitGuide
    return
  }
  "Menu" {
    while ($true) {
      Write-Host ""
      Write-Host "RemoteAssist Windows starter"
      Write-Host "1. Configure, start, check status, diagnose, or stop the self-hosted server"
      Write-Host "2. Start the portable client (SHA-256 checked first)"
      Write-Host "3. Read the first-run guide"
      Write-Host "4. Check package files and client hashes (read-only)"
      Write-Host "5. Show the configured client HTTPS address (read-only)"
      Write-Host "6. Copy the configured client HTTPS address to the clipboard"
      Write-Host "7. Install the Windows client (interactive; select this option to open the installer)"
      Write-Host "8. Start a LAN test host (explicit; validates the package, asks for a listed private IP, and runs until Ctrl+C)"
      Write-Host "9. Check LAN network and firewall status (read-only; does not start or stop services)"
      Write-Host "10. Download and verify a LAN installer and public CA (no install or trust changes)"
      Write-Host "11. Check the downloaded LAN CA fingerprint and current-user trust (read-only; no trust changes)"
      Write-Host "12. Check a LAN peer's HTTPS health and optional download page (read-only; no downloads or trust changes)"
      Write-Host "13. Recheck a downloaded LAN installer SHA-256, then explicitly open it for interactive installation"
      Write-Host "0. Exit"

      $selection = (Read-KitInput "Select an action").Trim()
      try {
        if ($selection -ceq "8") {
          Start-KitLanHost | Out-Host
          continue
        }
        if (!(Invoke-KitMenuChoice $selection)) { break }
      } catch {
        $message = ([string]$_.Exception.Message) -replace '[\r\n]+', ' '
        Write-Host ("ERROR: {0}" -f $message)
        Write-Host "The selected action did not complete; the menu remains available."
      }
    }
  }
}
