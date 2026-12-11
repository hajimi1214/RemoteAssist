[CmdletBinding()]
param([switch]$QueryTimeoutOnly, [switch]$PersistentStorageOnly, [switch]$WritableStorageOnly, [switch]$MinimumSpaceOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "check-self-hosted-storage.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "Self-hosted storage checker is missing."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-storage-check-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureExeBin = Join-Path $fixtureRoot "exe-bin"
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

function Get-StorageJson([string]$Text, [string]$CaseName, [switch]$ExpectSpaceFields, [switch]$ExpectPercentFields) {
  try {
    $document = ConvertFrom-Json -InputObject $Text -ErrorAction Stop
  } catch {
    throw "${CaseName}: checker did not emit one valid JSON document: $Text"
  }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  $expected = @("error", "healthy", "mountReadOnly", "status", "storageType", "volumeName")
  if ($ExpectSpaceFields) { $expected += @("availableSpaceBytes", "minimumAvailableSpaceBytes") }
  if ($ExpectPercentFields) { $expected += @("availableSpacePercent", "minimumAvailableSpacePercent") }
  $expectedProperties = @($expected | Sort-Object)
  Assert-StorageFixture (($properties -join ",") -ceq ($expectedProperties -join ",")) "${CaseName}: unexpected JSON fields."
  return $document
}

function Invoke-StorageCase([string]$CaseName, [int]$TimeoutSeconds = 0, [switch]$UseExecutableDocker, [int]$ProcessTimeoutMilliseconds = 15000, [switch]$RequirePersistentStorage, [switch]$RequireWritableStorage, [long]$MinimumAvailableSpaceBytes = 0, [int]$MinimumAvailableSpacePercent = 0) {
  if (Test-Path -LiteralPath $callLog) { Remove-Item -LiteralPath $callLog -Force }
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$sourceScript`" -EnvFile `"$fixtureEnv`" -ComposeFile `"$fixtureCompose`" -ProjectName remoteassist-test"
  if ($TimeoutSeconds -gt 0) { $startInfo.Arguments += " -QueryTimeoutSeconds $TimeoutSeconds" }
  if ($RequirePersistentStorage) { $startInfo.Arguments += " -RequirePersistentStorage" }
  if ($RequireWritableStorage) { $startInfo.Arguments += " -RequireWritableStorage" }
  if ($MinimumAvailableSpaceBytes -ne 0) { $startInfo.Arguments += " -MinimumAvailableSpaceBytes $MinimumAvailableSpaceBytes" }
  if ($PSBoundParameters.ContainsKey("MinimumAvailableSpacePercent")) { $startInfo.Arguments += " -MinimumAvailableSpacePercent $MinimumAvailableSpacePercent" }
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $pathSeparator = [System.IO.Path]::PathSeparator
  # Keep the real Docker CLI off the child PATH so the .cmd shim wins even on developer machines with Docker installed.
  $dockerPath = if ($UseExecutableDocker) { $fixtureExeBin } else { $fixtureBin }
  $startInfo.EnvironmentVariables["PATH"] = $dockerPath + $pathSeparator + (Join-Path $env:SystemRoot "System32")
  $startInfo.EnvironmentVariables["REMOTEASSIST_STORAGE_CASE"] = $CaseName
  $startInfo.EnvironmentVariables["REMOTEASSIST_STORAGE_TIMEOUT_CASE"] = $CaseName
  $startInfo.EnvironmentVariables["REMOTEASSIST_STORAGE_CALL_LOG"] = $callLog

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start the storage-check fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit($ProcessTimeoutMilliseconds)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $clock.Stop()
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      ElapsedMilliseconds = $clock.ElapsedMilliseconds
      Stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
      Stderr = $stderrTask.GetAwaiter().GetResult().Trim()
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-StorageQueryTimeout([string]$CaseName, [string]$ExpectedError, [string[]]$ExpectedCalls) {
  $result = Invoke-StorageCase $CaseName 2 -UseExecutableDocker -ProcessTimeoutMilliseconds 20000
  Assert-StorageFixture (!$result.TimedOut -and $result.ElapsedMilliseconds -lt 12000) "${CaseName}: storage checker exceeded its bounded process window. elapsed=$($result.ElapsedMilliseconds)ms"
  Assert-StorageFixture ($null -ne $result.ExitCode -and $result.ExitCode -ne 0) "${CaseName}: timed-out Docker query did not return a nonzero exit code. stdout=$($result.Stdout)"
  Assert-StorageFixture ([string]::IsNullOrEmpty($result.Stderr)) "${CaseName}: checker emitted stderr: $($result.Stderr)"
  $document = Get-StorageJson $result.Stdout $CaseName
  Assert-StorageFixture ($document.status -ceq "ERROR" -and $document.healthy -eq $false -and $document.error -ceq $ExpectedError) "${CaseName}: expected fixed error '$ExpectedError'; got $($result.Stdout)"
  Assert-StorageFixture ($result.Stdout -notmatch "fake-docker-secret|private-host-path") "${CaseName}: Docker diagnostics or host details leaked into JSON output."
  Assert-StorageFixture (Test-Path -LiteralPath $callLog -PathType Leaf) "${CaseName}: fake Docker CLI did not log its calls."
  $calls = @([System.IO.File]::ReadAllLines($callLog) | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  Assert-StorageFixture (($calls -join ",") -ceq ($ExpectedCalls -join ",")) "${CaseName}: timeout did not stop subsequent Docker queries. calls=$($calls -join ',')"
  $script:passCount++
  Write-Host ("PASS {0}: fixed timeout JSON, nonzero exit, bounded return, calls={1}" -f $CaseName, ($calls -join ","))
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

function Assert-StorageSpaceCalls([string]$CaseName, [bool]$ExpectSpaceQuery) {
  Assert-StorageFixture (Test-Path -LiteralPath $callLog -PathType Leaf) "${CaseName}: fake Docker was not called."
  $lines = @([System.IO.File]::ReadAllLines($callLog) | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  $expectedCount = if ($ExpectSpaceQuery) { 3 } else { 2 }
  Assert-StorageFixture ($lines.Count -eq $expectedCount) "${CaseName}: expected $expectedCount Docker read-only calls, got $($lines.Count)."
  Assert-StorageFixture ($lines[0] -match '^compose\s+.*\bps\s+-q\s+postgres\s*$') "${CaseName}: first call was not Compose postgres status."
  Assert-StorageFixture ($lines[1] -match '^inspect\s+--format\s+.*\s+([0-9a-fA-F]{12,64})\s*$') "${CaseName}: second call was not read-only inspect."
  if ($ExpectSpaceQuery) {
    $inspectId = [regex]::Match($lines[1], '^inspect\s+--format\s+.*\s+([0-9a-fA-F]{12,64})\s*$').Groups[1].Value
    $execMatch = [regex]::Match($lines[2], '^exec\s+([0-9a-fA-F]{12,64})\s+df\s+-Pk\s+/var/lib/postgresql/data\s*$')
    Assert-StorageFixture ($execMatch.Success -and $execMatch.Groups[1].Value -ceq $inspectId) "${CaseName}: space query did not use df -Pk on the inspected PostgreSQL container."
  }
  foreach ($line in $lines) {
    Assert-StorageFixture ($line -notmatch '(?i)\b(up|down|start|stop|rm|create|remove|prune)\b') "${CaseName}: Docker write command appeared: $line"
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureBin, $fixtureExeBin, $fixtureDeploy -Force | Out-Null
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
  if /I "%REMOTEASSIST_STORAGE_CASE%"=="tmpfs" (
    echo [{"Type":"tmpfs","Source":"private-memory-path","Destination":"/var/lib/postgresql/data","RW":true}]
    exit /b 0
  )
  echo [{"Type":"volume","Name":"remoteassist_postgres_data","Source":"/var/lib/docker/volumes/private","Destination":"/var/lib/postgresql/data","RW":true}]
  exit /b 0
)
if /I "%1"=="exec" (
  if /I "%REMOTEASSIST_STORAGE_CASE%"=="space-malformed" (
    echo PRIVATE-DISK-PATH invalid df output
    exit /b 0
  )
  echo Filesystem 1024-blocks Used Available Capacity Mounted on
  echo /dev/fake 100000 50000 50000 50%% /var/lib/postgresql/data
  exit /b 0
)
exit /b 97
'@
  [System.IO.File]::WriteAllText($dockerShim, $dockerBatch, [System.Text.Encoding]::ASCII)

  $dockerExecutableSource = Join-Path $fixtureRoot "fake-docker.cs"
  $dockerExecutable = Join-Path $fixtureExeBin "docker.exe"
  $dockerExecutableCode = @'
using System;
using System.IO;
using System.Threading;

internal static class FakeStorageDocker {
  private static bool Contains(string[] args, string value) {
    foreach (string argument in args) if (String.Equals(argument, value, StringComparison.Ordinal)) return true;
    return false;
  }

  private static int Main(string[] args) {
    string callLog = Environment.GetEnvironmentVariable("REMOTEASSIST_STORAGE_CALL_LOG");
    string timeoutCase = Environment.GetEnvironmentVariable("REMOTEASSIST_STORAGE_TIMEOUT_CASE");
    if (Contains(args, "ps")) {
      File.AppendAllText(callLog, "compose" + Environment.NewLine);
      if (timeoutCase == "compose-timeout") {
        Console.Error.WriteLine("fake-docker-secret private-host-path");
        Thread.Sleep(TimeSpan.FromMinutes(1));
        return 0;
      }
      Console.WriteLine("0123456789abcdef0123456789abcdef");
      return 0;
    }
    if (args.Length > 0 && args[0] == "inspect") {
      File.AppendAllText(callLog, "inspect" + Environment.NewLine);
      if (timeoutCase == "inspect-timeout") {
        Console.Error.WriteLine("fake-docker-secret private-host-path");
        Thread.Sleep(TimeSpan.FromMinutes(1));
        return 0;
      }
      Console.WriteLine("[{\"Type\":\"volume\",\"Name\":\"remoteassist_postgres_data\",\"Source\":\"/var/lib/docker/volumes/private\",\"Destination\":\"/var/lib/postgresql/data\",\"RW\":false}]");
      return 0;
    }
    return 97;
  }
}
'@
  [System.IO.File]::WriteAllText($dockerExecutableSource, $dockerExecutableCode, [System.Text.UTF8Encoding]::new($false))
  $frameworkDirectory = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
  if (!(Test-Path -LiteralPath (Join-Path $frameworkDirectory "csc.exe") -PathType Leaf)) {
    $frameworkDirectory = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319"
  }
  $csharpCompiler = Join-Path $frameworkDirectory "csc.exe"
  if (!(Test-Path -LiteralPath $csharpCompiler -PathType Leaf)) { throw "The local .NET Framework compiler needed for the fake Docker CLI is unavailable." }
  & $csharpCompiler /nologo /target:exe ("/out:{0}" -f $dockerExecutable) $dockerExecutableSource
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $dockerExecutable -PathType Leaf)) { throw "Could not compile the synthetic Docker CLI executable." }

  if ($QueryTimeoutOnly) {
    Assert-StorageQueryTimeout "compose-timeout" "compose_status_query_timeout" @("compose")
    Assert-StorageQueryTimeout "inspect-timeout" "container_inspect_timeout" @("compose", "inspect")
    Write-Host ("PASS {0} storage-check timeout cases" -f $passCount)
    return
  }

  if ($MinimumSpaceOnly) {
    $negativeResult = Invoke-StorageCase "space-negative" -MinimumAvailableSpaceBytes ([long]-1)
    Assert-StorageFixture (!$negativeResult.TimedOut) "space-negative: checker exceeded its 15-second bound."
    Assert-StorageFixture ([string]::IsNullOrEmpty($negativeResult.Stderr)) "space-negative: unexpected stderr: $($negativeResult.Stderr)"
    Assert-StorageFixture ($negativeResult.ExitCode -eq 1) "space-negative: expected nonzero exit, got $($negativeResult.ExitCode); $($negativeResult.Stdout)"
    $negativeDocument = Get-StorageJson $negativeResult.Stdout "space-negative"
    Assert-StorageFixture ($negativeDocument.status -ceq "ERROR" -and $negativeDocument.healthy -eq $false -and
      $negativeDocument.error -ceq "invalid_minimum_available_space") "space-negative: invalid threshold did not use the fixed error."
    Assert-StorageFixture (!(Test-Path -LiteralPath $callLog)) "space-negative: invalid threshold invoked Docker."
    $script:passCount++
    Write-Host "PASS space-negative: invalid threshold fails before Docker and preserves default JSON schema"

    foreach ($invalidPercent in @(-1, 101)) {
      $invalidPercentResult = Invoke-StorageCase "space-percent-invalid-$invalidPercent" -MinimumAvailableSpacePercent $invalidPercent
      Assert-StorageFixture (!$invalidPercentResult.TimedOut) "Invalid percentage ${invalidPercent}: checker exceeded its 15-second bound."
      Assert-StorageFixture ([string]::IsNullOrEmpty($invalidPercentResult.Stderr)) "Invalid percentage ${invalidPercent}: unexpected stderr: $($invalidPercentResult.Stderr)"
      Assert-StorageFixture ($invalidPercentResult.ExitCode -eq 1) "Invalid percentage ${invalidPercent}: expected nonzero exit, got $($invalidPercentResult.ExitCode); $($invalidPercentResult.Stdout)"
      $invalidPercentDocument = Get-StorageJson $invalidPercentResult.Stdout "invalid percentage $invalidPercent"
      Assert-StorageFixture ($invalidPercentDocument.status -ceq "ERROR" -and $invalidPercentDocument.healthy -eq $false -and
        $invalidPercentDocument.error -ceq "invalid_minimum_available_space_percent") "Invalid percentage ${invalidPercent}: did not use the fixed error."
      Assert-StorageFixture (!(Test-Path -LiteralPath $callLog)) "Invalid percentage ${invalidPercent}: invoked Docker before rejection."
      $script:passCount++
      Write-Host "PASS invalid percentage ${invalidPercent}: fixed error before Docker and default JSON schema"
    }

    $spaceCases = @(
      @{ Name = "space-default"; Minimum = [long]0; ExpectBytes = $false; ExpectPercent = $false; ExpectQuery = $false; ExitCode = 0; Status = "INSPECTED"; Healthy = $true; Error = $null },
      @{ Name = "space-enough"; Minimum = [long]51200000; ExpectBytes = $true; ExpectPercent = $false; ExpectQuery = $true; ExitCode = 0; Status = "INSPECTED"; Healthy = $true; Error = $null },
      @{ Name = "space-low"; Minimum = [long]51200001; ExpectBytes = $true; ExpectPercent = $false; ExpectQuery = $true; ExitCode = 1; Status = "ERROR"; Healthy = $false; Error = "postgres_data_space_below_minimum" },
      @{ Name = "space-malformed"; Minimum = [long]1; ExpectBytes = $true; ExpectPercent = $false; ExpectQuery = $true; ExitCode = 1; Status = "ERROR"; Healthy = $false; Error = "postgres_data_space_output_invalid" },
      @{ Name = "space-percent-disabled"; Minimum = [long]0; MinimumPercent = 0; ExpectBytes = $false; ExpectPercent = $false; ExpectQuery = $false; ExitCode = 0; Status = "INSPECTED"; Healthy = $true; Error = $null },
      @{ Name = "space-percent-equal"; Minimum = [long]0; MinimumPercent = 50; ExpectBytes = $false; ExpectPercent = $true; ExpectQuery = $true; ExitCode = 0; Status = "INSPECTED"; Healthy = $true; Error = $null },
      @{ Name = "space-percent-low"; Minimum = [long]0; MinimumPercent = 51; ExpectBytes = $false; ExpectPercent = $true; ExpectQuery = $true; ExitCode = 1; Status = "ERROR"; Healthy = $false; Error = "postgres_data_space_below_minimum" },
      @{ Name = "space-both-equal"; Minimum = [long]51200000; MinimumPercent = 50; ExpectBytes = $true; ExpectPercent = $true; ExpectQuery = $true; ExitCode = 0; Status = "INSPECTED"; Healthy = $true; Error = $null },
      @{ Name = "space-both-percent-low"; Minimum = [long]51200000; MinimumPercent = 51; ExpectBytes = $true; ExpectPercent = $true; ExpectQuery = $true; ExitCode = 1; Status = "ERROR"; Healthy = $false; Error = "postgres_data_space_below_minimum" }
    )
    foreach ($case in $spaceCases) {
      $caseParameters = @{ MinimumAvailableSpaceBytes = $case.Minimum }
      if ($case.ContainsKey("MinimumPercent")) { $caseParameters.MinimumAvailableSpacePercent = $case.MinimumPercent }
      $result = Invoke-StorageCase $case.Name @caseParameters
      Assert-StorageFixture (!$result.TimedOut) "$($case.Name): checker exceeded its 15-second bound."
      Assert-StorageFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name): unexpected stderr: $($result.Stderr)"
      Assert-StorageFixture ($result.ExitCode -eq $case.ExitCode) "$($case.Name): expected exit $($case.ExitCode), got $($result.ExitCode); $($result.Stdout)"
      $document = Get-StorageJson $result.Stdout $case.Name -ExpectSpaceFields:([bool]$case.ExpectBytes) -ExpectPercentFields:([bool]$case.ExpectPercent)
      Assert-StorageFixture ($document.status -ceq $case.Status -and $document.healthy -eq $case.Healthy -and $document.error -ceq $case.Error) "$($case.Name): unexpected status fields: $($result.Stdout)"
      if ($case.ExpectQuery) {
        if ($case.ExpectBytes) {
          Assert-StorageFixture ($document.availableSpaceBytes -eq $(if ($case.Name -eq "space-malformed") { $null } else { 51200000 }) -and
            $document.minimumAvailableSpaceBytes -eq $case.Minimum) "$($case.Name): available-space fields mismatch: $($result.Stdout)"
        }
        if ($case.ExpectPercent) {
          Assert-StorageFixture ($document.availableSpacePercent -eq 50 -and
            $document.minimumAvailableSpacePercent -eq $case.MinimumPercent) "$($case.Name): available-space percentage fields mismatch: $($result.Stdout)"
        }
        Assert-StorageFixture ($result.Stdout -notmatch "PRIVATE-DISK-PATH|/var/lib/postgresql/data|/dev/fake") "$($case.Name): raw Docker output or path leaked into JSON."
      } else {
        Assert-StorageFixture ($null -eq $document.PSObject.Properties["availableSpaceBytes"] -and
          $null -eq $document.PSObject.Properties["minimumAvailableSpaceBytes"] -and
          $null -eq $document.PSObject.Properties["availableSpacePercent"] -and
          $null -eq $document.PSObject.Properties["minimumAvailableSpacePercent"]) "Default mode unexpectedly added space fields."
      }
      Assert-StorageSpaceCalls $case.Name ([bool]$case.ExpectQuery)
      $script:passCount++
      Write-Host "PASS $($case.Name): fixed JSON, threshold, redaction, same-container read-only Docker sequence"
    }
    $spaceSourceText = [System.IO.File]::ReadAllText($sourceScript)
    Assert-StorageFixture ($spaceSourceText -notmatch '(?i)docker.*\b(up|down|start|stop|rm|create|remove|prune)\b') "Production checker contains a Docker write command."
    Write-Host ("PASS {0} focused storage-space cases" -f $passCount)
    return
  }

  $cases = if ($WritableStorageOnly) { @(
    @{ Name = "read-only-volume"; UseExecutableDocker = $true; RequireWritableStorage = $true; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = "volume"; VolumeName = "remoteassist_postgres_data"; MountReadOnly = $true; Error = "postgres_data_mount_read_only" }
  ) } elseif ($PersistentStorageOnly) { @(
    @{ Name = "tmpfs"; RequirePersistentStorage = $true; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = "tmpfs"; VolumeName = $null; MountReadOnly = $false; Error = "postgres_data_mount_ephemeral" },
    @{ Name = "volume"; RequirePersistentStorage = $true; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "volume"; VolumeName = "remoteassist_postgres_data"; MountReadOnly = $false; Error = $null },
    @{ Name = "bind"; RequirePersistentStorage = $true; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "bind"; VolumeName = $null; MountReadOnly = $true; Error = $null },
    @{ Name = "tmpfs"; RequirePersistentStorage = $false; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "tmpfs"; VolumeName = $null; MountReadOnly = $false; Error = $null }
  ) } else { @(
    @{ Name = "volume"; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "volume"; VolumeName = "remoteassist_postgres_data"; MountReadOnly = $false; Error = $null },
    @{ Name = "not-running"; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = $null; VolumeName = $null; MountReadOnly = $null; Error = "postgres_container_not_running" },
    @{ Name = "missing-mount"; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = $null; VolumeName = $null; MountReadOnly = $null; Error = "postgres_data_mount_missing" },
    @{ Name = "ambiguous-mount"; Pass = $false; Status = "ERROR"; Healthy = $false; StorageType = $null; VolumeName = $null; MountReadOnly = $null; Error = "postgres_data_mount_ambiguous" },
    @{ Name = "bind"; Pass = $true; Status = "INSPECTED"; Healthy = $true; StorageType = "bind"; VolumeName = $null; MountReadOnly = $true; Error = $null }
  ) }

  foreach ($case in $cases) {
    $result = Invoke-StorageCase $case.Name -UseExecutableDocker:([bool]$case.UseExecutableDocker) -RequirePersistentStorage:([bool]$case.RequirePersistentStorage) -RequireWritableStorage:([bool]$case.RequireWritableStorage)
    Assert-StorageFixture (!$result.TimedOut) "$($case.Name): checker exceeded its 15-second bound."
    Assert-StorageFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($case.Name): unexpected stderr: $($result.Stderr)"
    Assert-StorageFixture ($null -ne $result.ExitCode -and (($result.ExitCode -eq 0) -eq $case.Pass)) "$($case.Name): expected success=$($case.Pass), exit=$($result.ExitCode), output=$($result.Stdout)"
    $document = Get-StorageJson $result.Stdout $case.Name
    $caseCalls = if (Test-Path -LiteralPath $callLog -PathType Leaf) { [string]::Join(",", [string[]]([System.IO.File]::ReadAllLines($callLog))) } else { "missing" }
    Assert-StorageFixture ($document.status -ceq $case.Status -and $document.healthy -eq $case.Healthy -and
      $document.storageType -ceq $case.StorageType -and $document.volumeName -ceq $case.VolumeName -and
      $document.mountReadOnly -eq $case.MountReadOnly -and $document.error -ceq $case.Error) "$($case.Name): result fields did not match the storage contract: $($result.Stdout) calls=$caseCalls"
    if ($case.Name -in @("bind", "tmpfs")) {
      Assert-StorageFixture (!$result.Stdout.Contains("private-secret") -and !$result.Stdout.Contains("postgres-data") -and !$result.Stdout.Contains("private-memory-path")) "$($case.Name): host mount path leaked in output."
    }
    Assert-StorageCalls $case.Name
    $script:passCount++
    Write-Host "PASS $($case.Name) (require persistent: $([bool]$case.RequirePersistentStorage), require writable: $([bool]$case.RequireWritableStorage)): fixed JSON result, exit status, redaction, and read-only Docker calls"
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
