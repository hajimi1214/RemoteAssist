param(
  [string]$SignalingUrl = ""
)

$ErrorActionPreference = "Stop"
# Preserve the native tool's exit code for the explicit check below, including under PowerShell 7.3+.
$PSNativeCommandUseErrorActionPreference = $false
if ($SignalingUrl) {
  $serviceUri = $null
  if (![Uri]::TryCreate($SignalingUrl, [UriKind]::Absolute, [ref]$serviceUri) -or $serviceUri.Scheme -ne "https" -or $serviceUri.UserInfo -or $serviceUri.Query -or $serviceUri.Fragment -or $serviceUri.AbsolutePath -ne "/") { throw "SignalingUrl must be an HTTPS service origin without credentials, paths or parameters." }
}

$root = Split-Path -Parent $PSScriptRoot
$tauriConfig = Get-Content (Join-Path $root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
$version = $tauriConfig.version
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
$previousPath = $env:PATH
$previousSignalingUrl = $env:VITE_SIGNALING_URL
$previousLanTest = [Environment]::GetEnvironmentVariable("VITE_LAN_TEST", "Process")
$env:PATH = "$cargoBin;$env:PATH"
$env:VITE_SIGNALING_URL = $SignalingUrl
$env:VITE_LAN_TEST = "false"
$portable = Join-Path $root "src-tauri\target\release\remoteassist.exe"
$installer = Join-Path $root ("src-tauri\target\release\bundle\nsis\RemoteAssist_{0}_x64-setup.exe" -f $version)

Push-Location $root
try {
  $portableLastWriteTimeUtcBeforeBuild = $null
  $installerLastWriteTimeUtcBeforeBuild = $null
  if (Test-Path -LiteralPath $portable -PathType Leaf) {
    $portableLastWriteTimeUtcBeforeBuild = (Get-Item -LiteralPath $portable).LastWriteTimeUtc
  }
  if (Test-Path -LiteralPath $installer -PathType Leaf) {
    $installerLastWriteTimeUtcBeforeBuild = (Get-Item -LiteralPath $installer).LastWriteTimeUtc
  }
  npm run tauri:build
  if ($LASTEXITCODE -ne 0) { throw "Windows package build failed (exit $LASTEXITCODE)." }
  if (!(Test-Path -LiteralPath $portable) -or !(Test-Path -LiteralPath $installer)) {
    throw "Windows package build did not produce both expected artifacts."
  }
  if ($null -ne $portableLastWriteTimeUtcBeforeBuild -and (Get-Item -LiteralPath $portable).LastWriteTimeUtc -le $portableLastWriteTimeUtcBeforeBuild) {
    throw "Windows package build did not refresh the existing portable executable."
  }
  if ($null -ne $installerLastWriteTimeUtcBeforeBuild -and (Get-Item -LiteralPath $installer).LastWriteTimeUtc -le $installerLastWriteTimeUtcBeforeBuild) {
    throw "Windows package build did not refresh the existing NSIS installer."
  }
  $portableHash = (Get-FileHash -LiteralPath $portable -Algorithm SHA256).Hash.ToLowerInvariant()
  $installerHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($portableHash -notmatch '^[0-9a-f]{64}$' -or $installerHash -notmatch '^[0-9a-f]{64}$') {
    throw "Windows package build produced an invalid artifact hash."
  }
  [System.IO.File]::WriteAllText("$portable.sha256", "$portableHash  $([System.IO.Path]::GetFileName($portable))", [System.Text.Encoding]::ASCII)
  [System.IO.File]::WriteAllText("$installer.sha256", "$installerHash  $([System.IO.Path]::GetFileName($installer))", [System.Text.Encoding]::ASCII)
  Write-Host "Portable Windows EXE: $portable"
  Write-Host "Windows installer: $installer"
  Write-Host "Portable SHA-256: $portableHash"
  Write-Host "Installer SHA-256: $installerHash"
} catch {
  $line = $_.InvocationInfo.ScriptLineNumber
  $scriptName = Split-Path -Leaf $_.InvocationInfo.ScriptName
  $message = ([string]$_.Exception.Message) -replace '[\r\n]+', ' '
  $annotationMessage = ("Windows package script failed at $scriptName line $line. $message").Replace("%", "%25").Replace("`r", "%0D").Replace("`n", "%0A")
  Write-Output "::error title=Windows package build failed::$annotationMessage"
  $summaryPath = [Environment]::GetEnvironmentVariable("GITHUB_STEP_SUMMARY", "Process")
  if (![string]::IsNullOrWhiteSpace($summaryPath)) {
    try {
      [System.IO.File]::AppendAllText($summaryPath, "Windows package script failed at $scriptName line $line. $message`n", [System.Text.UTF8Encoding]::new($false))
    } catch {
      Write-Warning "Could not append Windows package failure context to the GitHub Step Summary."
    }
  }
  throw
} finally {
  Pop-Location
  $env:PATH = $previousPath
  $env:VITE_SIGNALING_URL = $previousSignalingUrl
  if ($null -eq $previousLanTest) {
    Remove-Item Env:VITE_LAN_TEST -ErrorAction SilentlyContinue
  } else {
    $env:VITE_LAN_TEST = $previousLanTest
  }
}
