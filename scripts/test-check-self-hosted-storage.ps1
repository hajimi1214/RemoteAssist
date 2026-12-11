[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "check-self-hosted-storage.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "Self-hosted storage checker is missing."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-storage-check-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureEnv = Join-Path $fixtureDeploy ".env"
$fixtureCompose = Join-Path $fixtureDeploy "docker-compose.yml"
$fixtureScript = Join-Path $fixtureRoot "check-self-hosted-storage.ps1"
$dockerShim = Join-Path $fixtureBin "docker.cmd"
$callLog = Join-Path $fixtureRoot "docker-calls.log"
$passCount = 0
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-StorageFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Get-StorageJson([string]$Text, [string]$CaseName) {
  try {
    $document = ConvertFrom-Json -InputObject $Text -ErrorAction Stop
  } catch {
    throw "${CaseName}: checker did not emit one valid JSON document: $Text"
  }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  Assert-StorageFixture (($properties -join ",") -ceq "error,healthy,mountReadOnly,status,storageType,volumeName") "${CaseName}: unexpected JSON fields."
  return $document
}

function Invoke-StorageCase([string]$CaseName) {
  if (Test-Path -LiteralPath $callLog) { Remove-Item -LiteralPath $callLog -Force }
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$sourceScript`" -EnvFile `"$fixtureEnv`" -ComposeFile `"$fixtureCompose`" -ProjectName remoteassist-test"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $pathSeparator = [System.IO.Path]::PathSeparator
  # Keep the real Docker CLI off the child PATH so the .cmd shim wins even on developer machines with Docker installed.
  $startInfo.EnvironmentVariables["PATH"] = $fixtureBin + $pathSeparator + (Join-Path $env:SystemRoot "System32")
  $startInfo.EnvironmentVariables["REMOTEASSIST_STORAGE_CASE"] = $CaseName
  $startInfo.EnvironmentVariables["REMOTEASSIST_STORAGE_CALL_LOG"] = $callLog

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the storage-check fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) { try { $process.Kill() } catch { } }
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

function Assert-StorageCalls([string]$CaseName) {
  Assert-StorageFixture (Test-Path -LiteralPath $callLog -PathType Leaf) "${CaseName}: fake Docker was not called."
  $lines = @([System.IO.File]::ReadAllLines($callLog) | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  $expectedCount = if ($CaseName -eq "not-running") { 1 } else { 2 }
  Assert-StorageFixture ($lines.Count -eq $expectedCount) "${CaseName}: expected $expectedCount read-only Docker call(s), got $($lines.Count)."
  Assert-StorageFixture ($lines[0] -match '^compose\s+.*\bps\s+-q\s+postgres\s*$') "${CaseName}: first Docker call was not read-only Compose ps -q postgres: $($lines[0])"
  if ($expectedCount -eq 2) {
    Assert-StorageFixture ($lines[1] -match '^inspect\s+--format\s+.*\s+[0-9a-fA-F]{12,64}\s*$') "${CaseName}: second Docker call was not read-only inspect: $($lines[1])"
  }
  foreach ($line in $lines) {
    Assert-StorageFixture ($line -notmatch '(?i)\b(up|down|start|stop|rm|create|remove|prune)\b') "${CaseName}: Docker write command appeared: $line"
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureBin, $fixtureDeploy -Force | Out-Null
  [System.IO.File]::WriteAllText($fixtureEnv, "# synthetic env; the checker must not read values`n", [System.Text.Encoding]::ASCII)
  [System.IO.File]::WriteAllText($fixtureCompose, "services: { postgres: {} }`n", [System.Text.Encoding]::ASCII)
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript

  $dockerBatch = @'
@echo off
setlocal
>>"%REMOTEASSIST_STORAGE_CALL_LOG%" echo %*
if /I "%1"=="compose" (
  if /I "%REMOTEASSIST_STORAGE_CASE%"=="not-running" exit /b 0
  echo 0123456789abcdef0123456789abcdef
  exit /b 0
)
if /I "%1"=="inspect" (
  if /I "%REMOTEASSIST_STORAGE_CASE%"=="missing-mount" (
    echo []
    exit /b 0
  )
  if /I "%REMOTEASSIST_STORAGE_CASE%"=="ambiguous-mount" (
    echo [{"Type":"volume","Name":"remoteassist_data_a","Source":"C:\\private\\first","Destination":"/var/lib/postgresql/data","RW":true},{"Type":"volume","Name":"remoteassist_data_b","Source":"C:\\private\\second","Destination":"/var/lib/postgresql/data","RW":true}]
    exit /b 0
  )
  if /I "%REMOTEASSIST_STORAGE_CASE%"=="bind" (
    echo [{"Type":"bind","Name":"","Source":"C:\\Users\\30317\\private-secret\\postgres-data","Destination":"/var/lib/postgresql/data","RW":false}]
    exit /b 0
  )
  echo [{"Type":"volume","Name":"remoteassist_postgres_data","Source":"/var/lib/docker/volumes/private","Destination":"/var/lib/postgresql/data","RW":true}]
  exit /b 0
)
exit /b 97
'@
  [System.IO.File]::WriteAllText($dockerShim, $dockerBatch, [System.Text.Encoding]::ASCII)

  $cases = @(
    @{ Name = "volume"; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "volume"; VolumeName = "remoteassist_postgres_data"; MountReadOnly = $false; Error = $null },
    @{ Name = "not-running"; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = $null; VolumeName = $null; MountReadOnly = $null; Error = "postgres_container_not_running" },
    @{ Name = "missing-mount"; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = $null; VolumeName = $null; MountReadOnly = $null; Error = "postgres_data_mount_missing" },
    @{ Name = "ambiguous-mount"; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = $null; VolumeName = $null; MountReadOnly = $null; Error = "postgres_data_mount_ambiguous" },
    @{ Name = "bind"; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "bind"; VolumeName = $null; MountReadOnly = $true; Error = $null }
  )

  foreach ($case in $cases) {
    $result = Invoke-StorageCase $case.Name
    Assert-StorageFixture (!$result.TimedOut) "$($case.Name): checker exceeded its 15-second bound."
    Assert-StorageFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name): unexpected stderr: $($result.Stderr)"
    Assert-StorageFixture ($null -ne $result.ExitCode -and (($result.ExitCode -eq 0) -eq $case.Pass)) "$($case.Name): expected success=$($case.Pass), exit=$($result.ExitCode), output=$($result.Stdout)"
    $document = Get-StorageJson $result.Stdout $case.Name
    Assert-StorageFixture ($document.status -ceq $case.Status -and $document.healthy -eq $case.Healthy -and
      $document.storageType -ceq $case.StorageType -and $document.volumeName -ceq $case.VolumeName -and
      $document.mountReadOnly -eq $case.MountReadOnly -and $document.error -ceq $case.Error) "$($case.Name): result fields did not match the storage contract."
    if ($case.Name -eq "bind") {
      Assert-StorageFixture (!$result.Stdout.Contains("private-secret") -and !$result.Stdout.Contains("postgres-data")) "$($case.Name): host bind path leaked in output."
    }
    Assert-StorageCalls $case.Name
    $script:passCount++
    Write-Host "PASS $($case.Name): fixed JSON result, exit status, redaction, and read-only Docker calls"
  }

  $sourceText = [System.IO.File]::ReadAllText($sourceScript)
  Assert-StorageFixture ($sourceText -notmatch '(?i)docker.*\b(up|down|start|stop|rm|create|remove|prune)\b') "Production checker contains a Docker write command."
  Write-Host ("PASS {0} storage-check cases" -f $passCount)
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if (!$resolvedFixtureRoot.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
      !$resolvedFixtureRoot.Contains("remoteassist-storage-check-test-")) {
    throw "Refusing to remove a temporary fixture outside the expected TEMP prefix."
  }
  if (Test-Path -LiteralPath $resolvedFixtureRoot) { Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force }
  $global:LASTEXITCODE = $previousLastExitCode
}
