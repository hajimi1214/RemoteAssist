[CmdletBinding()]
param([string]$PackagePath = "")

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$packageScript = Join-Path $PSScriptRoot "package-self-hosted-bundle.ps1"
if (!(Test-Path -LiteralPath $packageScript -PathType Leaf)) {
  throw "Self-hosted bundle packager was not found: $packageScript"
}

$ownsTempRoot = [string]::IsNullOrWhiteSpace($PackagePath)
$tempParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$tempRoot = if ($ownsTempRoot) { Join-Path $tempParent ("remoteassist-self-hosted-bundle-test-" + [Guid]::NewGuid().ToString("N")) } else { $null }
$outputZip = if ($ownsTempRoot) { Join-Path $tempRoot "RemoteAssist-SelfHosted-Windows-x64.zip" } else { [System.IO.Path]::GetFullPath($PackagePath) }
$checksumPath = $outputZip + ".sha256"
$assertionCount = 0

function Assert-True([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
  $script:assertionCount++
  Write-Host "PASS: $Message"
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

try {
  if ($ownsTempRoot) {
    New-Item -ItemType Directory -Path $tempRoot -ErrorAction Stop | Out-Null
    & $packageScript -OutputPath $outputZip
  }
  if (!(Test-Path -LiteralPath $outputZip -PathType Leaf)) {
    throw "Packager did not create its requested output ZIP."
  }
  Assert-True (Test-Path -LiteralPath $checksumPath -PathType Leaf) "packager writes the adjacent .sha256 sidecar"
  $checksumRecord = (Get-Content -LiteralPath $checksumPath -Raw).Trim()
  $checksumMatch = [regex]::Match($checksumRecord, "\A(?<hash>[0-9a-fA-F]{64})(?:\s+\*?(?<file>[^\s]+))?\z")
  Assert-True $checksumMatch.Success "sidecar contains one SHA-256 record"
  $actualSha256 = (Get-FileHash -LiteralPath $outputZip -Algorithm SHA256).Hash
  Assert-True ($checksumMatch.Groups["hash"].Value -ieq $actualSha256) "sidecar SHA-256 matches the ZIP contents"
  if ($checksumMatch.Groups["file"].Success) {
    Assert-True ($checksumMatch.Groups["file"].Value -ceq [System.IO.Path]::GetFileName($outputZip)) "sidecar names the generated ZIP"
  }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($outputZip)
  try {
    $entries = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $archive.Entries) {
      $normalized = $entry.FullName.Replace("\", "/")
      [void]$entries.Add($normalized)
    }
    $invalidPaths = @($entries | Where-Object {
      $_.StartsWith("/", [System.StringComparison]::Ordinal) -or
      $_ -match "\A[A-Za-z]:" -or
      $_ -match "(?:\A|/)\.\.(?:/|\z)"
    })
    Assert-True ($invalidPaths.Count -eq 0) "all archive entries use relative paths"

    $requiredEntries = @(
      "START-HERE.md",
      "PACKAGE-MANIFEST.json",
      "LICENSE",
      "LICENSES.md",
      "docs/third-party-components.csv",
      "docs/third-party-licenses/MPL-2.0.txt",
      "docs/public-server-deployment.md",
      "docs/database.md",
      "deploy/.env.example",
      "deploy/docker-compose.yml",
      "deploy/caddy/Caddyfile",
      "deploy/coturn/turnserver.conf.template",
      "deploy/postgres/10-remoteassist-roles.sh",
      "server/Dockerfile",
      "server/go.mod",
      "server/go.sum",
      "server/cmd/signaling/main.go",
      "server/cmd/migrate/main.go",
      "server/internal/database/migrations/005_access_token_version.sql",
      "server/third_party/libpq/go.mod",
      "server/third_party/libpq/LICENSE.md",
      "scripts/manage-self-hosted.ps1",
      "scripts/provision-admin.ps1",
      "scripts/new-self-hosted-env.ps1",
      "scripts/verify-deploy-config.ps1",
      "scripts/start-self-hosted.ps1",
      "scripts/start-selected-self-hosted.ps1",
      "scripts/restart-self-hosted.ps1",
      "scripts/reconcile-postgres-roles.ps1",
      "scripts/upgrade-self-hosted.ps1",
      "scripts/status-self-hosted.ps1",
      "scripts/report-self-hosted-resources.ps1",
      "scripts/check-public-server-dns.ps1",
      "scripts/compare-deploy-env.ps1",
      "scripts/check-self-hosted-image-drift.ps1",
      "scripts/check-self-hosted-storage.ps1",
      "scripts/check-postgres-backup-freshness.ps1",
      "scripts/logs-self-hosted.ps1",
      "scripts/stop-self-hosted.ps1",
      "scripts/self-hosted-health-endpoint-worker.ps1"
    )
    foreach ($requiredEntry in $requiredEntries) {
      Assert-True $entries.Contains($requiredEntry) "archive contains $requiredEntry"
    }

    $manifestJson = Get-ZipEntryText $archive "PACKAGE-MANIFEST.json"
    try {
      $manifest = $manifestJson | ConvertFrom-Json
    } catch {
      throw "The service-only package manifest is not valid JSON: $($_.Exception.Message)"
    }
    Assert-True ([int]$manifest.manifestVersion -eq 1) "service-only manifest uses version 1"
    Assert-True ([string]$manifest.packageKind -ceq "self-hosted") "service-only manifest identifies a self-hosted package"
    Assert-True (@($manifest.clientArtifacts).Count -eq 0) "service-only manifest has no client artifacts"
    foreach ($baselinePath in @(
      "scripts/manage-self-hosted.ps1",
      "scripts/start-self-hosted.ps1",
      "scripts/status-self-hosted.ps1",
      "scripts/reconcile-postgres-roles.ps1",
      "deploy/docker-compose.yml",
      "START-HERE.md"
    )) {
      Assert-True (@($manifest.serviceBaseline | Where-Object { [string]$_.path -ceq $baselinePath }).Count -eq 1) "service-only manifest records baseline $baselinePath"
    }
    Assert-True ([string]$manifest.integrity.signatureStatus -ceq "unsigned" -and [bool]$manifest.integrity.identityEstablished -eq $false) "service-only manifest states the unsigned integrity boundary"

    $startHereEntry = $archive.GetEntry("START-HERE.md")
    $startHereStream = $startHereEntry.Open()
    try {
      $startHereReader = [System.IO.StreamReader]::new($startHereStream, [System.Text.Encoding]::UTF8, $true)
      try { $startHere = $startHereReader.ReadToEnd() } finally { $startHereReader.Dispose() }
    } finally {
      $startHereStream.Dispose()
    }
    foreach ($entryCommand in @("manage-self-hosted.ps1")) {
      Assert-True $startHere.Contains($entryCommand) "START-HERE lists $entryCommand"
    }
    foreach ($menuAction in @("Configure", "Validate", "Start", "Start selected services", "Status", "Logs", "Restart signaling", "Upgrade signaling", "Stop")) {
      Assert-True $startHere.Contains("**$menuAction**") "START-HERE explains the $menuAction menu action"
    }

    Assert-True (!$entries.Contains("deploy/.env")) "archive excludes deploy/.env"
    Assert-True ((@($entries | Where-Object { $_ -match "(?:\A|/)\.git(?:/|\z)" })).Count -eq 0) "archive excludes Git metadata"
    Assert-True ((@($entries | Where-Object { $_ -match "(?i)(?:\A|/)(?:\.local|node_modules|target)(?:/|\z)" })).Count -eq 0) "archive excludes local state and build output"
    Assert-True ((@($entries | Where-Object { $_ -match "(?i)(?:\.db|\.sqlite(?:3)?|\.dump|\.bak)\z" })).Count -eq 0) "archive excludes local database and backup files"
    Assert-True ((@($entries | Where-Object { $_ -match "(?i)_test\.go\z" })).Count -eq 0) "archive excludes Go test sources"
    Assert-True ((@($entries | Where-Object { $_ -match "(?i)(?:\A|/)server/third_party/libpq/certs(?:/|\z)" })).Count -eq 0) "archive excludes libpq test certificate fixtures"
    Assert-True ((@($entries | Where-Object { $_ -match "(?i)\.(?:key|pem)\z" })).Count -eq 0) "archive excludes private-key and PEM files"
  } finally {
    $archive.Dispose()
  }

  Write-Host "Self-hosted bundle package assertions passed: $assertionCount"
} finally {
  $resolvedTempParent = [System.IO.Path]::GetFullPath($tempParent).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if ($ownsTempRoot) {
    $resolvedTempRoot = [System.IO.Path]::GetFullPath($tempRoot)
    if (!$resolvedTempRoot.StartsWith($resolvedTempParent, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Refusing to clean a test path outside the system temp directory."
    }
    if (Test-Path -LiteralPath $resolvedTempRoot) {
      Remove-Item -LiteralPath $resolvedTempRoot -Recurse -Force
    }
  }
}
