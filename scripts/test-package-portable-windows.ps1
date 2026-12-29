$ErrorActionPreference = "Stop"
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
  [System.IO.File]::WriteAllBytes($executablePath, [byte[]](0x4d, 0x5a, 0x52, 0x41, 0x2d, 0x50, 0x4f, 0x52, 0x54, 0x41, 0x42, 0x4c, 0x45))

  $packageScript = Join-Path $PSScriptRoot "package-portable-windows.ps1"
  & $packageScript -ExecutablePath $executablePath -OutputPath $outputPath
  if (!(Test-Path -LiteralPath $outputPath -PathType Leaf) -or !(Test-Path -LiteralPath "$outputPath.sha256" -PathType Leaf)) {
    throw "Portable package or checksum sidecar was not created."
  }
  $hash = (Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $expectedSidecar = "$hash  $([System.IO.Path]::GetFileName($outputPath))"
  if ((Get-Content -LiteralPath "$outputPath.sha256" -Raw) -cne $expectedSidecar) {
    throw "Portable checksum does not match the generated ZIP and basename."
  }

  Expand-Archive -LiteralPath $outputPath -DestinationPath $extractPath
  foreach ($relativePath in @("RemoteAssist.exe", "README-Portable.txt", "LICENSE", "LICENSES.md", "docs/third-party-components.csv", "docs/third-party-licenses/MPL-2.0.txt")) {
    if (!(Test-Path -LiteralPath (Join-Path $extractPath $relativePath) -PathType Leaf)) {
      throw "Portable package is missing $relativePath."
    }
  }
  if ((Get-FileHash -LiteralPath (Join-Path $extractPath "RemoteAssist.exe") -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $executablePath -Algorithm SHA256).Hash) {
    throw "Portable executable bytes differ from the selected build output."
  }
  $readme = Get-Content -LiteralPath (Join-Path $extractPath "README-Portable.txt") -Raw
  foreach ($requiredText in @("WebView2 Runtime", "unsigned", "explicit user action", "not stored beside")) {
    if ($readme -notmatch [Regex]::Escape($requiredText)) { throw "Portable README is missing the $requiredText limitation or instruction." }
  }
  Write-Host "PASS portable ZIP includes the exact executable, license inventory, honest runtime instructions and matching checksum"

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
} finally {
  if (Test-Path -LiteralPath $resolvedTemporaryRoot -PathType Container) { Remove-Item -LiteralPath $resolvedTemporaryRoot -Recurse -Force }
}
