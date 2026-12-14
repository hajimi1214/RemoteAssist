[CmdletBinding()]
param(
  [ValidateSet("Menu", "Check", "Guide")]
  [string]$Action = "Menu",
  [scriptblock]$InputProvider,
  [scriptblock]$ManageInvoker,
  [scriptblock]$ClientLauncher,
  [scriptblock]$InstallerLauncher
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
  foreach ($requiredPath in $requiredBaseline) {
    if (!($baseline | Where-Object { [string]$_.path -ceq $requiredPath })) {
      Write-Host "FAIL: manifest_baseline_missing"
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
    "0" { return $false }
    default { Write-Host "Choose 0, 1, 2, 3, 4, 5, 6, or 7." }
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
      Write-Host "0. Exit"

      $selection = (Read-KitInput "Select an action").Trim()
      try {
        if (!(Invoke-KitMenuChoice $selection)) { break }
      } catch {
        $message = ([string]$_.Exception.Message) -replace '[\r\n]+', ' '
        Write-Host ("ERROR: {0}" -f $message)
        Write-Host "The selected action did not complete; the menu remains available."
      }
    }
  }
}
