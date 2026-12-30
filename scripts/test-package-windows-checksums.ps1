param(
  [switch]$StaleInstallerOnly
)

$ErrorActionPreference = "Stop"

$temporaryRoot = Join-Path $env:TEMP ("remoteassist-package-checksum-test-" + [Guid]::NewGuid().ToString("N"))
$resolvedTemporaryRoot = [System.IO.Path]::GetFullPath($temporaryRoot)
$resolvedTempDirectory = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (!$resolvedTemporaryRoot.StartsWith($resolvedTempDirectory, [StringComparison]::OrdinalIgnoreCase)) {
  throw "The package checksum fixture path is outside the system temporary directory."
}

$previousNpmCommand = Get-Item Function:\global:npm -ErrorAction SilentlyContinue
$previousMode = [Environment]::GetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", "Process")
$previousPortablePath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_PATH", "Process")
$previousInstallerPath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_PATH", "Process")
$previousPortableContent = [Environment]::GetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_CONTENT", "Process")
$previousInstallerContent = [Environment]::GetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_CONTENT", "Process")
$previousSummaryPath = [Environment]::GetEnvironmentVariable("GITHUB_STEP_SUMMARY", "Process")
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

try {
  $scriptsDirectory = Join-Path $resolvedTemporaryRoot "scripts"
  $tauriRoot = Join-Path $resolvedTemporaryRoot "src-tauri"
  $portableDirectory = Join-Path $tauriRoot "target\release"
  $installerDirectory = Join-Path $portableDirectory "bundle\nsis"
  New-Item -ItemType Directory -Path $scriptsDirectory, $installerDirectory -Force | Out-Null

  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "package-windows.ps1") -Destination (Join-Path $scriptsDirectory "package-windows.ps1")
  Set-Content -LiteralPath (Join-Path $tauriRoot "tauri.conf.json") -Value '{"version":"0.15.1-alpha"}' -NoNewline

  $portablePath = Join-Path $portableDirectory "remoteassist.exe"
  $installerPath = Join-Path $installerDirectory "RemoteAssist_0.15.1-alpha_x64-setup.exe"
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_PATH", $portablePath, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_PATH", $installerPath, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", "success", "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_CONTENT", "synthetic portable build one", "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_CONTENT", "synthetic installer build one", "Process")
  Remove-Item Env:GITHUB_STEP_SUMMARY -ErrorAction SilentlyContinue

  Set-Item Function:\global:npm -Value {
    if ($env:REMOTEASSIST_PACKAGE_TEST_MODE -eq "failure") {
      $global:LASTEXITCODE = 17
      return
    }
    if ($env:REMOTEASSIST_PACKAGE_TEST_MODE -ne "stale-portable") {
      [System.IO.File]::WriteAllText($env:REMOTEASSIST_PACKAGE_TEST_PORTABLE_PATH, $env:REMOTEASSIST_PACKAGE_TEST_PORTABLE_CONTENT, [System.Text.Encoding]::ASCII)
    }
    if ($env:REMOTEASSIST_PACKAGE_TEST_MODE -ne "missing-installer" -and $env:REMOTEASSIST_PACKAGE_TEST_MODE -ne "stale-installer") {
      [System.IO.File]::WriteAllText($env:REMOTEASSIST_PACKAGE_TEST_INSTALLER_PATH, $env:REMOTEASSIST_PACKAGE_TEST_INSTALLER_CONTENT, [System.Text.Encoding]::ASCII)
    }
    $global:LASTEXITCODE = 0
  }

  $packageScript = Join-Path $scriptsDirectory "package-windows.ps1"
  & $packageScript *> $null
  $portableHash = (Get-FileHash -LiteralPath $portablePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $portableSidecar = Get-Content -LiteralPath "$portablePath.sha256" -Raw
  $installerSidecar = Get-Content -LiteralPath "$installerPath.sha256" -Raw
  if ($portableSidecar -cne "$portableHash  remoteassist.exe") { throw "The portable sidecar does not match the generated artifact and basename." }
  if ($installerSidecar -cne "$installerHash  RemoteAssist_0.15.1-alpha_x64-setup.exe") { throw "The NSIS sidecar does not match the generated artifact and basename." }
  Write-Host "PASS successful build writes matching portable and NSIS SHA-256 sidecars"

  $previousPortableHash = $portableHash
  $previousInstallerHash = $installerHash
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_CONTENT", "synthetic portable build two", "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_CONTENT", "synthetic installer build two", "Process")
  & $packageScript *> $null
  $portableHash = (Get-FileHash -LiteralPath $portablePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($portableHash -ceq $previousPortableHash -or $installerHash -ceq $previousInstallerHash) { throw "Changing artifact content did not change both computed hashes." }
  if ((Get-Content -LiteralPath "$portablePath.sha256" -Raw) -cne "$portableHash  remoteassist.exe") { throw "The portable sidecar was not replaced after rebuilding." }
  if ((Get-Content -LiteralPath "$installerPath.sha256" -Raw) -cne "$installerHash  RemoteAssist_0.15.1-alpha_x64-setup.exe") { throw "The NSIS sidecar was not replaced after rebuilding." }
  Write-Host "PASS a subsequent build replaces both sidecars when artifact bytes change"

  $portableHashBeforeStaleInstaller = $portableHash
  $installerHashBeforeStaleInstaller = $installerHash
  $portableSidecarBeforeStaleInstaller = Get-Content -LiteralPath "$portablePath.sha256" -Raw
  $installerSidecarBeforeStaleInstaller = Get-Content -LiteralPath "$installerPath.sha256" -Raw
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", "stale-installer", "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_CONTENT", "synthetic portable build with stale installer", "Process")
  $staleInstallerFailureSeen = $false
  try {
    & $packageScript *> $null
  } catch {
    if ($_.Exception.Message -notmatch "did not refresh the existing NSIS installer") { throw }
    $staleInstallerFailureSeen = $true
  }
  if (!$staleInstallerFailureSeen) { throw "A new portable artifact with a stale NSIS installer was not rejected." }
  $portableHash = (Get-FileHash -LiteralPath $portablePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($portableHash -ceq $portableHashBeforeStaleInstaller) { throw "The stale-installer mock did not produce a new portable artifact." }
  if ($installerHash -cne $installerHashBeforeStaleInstaller) { throw "The stale NSIS installer unexpectedly changed during the mock build." }
  if ((Get-Content -LiteralPath "$portablePath.sha256" -Raw) -cne $portableSidecarBeforeStaleInstaller) { throw "A stale NSIS installer modified the portable sidecar." }
  if ((Get-Content -LiteralPath "$installerPath.sha256" -Raw) -cne $installerSidecarBeforeStaleInstaller) { throw "A stale NSIS installer refreshed the installer sidecar." }
  Write-Host "PASS a stale existing NSIS installer is rejected without changing either sidecar"

  $portableHashBeforeStalePortable = $portableHash
  $installerHashBeforeStalePortable = $installerHash
  $portableSidecarBeforeStalePortable = Get-Content -LiteralPath "$portablePath.sha256" -Raw
  $installerSidecarBeforeStalePortable = Get-Content -LiteralPath "$installerPath.sha256" -Raw
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", "stale-portable", "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_CONTENT", "synthetic installer build with stale portable", "Process")
  $stalePortableFailureSeen = $false
  try {
    & $packageScript *> $null
  } catch {
    if ($_.Exception.Message -notmatch "did not refresh the existing portable executable") { throw }
    $stalePortableFailureSeen = $true
  }
  if (!$stalePortableFailureSeen) { throw "An existing portable artifact that was not rebuilt was not rejected." }
  $portableHash = (Get-FileHash -LiteralPath $portablePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($portableHash -cne $portableHashBeforeStalePortable) { throw "The stale portable mock unexpectedly changed the portable artifact." }
  if ($installerHash -ceq $installerHashBeforeStalePortable) { throw "The stale portable mock did not produce a new NSIS artifact." }
  if ((Get-Content -LiteralPath "$portablePath.sha256" -Raw) -cne $portableSidecarBeforeStalePortable) { throw "A stale portable artifact modified the portable sidecar." }
  if ((Get-Content -LiteralPath "$installerPath.sha256" -Raw) -cne $installerSidecarBeforeStalePortable) { throw "A stale portable artifact refreshed the installer sidecar." }
  Write-Host "PASS a stale existing portable executable is rejected without changing either sidecar"
  if ($StaleInstallerOnly) { return }

  $portableSidecarBeforeMissingArtifact = Get-Content -LiteralPath "$portablePath.sha256" -Raw
  $installerSidecarBeforeMissingArtifact = Get-Content -LiteralPath "$installerPath.sha256" -Raw
  Remove-Item -LiteralPath $installerPath -Force
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", "missing-installer", "Process")
  $missingArtifactFailureSeen = $false
  try {
    & $packageScript *> $null
  } catch {
    if ($_.Exception.Message -notmatch "did not produce both expected artifacts") { throw }
    $missingArtifactFailureSeen = $true
  }
  if (!$missingArtifactFailureSeen) { throw "A build with a missing NSIS artifact was not rejected." }
  if ((Get-Content -LiteralPath "$portablePath.sha256" -Raw) -cne $portableSidecarBeforeMissingArtifact) { throw "A missing artifact modified the portable sidecar." }
  if ((Get-Content -LiteralPath "$installerPath.sha256" -Raw) -cne $installerSidecarBeforeMissingArtifact) { throw "A missing artifact modified the NSIS sidecar." }
  Write-Host "PASS a build missing the NSIS artifact preserves both existing sidecars"

  $portableSidecarBeforeFailure = Get-Content -LiteralPath "$portablePath.sha256" -Raw
  $installerSidecarBeforeFailure = Get-Content -LiteralPath "$installerPath.sha256" -Raw
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", "failure", "Process")
  $expectedFailureSeen = $false
  try {
    & $packageScript *> $null
  } catch {
    if ($_.Exception.Message -notmatch "Windows package build failed \(exit 17\)\.") { throw }
    $expectedFailureSeen = $true
  }
  if (!$expectedFailureSeen) { throw "The mock build failure did not propagate from the package script." }
  if ((Get-Content -LiteralPath "$portablePath.sha256" -Raw) -cne $portableSidecarBeforeFailure) { throw "A failed build modified the portable sidecar." }
  if ((Get-Content -LiteralPath "$installerPath.sha256" -Raw) -cne $installerSidecarBeforeFailure) { throw "A failed build modified the NSIS sidecar." }
  Write-Host "PASS a failed build preserves both existing sidecars"
} finally {
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_MODE", $previousMode, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_PATH", $previousPortablePath, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_PATH", $previousInstallerPath, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_PORTABLE_CONTENT", $previousPortableContent, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PACKAGE_TEST_INSTALLER_CONTENT", $previousInstallerContent, "Process")
  [Environment]::SetEnvironmentVariable("GITHUB_STEP_SUMMARY", $previousSummaryPath, "Process")
  $global:LASTEXITCODE = $previousLastExitCode
  if ($previousNpmCommand) {
    Set-Item Function:\global:npm -Value $previousNpmCommand.ScriptBlock
  } else {
    Remove-Item Function:\global:npm -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $resolvedTemporaryRoot) {
    Remove-Item -LiteralPath $resolvedTemporaryRoot -Recurse -Force
  }
}
