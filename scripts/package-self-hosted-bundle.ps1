[CmdletBinding()]
param(
  [string]$OutputPath = "",
  [switch]$IncludeWindowsClient
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutputPath)) {
  $defaultOutputName = if ($IncludeWindowsClient) { "RemoteAssist-Start-Windows-x64.zip" } else { "RemoteAssist-SelfHosted-Windows-x64.zip" }
  $OutputPath = Join-Path $root ("src-tauri\target\release\{0}" -f $defaultOutputName)
} elseif (![System.IO.Path]::IsPathRooted($OutputPath)) {
  $OutputPath = Join-Path $root $OutputPath
}
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$outputDirectory = Split-Path -Parent $OutputPath
if (!(Test-Path -LiteralPath $outputDirectory -PathType Container)) {
  New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
}

$guid = [Guid]::NewGuid().ToString("N")
$stagingRoot = Join-Path ([System.IO.Path]::GetTempPath()) "RemoteAssist-SelfHosted-$guid"
$zipTemporaryPath = Join-Path $outputDirectory ".$([System.IO.Path]::GetFileName($OutputPath)).$guid.tmp"
$sidecarPath = "$OutputPath.sha256"
$sidecarTemporaryPath = "$sidecarPath.$guid.tmp"

function Copy-BundleFile([string]$RelativePath, [string]$BundlePath = $RelativePath) {
  $source = Join-Path $root $RelativePath
  if (!(Test-Path -LiteralPath $source -PathType Leaf)) {
    throw "Required self-hosted bundle file is missing: $RelativePath"
  }
  $destination = Join-Path $stagingRoot $BundlePath
  $destinationDirectory = Split-Path -Parent $destination
  if (!(Test-Path -LiteralPath $destinationDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $destinationDirectory -Force | Out-Null
  }
  [System.IO.File]::Copy($source, $destination, $true)
}

function Copy-VerifiedWindowsClientFile([string]$SourceRelativePath, [string]$BundlePath) {
  $source = Join-Path $root $SourceRelativePath
  $sourceSidecar = "$source.sha256"
  $expectedBasename = [System.IO.Path]::GetFileName($source)
  if (!(Test-Path -LiteralPath $source -PathType Leaf)) {
    throw "Required Windows client package file is missing: $SourceRelativePath"
  }
  if (!(Test-Path -LiteralPath $sourceSidecar -PathType Leaf)) {
    throw "Required Windows client SHA-256 sidecar is missing: $SourceRelativePath.sha256"
  }

  $sidecarText = [System.IO.File]::ReadAllText($sourceSidecar).TrimEnd([char[]]@("`r", "`n"))
  if ($sidecarText -notmatch '^(?<hash>[0-9a-fA-F]{64})  (?<basename>[^\\/:]+)$') {
    throw "Windows client SHA-256 sidecar is malformed: $SourceRelativePath.sha256"
  }
  if ($Matches.basename -cne $expectedBasename) {
    throw "Windows client SHA-256 sidecar filename does not match: $SourceRelativePath.sha256"
  }

  $actualHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
  if ($actualHash -ine $Matches.hash) {
    throw "Windows client SHA-256 does not match its sidecar: $SourceRelativePath"
  }

  Copy-BundleFile $SourceRelativePath $BundlePath
  Copy-BundleFile "$SourceRelativePath.sha256" "$BundlePath.sha256"
}

function Test-ServerBuildContextFile([string]$RelativePath) {
  if ($RelativePath -in @("Dockerfile", "go.mod", "go.sum")) { return $true }
  if ($RelativePath -match '(?i)(^|\\)certs(\\|$)' -or $RelativePath -match '(?i)\.(_test\.go|key|pem|crt)$') { return $false }
  if ($RelativePath -match '(?i)\.go$') { return $RelativePath -notmatch '(?i)_test\.go$' }
  if ($RelativePath -match '^internal\\database\\migrations\\[^\\]+\.sql$') { return $true }
  if ($RelativePath -in @("third_party\libpq\go.mod", "third_party\libpq\README.md", "third_party\libpq\LICENSE.md")) { return $true }
  return $RelativePath -ceq "third_party\libpq-provenance\Apache-2.0.txt"
}

function Get-StagedManifestRecord([string]$RelativePath) {
  $normalizedPath = $RelativePath -replace '\\', '/'
  $source = Join-Path $stagingRoot ($normalizedPath -replace '/', '\')
  if (!(Test-Path -LiteralPath $source -PathType Leaf)) {
    throw "Cannot add missing staged file to PACKAGE-MANIFEST.json: $RelativePath"
  }
  $file = Get-Item -LiteralPath $source -Force
  return [ordered]@{
    path = $normalizedPath
    bytes = [int64]$file.Length
    sha256 = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
  }
}

try {
  New-Item -ItemType Directory -Path $stagingRoot -ErrorAction Stop | Out-Null

  foreach ($relativePath in @(
    "README.md",
    "README.zh-CN.md",
    "LICENSE",
    "LICENSES.md",
    "docs\self-hosted-bundle-quickstart.md",
    "docs\public-server-deployment.md",
    "docs\database.md",
    "docs\third-party-components.csv",
    "docs\third-party-licenses\MPL-2.0.txt",
    "deploy\docker-compose.yml",
    "deploy\.env.example",
    "deploy\caddy\Caddyfile",
    "deploy\coturn\turnserver.conf.template",
    "deploy\postgres\10-remoteassist-roles.sh",
    "scripts\new-self-hosted-env.ps1",
    "scripts\verify-deploy-config.ps1",
    "scripts\postgres-maintenance.ps1",
    "scripts\self-hosted-health.ps1",
    "scripts\self-hosted-health-endpoint.ps1",
    "scripts\self-hosted-health-endpoint-worker.ps1",
    "scripts\postgres-role-preflight.ps1",
    "scripts\reconcile-postgres-roles.ps1",
    "scripts\manage-self-hosted.ps1",
    "scripts\provision-admin.ps1",
    "scripts\start-self-hosted.ps1",
    "scripts\start-selected-self-hosted.ps1",
    "scripts\restart-self-hosted.ps1",
    "scripts\status-self-hosted.ps1",
    "scripts\report-self-hosted-resources.ps1",
    "scripts\check-public-server-dns.ps1",
    "scripts\compare-deploy-env.ps1",
    "scripts\check-self-hosted-image-drift.ps1",
    "scripts\check-self-hosted-storage.ps1",
    "scripts\check-postgres-backup-freshness.ps1",
    "scripts\logs-self-hosted.ps1",
    "scripts\stop-self-hosted.ps1",
    "scripts\backup-postgres.ps1",
    "scripts\verify-postgres-backup.ps1",
    "scripts\restore-postgres.ps1",
    "scripts\upgrade-postgres-roles.ps1",
    "scripts\upgrade-self-hosted.ps1"
  )) {
    $bundlePath = if ($relativePath -ceq "docs\self-hosted-bundle-quickstart.md") {
      if ($IncludeWindowsClient) { "SERVER-GUIDE.md" } else { "START-HERE.md" }
    } else {
      $relativePath
    }
    Copy-BundleFile $relativePath $bundlePath
  }

  if ($IncludeWindowsClient) {
    $tauriConfigPath = Join-Path $root "src-tauri\tauri.conf.json"
    if (!(Test-Path -LiteralPath $tauriConfigPath -PathType Leaf)) {
      throw "Tauri configuration is missing; cannot determine the Windows client version."
    }
    $tauriConfig = [System.IO.File]::ReadAllText($tauriConfigPath) | ConvertFrom-Json
    $clientVersion = [string]$tauriConfig.version
    if ([string]::IsNullOrWhiteSpace($clientVersion) -or $clientVersion -notmatch '^[A-Za-z0-9][A-Za-z0-9.+-]*$') {
      throw "Tauri configuration contains an invalid Windows client version."
    }

    Copy-BundleFile "scripts\Start-RemoteAssist.cmd" "Start-RemoteAssist.cmd"
    Copy-BundleFile "scripts\start-windows-kit.ps1" "scripts\start-windows-kit.ps1"
    Copy-BundleFile "docs\windows-first-run.zh-CN.txt" "docs\windows-first-run.zh-CN.txt"
    Copy-BundleFile "docs\windows-first-run.zh-CN.txt" "START-HERE.txt"

    # The packaged LAN path reuses the signed/versioned installer already in this
    # bundle. Include only the LAN scripts and support files used by that flow;
    # source-build entry points and test/private runtime files stay out.
    $windowsLanAssetPaths = @(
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
    foreach ($relativePath in $windowsLanAssetPaths) {
      Copy-BundleFile $relativePath
    }

    Copy-VerifiedWindowsClientFile "src-tauri\target\release\remoteassist.exe" "client\remoteassist.exe"
    $installerRelativePath = "src-tauri\target\release\bundle\nsis\RemoteAssist_${clientVersion}_x64-setup.exe"
    Copy-VerifiedWindowsClientFile $installerRelativePath "client\RemoteAssist_${clientVersion}_x64-setup.exe"
  }

  $serverRoot = Join-Path $root "server"
  $serverFiles = @(Get-ChildItem -LiteralPath $serverRoot -File -Recurse -Force)
  foreach ($serverFile in $serverFiles) {
    $relativePath = $serverFile.FullName.Substring($serverRoot.Length).TrimStart([char[]]@('\', '/'))
    if (Test-ServerBuildContextFile $relativePath) {
      $bundlePath = Join-Path "server" $relativePath
      $destination = Join-Path $stagingRoot $bundlePath
      $destinationDirectory = Split-Path -Parent $destination
      if (!(Test-Path -LiteralPath $destinationDirectory -PathType Container)) {
        New-Item -ItemType Directory -Path $destinationDirectory -Force | Out-Null
      }
      [System.IO.File]::Copy($serverFile.FullName, $destination, $true)
    }
  }

  $serverGuideName = if ($IncludeWindowsClient) { "SERVER-GUIDE.md" } else { "START-HERE.md" }
  $quickstart = [System.IO.File]::ReadAllText((Join-Path $stagingRoot $serverGuideName))
  if ($quickstart.Contains([char]0x1b)) { throw "$serverGuideName contains an unexpected terminal control character." }
  if (!(Test-Path -LiteralPath (Join-Path $stagingRoot "deploy\.env.example") -PathType Leaf)) {
    throw "The bundle must contain deploy/.env.example."
  }
  if (Test-Path -LiteralPath (Join-Path $stagingRoot "deploy\.env")) {
    throw "The runtime deploy/.env file must never be included in the bundle."
  }

  $baselinePaths = @(
    "scripts/manage-self-hosted.ps1",
    "scripts/start-self-hosted.ps1",
    "scripts/status-self-hosted.ps1",
    "scripts/reconcile-postgres-roles.ps1",
    "deploy/docker-compose.yml",
    $serverGuideName
  )
  $clientRecords = @()
  if ($IncludeWindowsClient) {
    $baselinePaths += $windowsLanAssetPaths
    $portableRecord = Get-StagedManifestRecord "client/remoteassist.exe"
    $installerName = (Get-ChildItem -LiteralPath (Join-Path $stagingRoot "client") -Filter "RemoteAssist_*_x64-setup.exe" -File | Select-Object -First 1).Name
    if ([string]::IsNullOrWhiteSpace($installerName)) {
      throw "Cannot add missing staged installer to PACKAGE-MANIFEST.json."
    }
    $installerRecord = Get-StagedManifestRecord ("client/{0}" -f $installerName)
    $clientRecords = @(
      [ordered]@{ kind = "portable"; path = $portableRecord.path; bytes = $portableRecord.bytes; sha256 = $portableRecord.sha256 },
      [ordered]@{ kind = "installer"; path = $installerRecord.path; bytes = $installerRecord.bytes; sha256 = $installerRecord.sha256 }
    )
  }
  $manifest = [ordered]@{
    manifestVersion = 1
    packageKind = if ($IncludeWindowsClient) { "windows-starter" } else { "self-hosted" }
    applicationVersion = if ($IncludeWindowsClient) { $clientVersion } else { $null }
    integrity = [ordered]@{
      algorithm = "SHA-256"
      signatureStatus = "unsigned"
      identityEstablished = $false
      note = "SHA-256 detects file changes but does not authenticate the publisher."
    }
    clientArtifacts = @($clientRecords)
    serviceBaseline = @($baselinePaths | ForEach-Object { Get-StagedManifestRecord $_ })
  }
  $manifestJson = $manifest | ConvertTo-Json -Depth 8
  [System.IO.File]::WriteAllText((Join-Path $stagingRoot "PACKAGE-MANIFEST.json"), $manifestJson + "`n", [System.Text.UTF8Encoding]::new($false))

  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $outputStream = [System.IO.File]::Open($zipTemporaryPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  try {
    $archive = [System.IO.Compression.ZipArchive]::new($outputStream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
    try {
      $stagedFiles = @(Get-ChildItem -LiteralPath $stagingRoot -File -Recurse -Force)
      foreach ($stagedFile in $stagedFiles) {
        $entryPath = $stagedFile.FullName.Substring($stagingRoot.Length).TrimStart([char[]]@('\', '/')) -replace '\\', '/'
        $entry = $archive.CreateEntry($entryPath, [System.IO.Compression.CompressionLevel]::Optimal)
        $entryStream = $entry.Open()
        try {
          $inputStream = [System.IO.File]::OpenRead($stagedFile.FullName)
          try { $inputStream.CopyTo($entryStream) } finally { $inputStream.Dispose() }
        } finally {
          $entryStream.Dispose()
        }
      }
    } finally {
      $archive.Dispose()
    }
  } finally {
    $outputStream.Dispose()
  }

  $sha256 = (Get-FileHash -LiteralPath $zipTemporaryPath -Algorithm SHA256).Hash.ToLowerInvariant()
  [System.IO.File]::WriteAllText($sidecarTemporaryPath, "$sha256  $([System.IO.Path]::GetFileName($OutputPath))`n", [System.Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $zipTemporaryPath -Destination $OutputPath -Force
  Move-Item -LiteralPath $sidecarTemporaryPath -Destination $sidecarPath -Force
  Write-Output "Self-hosted bundle: $OutputPath"
  Write-Output "SHA-256 manifest: $sidecarPath"
  Write-Output "SHA-256: $sha256"
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedStagingRoot = [System.IO.Path]::GetFullPath($stagingRoot)
  if ($resolvedStagingRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      [System.IO.Path]::GetFileName($resolvedStagingRoot) -ceq "RemoteAssist-SelfHosted-$guid") {
    Remove-Item -LiteralPath $resolvedStagingRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $zipTemporaryPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $sidecarTemporaryPath -Force -ErrorAction SilentlyContinue
}
