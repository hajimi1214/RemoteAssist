param(
  [string]$PackagePath = "",
  [string]$ExpectedExecutablePath = (Join-Path (Join-Path $PSScriptRoot "..") "src-tauri/target/release/remoteassist.exe")
)

$ErrorActionPreference = "Stop"

function Assert-PortablePackage([string]$ArchivePath, [string]$ExpectedExecutable, [string]$ExtractPath) {
  if (!(Test-Path -LiteralPath $ArchivePath -PathType Leaf) -or !(Test-Path -LiteralPath "$ArchivePath.sha256" -PathType Leaf)) {
    throw "Portable package or checksum sidecar is missing."
  }
  if (!(Test-Path -LiteralPath $ExpectedExecutable -PathType Leaf)) { throw "Expected portable executable is missing." }
  $hash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $expectedSidecar = "$hash  $([System.IO.Path]::GetFileName($ArchivePath))"
  if ((Get-Content -LiteralPath "$ArchivePath.sha256" -Raw) -cne $expectedSidecar) {
    throw "Portable checksum does not match the generated ZIP and basename."
  }
  New-Item -ItemType Directory -Path $ExtractPath -Force | Out-Null
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractPath
  foreach ($relativePath in @("RemoteAssist.exe", "README-Portable.txt", "README-Portable-zh-CN.md", "LICENSE", "LICENSES.md", "docs/third-party-components.csv", "docs/third-party-licenses/MPL-2.0.txt")) {
    if (!(Test-Path -LiteralPath (Join-Path $ExtractPath $relativePath) -PathType Leaf)) {
      throw "Portable package is missing $relativePath."
    }
  }
  if ((Get-FileHash -LiteralPath (Join-Path $ExtractPath "RemoteAssist.exe") -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $ExpectedExecutable -Algorithm SHA256).Hash) {
    throw "Portable executable bytes differ from the selected build output."
  }
  $readme = Get-Content -LiteralPath (Join-Path $ExtractPath "README-Portable.txt") -Raw
  foreach ($requiredText in @("WebView2 Runtime", "unsigned", "explicit user action", "not stored beside", "Get-Content", "Get-FileHash")) {
    if ($readme -notmatch [Regex]::Escape($requiredText)) { throw "Portable README is missing the $requiredText limitation or instruction." }
  }
  $quickstartSource = Join-Path (Split-Path -Parent $PSScriptRoot) "docs/windows-portable-quickstart-zh-CN.md"
  if ((Get-FileHash -LiteralPath (Join-Path $ExtractPath "README-Portable-zh-CN.md") -Algorithm SHA256).Hash -cne
      (Get-FileHash -LiteralPath $quickstartSource -Algorithm SHA256).Hash) {
    throw "Packaged Chinese first-use guide differs from the reviewed source document."
  }
  $quickstart = Get-Content -LiteralPath (Join-Path $ExtractPath "README-Portable-zh-CN.md") -Raw
  $manualAction = [string]([char]0x624B) + [char]0x52A8
  $serviceTest = [string]([char]0x6D4B) + [char]0x8BD5
  if ($quickstart -notmatch $manualAction -or $quickstart -notmatch $serviceTest -or $quickstart -notmatch "Get-FileHash") {
    throw "Packaged Chinese guide is missing its manual service-validation steps."
  }
  Write-Host "PASS portable ZIP contents, executable bytes, runtime guidance and checksum"
}

$temporaryRoot = Join-Path $env:TEMP ("remoteassist-portable-package-test-" + [Guid]::NewGuid().ToString("N"))
$resolvedTemporaryRoot = [System.IO.Path]::GetFullPath($temporaryRoot)
$resolvedTempDirectory = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (!$resolvedTemporaryRoot.StartsWith($resolvedTempDirectory, [StringComparison]::OrdinalIgnoreCase)) {
  throw "Portable package test fixture is outside the system temporary directory."
}

try {
  New-Item -ItemType Directory -Path $resolvedTemporaryRoot -Force | Out-Null
  $executablePath = Join-Path $resolvedTemporaryRoot "remoteassist.exe"
  $outputPath = Join-Path $resolvedTemporaryRoot "RemoteAssist-Portable-Windows-x64.zip"
  $extractPath = Join-Path $resolvedTemporaryRoot "extracted"
  $executableBytes = [byte[]]::new(134)
  $executableBytes[0] = 0x4d
  $executableBytes[1] = 0x5a
  [System.Buffer]::BlockCopy([System.BitConverter]::GetBytes([int]128), 0, $executableBytes, 0x3c, 4)
  [System.Buffer]::BlockCopy([byte[]](0x50, 0x45, 0, 0, 0x64, 0x86), 0, $executableBytes, 128, 6)
  [System.IO.File]::WriteAllBytes($executablePath, $executableBytes)

  $packageScript = Join-Path $PSScriptRoot "package-portable-windows.ps1"
  & $packageScript -ExecutablePath $executablePath -OutputPath $outputPath
  if (!(Test-Path -LiteralPath $outputPath -PathType Leaf) -or !(Test-Path -LiteralPath "$outputPath.sha256" -PathType Leaf)) {
    throw "Portable package or checksum sidecar was not created."
  }
  $hash = (Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
  Assert-PortablePackage $outputPath $executablePath $extractPath

  $x86ExecutablePath = Join-Path $resolvedTemporaryRoot "remoteassist-x86.exe"
  $x86OutputPath = Join-Path $resolvedTemporaryRoot "RemoteAssist-Portable-x86.zip"
  $x86ExecutableBytes = [byte[]]$executableBytes.Clone()
  [System.Buffer]::BlockCopy([System.BitConverter]::GetBytes([UInt16]0x014c), 0, $x86ExecutableBytes, 132, 2)
  [System.IO.File]::WriteAllBytes($x86ExecutablePath, $x86ExecutableBytes)
  $x86Rejected = $false
  try {
    & $packageScript -ExecutablePath $x86ExecutablePath -OutputPath $x86OutputPath
  } catch {
    if ($_.Exception.Message -notmatch "not a Windows x64 PE executable") { throw }
    $x86Rejected = $true
  }
  if (!$x86Rejected -or (Test-Path -LiteralPath $x86OutputPath) -or (Test-Path -LiteralPath "$x86OutputPath.sha256")) {
    throw "A 32-bit input was not rejected before portable package creation."
  }
  Write-Host "PASS non-x64 PE input is rejected before archive creation"

  $previousHash = $hash
  $overwriteRejected = $false
  try {
    & $packageScript -ExecutablePath $executablePath -OutputPath $outputPath
  } catch {
    if ($_.Exception.Message -notmatch "Portable output already exists") { throw }
    $overwriteRejected = $true
  }
  if (!$overwriteRejected) { throw "Portable packaging unexpectedly overwrote an existing package." }
  if ((Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $previousHash) {
    throw "Rejected overwrite changed the existing portable package."
  }
  Write-Host "PASS existing portable packages are never overwritten implicitly"

  if (![string]::IsNullOrWhiteSpace($PackagePath)) {
    $actualPackage = [System.IO.Path]::GetFullPath($PackagePath)
    $actualExecutable = [System.IO.Path]::GetFullPath($ExpectedExecutablePath)
    Assert-PortablePackage $actualPackage $actualExecutable (Join-Path $resolvedTemporaryRoot "built-package")
    Write-Host "PASS built portable ZIP matches the Windows CI executable"
  }
} finally {
  if (Test-Path -LiteralPath $resolvedTemporaryRoot -PathType Container) { Remove-Item -LiteralPath $resolvedTemporaryRoot -Recurse -Force }
}
