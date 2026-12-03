$ErrorActionPreference = "Stop"

$packageScript = Join-Path $PSScriptRoot "package-windows.ps1"
$temporaryRoot = Join-Path $env:TEMP ("remoteassist-package-env-test-" + [Guid]::NewGuid().ToString("N"))
$resolvedTemporaryRoot = [System.IO.Path]::GetFullPath($temporaryRoot)
$resolvedTempDirectory = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (!$resolvedTemporaryRoot.StartsWith($resolvedTempDirectory, [StringComparison]::OrdinalIgnoreCase)) {
  throw "The package environment fixture path is outside the system temporary directory."
}

$capturePath = Join-Path $resolvedTemporaryRoot "lan-test-flag.txt"
$previousNpmCommand = Get-Item Function:\global:npm -ErrorAction SilentlyContinue
$previousLanTest = [Environment]::GetEnvironmentVariable("VITE_LAN_TEST", "Process")
$previousCapturePath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_PACKAGE_FLAG_CAPTURE", "Process")
$previousSummaryPath = [Environment]::GetEnvironmentVariable("GITHUB_STEP_SUMMARY", "Process")
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

try {
  New-Item -ItemType Directory -Path $resolvedTemporaryRoot | Out-Null
  Set-Item Function:\global:npm -Value {
    Set-Content -LiteralPath $env:REMOTEASSIST_TEST_PACKAGE_FLAG_CAPTURE -Value $env:VITE_LAN_TEST -NoNewline
    $global:LASTEXITCODE = 17
  }

  $env:REMOTEASSIST_TEST_PACKAGE_FLAG_CAPTURE = $capturePath
  Remove-Item Env:GITHUB_STEP_SUMMARY -ErrorAction SilentlyContinue

  $cases = @(
    [pscustomobject]@{ Name = "inherited true"; InitialValue = "true"; ExpectedRestoredValue = "true" },
    [pscustomobject]@{ Name = "unset"; InitialValue = $null; ExpectedRestoredValue = $null }
  )

  foreach ($case in $cases) {
    if ($null -eq $case.InitialValue) {
      Remove-Item Env:VITE_LAN_TEST -ErrorAction SilentlyContinue
    } else {
      $env:VITE_LAN_TEST = $case.InitialValue
    }
    Remove-Item -LiteralPath $capturePath -Force -ErrorAction SilentlyContinue

    $expectedBuildFailure = $false
    try {
      & $packageScript *> $null
    } catch {
      if ($_.Exception.Message -notmatch "Windows package build failed \(exit 17\)\.") { throw }
      $expectedBuildFailure = $true
    }
    if (!$expectedBuildFailure) { throw "The mock npm command did not fail as expected." }
    if (!(Test-Path -LiteralPath $capturePath -PathType Leaf)) { throw "The mock npm command did not record its environment." }

    $capturedLanTest = (Get-Content -LiteralPath $capturePath -Raw).Trim()
    if ($capturedLanTest -cne "false") {
      throw "Normal Windows packaging passed VITE_LAN_TEST='$capturedLanTest' to the build command."
    }

    $restoredLanTest = [Environment]::GetEnvironmentVariable("VITE_LAN_TEST", "Process")
    if ($restoredLanTest -cne $case.ExpectedRestoredValue) {
      throw "The package script did not restore the caller's VITE_LAN_TEST value for case '$($case.Name)'."
    }
    Write-Host "PASS normal Windows packaging disables LAN-test mode during the build and restores $($case.Name) state"
  }
} finally {
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_PACKAGE_FLAG_CAPTURE", $previousCapturePath, "Process")
  [Environment]::SetEnvironmentVariable("GITHUB_STEP_SUMMARY", $previousSummaryPath, "Process")
  [Environment]::SetEnvironmentVariable("VITE_LAN_TEST", $previousLanTest, "Process")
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
