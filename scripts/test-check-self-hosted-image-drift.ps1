[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "check-self-hosted-image-drift.ps1"
$sourceHealth = Join-Path $PSScriptRoot "self-hosted-health.ps1"
foreach ($path in @($sourceScript, $sourceHealth)) {
  if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required image-drift source is missing." }
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-image-drift-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureEnv = Join-Path $fixtureDeploy ".env"
$fixtureCompose = Join-Path $fixtureDeploy "docker-compose.yml"
$fixtureScript = Join-Path $fixtureScripts "check-self-hosted-image-drift.ps1"
$callLog = Join-Path $fixtureRoot "docker-calls.log"
$passCount = 0

function Assert-ImageDriftFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Get-ImageDriftJson([string]$Text, [string]$CaseName) {
  try {
    $document = ConvertFrom-Json -InputObject $Text -ErrorAction Stop
  } catch {
    throw "${CaseName}: checker did not emit one valid JSON document: $Text"
  }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  Assert-ImageDriftFixture (($properties -join ",") -ceq "configuredImageCount,error,healthy,runningImageCount,status") "${CaseName}: unexpected JSON fields."
  return $document
}

function Invoke-ImageDriftCase([string]$CaseName) {
  if (Test-Path -LiteralPath $callLog) { Remove-Item -LiteralPath $callLog -Force }
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$fixtureScript`" -EnvFile `"$fixtureEnv`" -ComposeFile `"$fixtureCompose`" -ProjectName image-drift-test -Json"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $pathSeparator = [System.IO.Path]::PathSeparator
  $startInfo.EnvironmentVariables["PATH"] = $fixtureBin + $pathSeparator + (Join-Path $env:SystemRoot "System32")
  $startInfo.EnvironmentVariables["REMOTEASSIST_IMAGE_CASE"] = $CaseName
  $startInfo.EnvironmentVariables["REMOTEASSIST_IMAGE_CALL_LOG"] = $callLog

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the image-drift fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      Stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
      Stderr = $stderrTask.GetAwaiter().GetResult().Trim()
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-ImageDriftCalls([string]$CaseName, [string[]]$ExpectedPhases) {
  Assert-ImageDriftFixture (Test-Path -LiteralPath $callLog -PathType Leaf) "${CaseName}: fake Docker was not called."
  $lines = @([System.IO.File]::ReadAllLines($callLog) | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  $phases = @($lines | ForEach-Object {
    if ($_ -match '(?i)\bconfig\s+--images\b') { "config" }
    elseif ($_ -match '(?i)\bps\s+-q\b') { "containers" }
    elseif ($_ -match '(?i)^inspect\s') { "inspect" }
    else { "unexpected" }
  })
  Assert-ImageDriftFixture (($phases -join ",") -ceq ($ExpectedPhases -join ",")) "${CaseName}: unexpected Docker query phases: $($phases -join ',')"
  foreach ($line in $lines) {
    Assert-ImageDriftFixture ($line -notmatch '(?i)\b(up|down|start|stop|rm|create|remove|prune|pull|build)\b') "${CaseName}: Docker write command appeared: $line"
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureBin, $fixtureDeploy -Force | Out-Null
  [System.IO.File]::WriteAllText($fixtureEnv, "# synthetic; fixture verifier is a stub`n", [System.Text.Encoding]::ASCII)
  [System.IO.File]::WriteAllText($fixtureCompose, "services: { synthetic: {} }`n", [System.Text.Encoding]::ASCII)
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  Copy-Item -LiteralPath $sourceHealth -Destination (Join-Path $fixtureScripts "self-hosted-health.ps1")

  # The production verifier's path is script-relative. This stub accepts only
  # the fixture's existing files and avoids reading or validating real secrets.
  $verifierStub = @'
param([string]$EnvFile, [string]$ComposeFile, [string]$ProjectName)
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf) -or !(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) { exit 1 }
$global:LASTEXITCODE = 0
'@
  [System.IO.File]::WriteAllText((Join-Path $fixtureScripts "verify-deploy-config.ps1"), $verifierStub, [System.Text.Encoding]::ASCII)

  $dockerShim = Join-Path $fixtureBin "docker.cmd"
  $dockerBatch = @'
@echo off
setlocal
>>"%REMOTEASSIST_IMAGE_CALL_LOG%" echo %*
echo %* | findstr /I /C:"config --images" >nul
if not errorlevel 1 (
  if /I "%REMOTEASSIST_IMAGE_CASE%"=="config-error" (
    echo fake-docker-secret private-host-path 1>&2
    exit /b 37
  )
  if /I "%REMOTEASSIST_IMAGE_CASE%"=="drift" (
    echo registry.example/signaling:v1
    exit /b 0
  )
  echo registry.example/postgres:16
  echo registry.example/signaling:v1
  exit /b 0
)
echo %* | findstr /I /C:"ps -q" >nul
if not errorlevel 1 (
  echo 0123456789abcdef0123456789abcdef
  if /I not "%REMOTEASSIST_IMAGE_CASE%"=="drift" echo fedcba9876543210fedcba9876543210
  exit /b 0
)
if /I "%1"=="inspect" (
  if /I "%REMOTEASSIST_IMAGE_CASE%"=="drift" (
    echo "registry.example/signaling:v2"
    exit /b 0
  )
  echo "registry.example/postgres:16"
  echo "registry.example/signaling:v1"
  exit /b 0
)
exit /b 97
'@
  [System.IO.File]::WriteAllText($dockerShim, $dockerBatch, [System.Text.Encoding]::ASCII)

  $cases = @(
    @{ Name = "match"; ExitCode = 0; Status = "MATCH"; Healthy = $true; Configured = 2; Running = 2; Error = $null; Phases = @("config", "containers", "inspect") },
    @{ Name = "drift"; ExitCode = 1; Status = "DRIFT"; Healthy = $false; Configured = 1; Running = 1; Error = "image_drift"; Phases = @("config", "containers", "inspect") },
    @{ Name = "config-error"; ExitCode = 1; Status = "UNKNOWN"; Healthy = $false; Configured = 0; Running = 0; Error = "compose_config_query_failed"; Phases = @("config") }
  )

  foreach ($case in $cases) {
    $result = Invoke-ImageDriftCase $case.Name
    Assert-ImageDriftFixture (!$result.TimedOut) "$($case.Name): checker exceeded its 15-second fixture bound."
    Assert-ImageDriftFixture ($null -ne $result.ExitCode -and $result.ExitCode -eq $case.ExitCode) "$($case.Name): expected exit $($case.ExitCode), got $($result.ExitCode). output=$($result.Stdout), stderr=$($result.Stderr)"
    Assert-ImageDriftFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name): unexpected stderr: $($result.Stderr)"
    $document = Get-ImageDriftJson $result.Stdout $case.Name
    Assert-ImageDriftFixture ($document.status -ceq $case.Status -and $document.healthy -eq $case.Healthy -and
      $document.configuredImageCount -eq $case.Configured -and $document.runningImageCount -eq $case.Running -and
      $document.error -ceq $case.Error) "$($case.Name): output did not match the fixed result contract: $($result.Stdout)"
    Assert-ImageDriftFixture ($result.Stdout -notmatch "fake-docker-secret|private-host-path|registry\.example") "$($case.Name): image references or raw diagnostics leaked into output."
    Assert-ImageDriftCalls $case.Name $case.Phases
    $passCount++
    Write-Host "PASS $($case.Name): fixed JSON, redaction, and read-only Docker calls"
  }

  Write-Host ("PASS {0} image-drift cases" -f $passCount)
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if (!$resolvedFixtureRoot.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
      !$resolvedFixtureRoot.Contains("remoteassist-image-drift-test-")) {
    throw "Refusing to remove a temporary fixture outside the expected TEMP prefix."
  }
  if (Test-Path -LiteralPath $resolvedFixtureRoot) { Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force }
}
