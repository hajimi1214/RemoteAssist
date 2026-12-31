param(
  [string]$ExecutablePath = (Join-Path (Join-Path $PSScriptRoot "..") "src-tauri/target/release/remoteassist.exe"),
  [string]$OutputPath = (Join-Path (Join-Path $PSScriptRoot "..") "src-tauri/target/release/RemoteAssist-Portable-Windows-x64.zip")
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$executable = [System.IO.Path]::GetFullPath($ExecutablePath)
$output = [System.IO.Path]::GetFullPath($OutputPath)
$sidecar = "$output.sha256"
if (!(Test-Path -LiteralPath $executable -PathType Leaf)) { throw "Portable Windows executable is missing." }
if ((Test-Path -LiteralPath $output) -or (Test-Path -LiteralPath $sidecar)) { throw "Portable output already exists; choose a new output path." }

function Test-WindowsX64Executable([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    if ($stream.Length -lt 134) { return $false }
    $dosHeader = [byte[]]::new(64)
    if ($stream.Read($dosHeader, 0, $dosHeader.Length) -ne $dosHeader.Length -or
        $dosHeader[0] -ne 0x4d -or $dosHeader[1] -ne 0x5a) { return $false }
    $peOffset = [System.BitConverter]::ToInt32($dosHeader, 0x3c)
    if ($peOffset -lt 64 -or $peOffset -gt $stream.Length - 6) { return $false }
    $stream.Position = $peOffset
    $peHeader = [byte[]]::new(6)
    if ($stream.Read($peHeader, 0, $peHeader.Length) -ne $peHeader.Length) { return $false }
    return [System.BitConverter]::ToUInt32($peHeader, 0) -eq 0x00004550 -and
      [System.BitConverter]::ToUInt16($peHeader, 4) -eq 0x8664
  } finally {
    $stream.Dispose()
  }
}
if (!(Test-WindowsX64Executable $executable)) { throw "Portable input is not a Windows x64 PE executable." }

$requiredFiles = @(
  @{ Source = (Join-Path $root "LICENSE"); Relative = "LICENSE" },
  @{ Source = (Join-Path $root "LICENSES.md"); Relative = "LICENSES.md" },
  @{ Source = (Join-Path $root "docs/windows-portable-quickstart-zh-CN.md"); Relative = "README-Portable-zh-CN.md" },
  @{ Source = (Join-Path $root "docs/third-party-components.csv"); Relative = "docs/third-party-components.csv" },
  @{ Source = (Join-Path $root "docs/third-party-licenses/MPL-2.0.txt"); Relative = "docs/third-party-licenses/MPL-2.0.txt" }
)
foreach ($file in $requiredFiles) {
  if (!(Test-Path -LiteralPath $file.Source -PathType Leaf)) { throw "Portable package license input is missing: $($file.Relative)" }
}

$outputDirectory = Split-Path -Parent $output
New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
$temporaryRoot = Join-Path $env:TEMP ("remoteassist-portable-package-" + [Guid]::NewGuid().ToString("N"))
$resolvedTemporaryRoot = [System.IO.Path]::GetFullPath($temporaryRoot)
$resolvedTempDirectory = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (!$resolvedTemporaryRoot.StartsWith($resolvedTempDirectory, [StringComparison]::OrdinalIgnoreCase)) {
  throw "Portable staging path is outside the system temporary directory."
}
$temporaryArchive = Join-Path $outputDirectory ("." + [System.IO.Path]::GetFileName($output) + "." + [Guid]::NewGuid().ToString("N") + ".tmp.zip")
$temporarySidecar = "$temporaryArchive.sha256"
$publishedArchive = $false
try {
  $stage = Join-Path $resolvedTemporaryRoot "RemoteAssist-Portable-Windows-x64"
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  Copy-Item -LiteralPath $executable -Destination (Join-Path $stage "RemoteAssist.exe")
  foreach ($file in $requiredFiles) {
    $destination = Join-Path $stage $file.Relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Copy-Item -LiteralPath $file.Source -Destination $destination
  }

  $readme = @"
RemoteAssist portable Windows x64

This unsigned package contains the RemoteAssist executable and its license inventory.
Requires Windows 10/11 and an installed Microsoft Edge WebView2 Runtime. The runtime is not bundled.

Run RemoteAssist.exe visibly. Review the configured signaling service and sign in as required;
connections are started only after an explicit user action. The application does not silently
change the service address or automatically connect. Credentials and application data use the
current Windows user profile and are not stored beside this executable.

Before extracting, compare the adjacent SHA256 sidecar with the archive in PowerShell:
  Get-Content .RemoteAssist-Portable-Windows-x64.zip.sha256
  Get-FileHash .RemoteAssist-Portable-Windows-x64.zip -Algorithm SHA256
This package is unsigned; the sidecar is not a code signature.
"@
  [System.IO.File]::WriteAllText((Join-Path $stage "README-Portable.txt"), $readme.TrimStart(), [System.Text.UTF8Encoding]::new($false))
  Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $temporaryArchive -CompressionLevel Optimal
  $hash = (Get-FileHash -LiteralPath $temporaryArchive -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($hash -notmatch "^[0-9a-f]{64}$") { throw "Portable archive SHA-256 is invalid." }
  [System.IO.File]::WriteAllText($temporarySidecar, "$hash  $([System.IO.Path]::GetFileName($output))", [System.Text.Encoding]::ASCII)
  Move-Item -LiteralPath $temporaryArchive -Destination $output
  $publishedArchive = $true
  Move-Item -LiteralPath $temporarySidecar -Destination $sidecar
  Write-Host "Portable Windows package: $output"
  Write-Host "Portable Windows SHA-256: $hash"
} catch {
  if ($publishedArchive -and (Test-Path -LiteralPath $output -PathType Leaf)) { Remove-Item -LiteralPath $output -Force }
  throw
} finally {
  if (Test-Path -LiteralPath $temporaryArchive -PathType Leaf) { Remove-Item -LiteralPath $temporaryArchive -Force }
  if (Test-Path -LiteralPath $temporarySidecar -PathType Leaf) { Remove-Item -LiteralPath $temporarySidecar -Force }
  if (Test-Path -LiteralPath $resolvedTemporaryRoot -PathType Container) { Remove-Item -LiteralPath $resolvedTemporaryRoot -Recurse -Force }
}
