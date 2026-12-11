[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$checkerSource = Join-Path $PSScriptRoot "report-self-hosted-resources.ps1"
$dockerHelperSource = Join-Path $PSScriptRoot "self-hosted-health.ps1"
if (!(Test-Path -LiteralPath $checkerSource -PathType Leaf)) { throw "Resource reporter is missing." }
if (!(Test-Path -LiteralPath $dockerHelperSource -PathType Leaf)) { throw "Bounded Docker process helper is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-resource-report-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureEnv = Join-Path $fixtureDeploy ".env"
$fixtureCompose = Join-Path $fixtureDeploy "docker-compose.yml"
$fixtureChecker = Join-Path $fixtureScripts "report-self-hosted-resources.ps1"
$fixtureHelper = Join-Path $fixtureScripts "self-hosted-health.ps1"
$fakeDockerSource = Join-Path $fixtureRoot "fake-docker.go"
$fakeDocker = Join-Path $fixtureBin "docker.exe"
$callLog = Join-Path $fixtureRoot "docker-calls.jsonl"
$passCount = 0

function Assert-ResourceFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-ResourceCalls([string]$CaseName) {
  if (!(Test-Path -LiteralPath $callLog -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($callLog) | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
    try { ConvertFrom-Json -InputObject $_ -ErrorAction Stop } catch { throw "${CaseName}: fake Docker wrote invalid call telemetry." }
  })
}

function Invoke-ResourceCase([string]$CaseName, [int]$TimeoutSeconds = 15) {
  if (Test-Path -LiteralPath $callLog -PathType Leaf) { Remove-Item -LiteralPath $callLog -Force }
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not find the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$fixtureChecker`" -EnvFile `"$fixtureEnv`" -ComposeFile `"$fixtureCompose`" -ProjectName tenant_one -QueryTimeoutSeconds $TimeoutSeconds -Json"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["PATH"] = $fixtureBin + [System.IO.Path]::PathSeparator + $env:PATH
  $startInfo.EnvironmentVariables["REMOTEASSIST_RESOURCE_FIXTURE_MODE"] = $CaseName
  $startInfo.EnvironmentVariables["REMOTEASSIST_RESOURCE_FIXTURE_LOG"] = $callLog

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start the resource reporter fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(20000)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $clock.Stop()
    $stdout = if ($stdoutTask.Wait(2000)) { $stdoutTask.GetAwaiter().GetResult().Trim() } else { "" }
    $stderr = if ($stderrTask.Wait(2000)) { $stderrTask.GetAwaiter().GetResult().Trim() } else { "" }
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      ElapsedSeconds = $clock.Elapsed.TotalSeconds
      Stdout = $stdout
      Stderr = $stderr
      Calls = @(Read-ResourceCalls $CaseName)
    }
  } finally {
    if (!$process.HasExited) { try { $process.Kill() } catch { } }
    $process.Dispose()
  }
}

function Read-ResourceJson($Result, [string]$CaseName) {
  Assert-ResourceFixture (!$Result.TimedOut) "${CaseName}: resource checker process timed out. stderr=$($Result.Stderr)"
  Assert-ResourceFixture ([string]::IsNullOrWhiteSpace($Result.Stderr)) "${CaseName}: checker emitted stderr: $($Result.Stderr)"
  Assert-ResourceFixture (![string]::IsNullOrWhiteSpace($Result.Stdout) -and $Result.Stdout -notmatch '[\r\n]') "${CaseName}: expected a single JSON line; got '$($Result.Stdout)'."
  try { return ConvertFrom-Json -InputObject $Result.Stdout -ErrorAction Stop } catch { throw "${CaseName}: checker emitted invalid JSON: $($Result.Stdout)" }
}

function Assert-ResourceReadOnlyCalls($Result, [string]$CaseName, [int]$ExpectedCount, [bool]$ExpectedStats) {
  Assert-ResourceFixture ($Result.Calls.Count -eq $ExpectedCount) "${CaseName}: expected $ExpectedCount Docker read calls, got $($Result.Calls.Count)."
  if ($ExpectedCount -gt 0) {
    $first = $Result.Calls[0]
    $args = @($first.args | ForEach-Object { [string]$_ })
    Assert-ResourceFixture ($first.phase -ceq "compose" -and $args -contains "--project-name" -and
      [Array]::IndexOf($args, "--project-name") + 1 -lt $args.Count -and
      $args[[Array]::IndexOf($args, "--project-name") + 1] -ceq "tenant_one" -and
      $args[-2] -ceq "ps" -and $args[-1] -ceq "-q") "${CaseName}: Compose call did not use the selected project and read-only ps -q query."
    Assert-ResourceFixture (($args -contains "--env-file") -and ($args -contains "-f") -and
      (($args -join "|") -notmatch '(?i)\b(up|down|start|stop|rm|create|remove|prune)\b')) "${CaseName}: Compose query omitted selected config or contained a write command."
  }
  if ($ExpectedStats) {
    $stats = $Result.Calls[1]
    $args = @($stats.args | ForEach-Object { [string]$_ })
    Assert-ResourceFixture ($stats.phase -ceq "stats" -and $args.Count -eq 6 -and $args[0] -ceq "stats" -and
      $args[1] -ceq "--no-stream" -and $args[2] -ceq "--format" -and $args[3] -ceq "{{json .}}" -and
      $args[4] -ceq "0123456789ab" -and $args[5] -ceq "123456789abc") "${CaseName}: stats query did not inspect the selected running container IDs once."
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot, $fixtureBin, $fixtureDeploy, $fixtureScripts -Force | Out-Null
  [System.IO.File]::WriteAllText($fixtureEnv, "# synthetic; values are not read`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($fixtureCompose, "services: { postgres: {}, signaling: {} }`n", [System.Text.UTF8Encoding]::new($false))
  Copy-Item -LiteralPath $checkerSource -Destination $fixtureChecker
  Copy-Item -LiteralPath $dockerHelperSource -Destination $fixtureHelper

  $goSource = @'
package main

import (
  "encoding/json"
  "fmt"
  "os"
  "strings"
  "time"
)

type event struct {
  Phase string   `json:"phase"`
  Args  []string `json:"args"`
}

func record(phase string, args []string) {
  path := os.Getenv("REMOTEASSIST_RESOURCE_FIXTURE_LOG")
  file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
  if err != nil { fmt.Fprintln(os.Stderr, "synthetic-private-path"); os.Exit(73) }
  if err := json.NewEncoder(file).Encode(event{Phase: phase, Args: args}); err != nil { file.Close(); os.Exit(73) }
  file.Close()
}

func main() {
  args := os.Args[1:]
  joined := strings.Join(args, " ")
  mode := os.Getenv("REMOTEASSIST_RESOURCE_FIXTURE_MODE")
  if strings.Contains(joined, " ps -q") {
    record("compose", args)
    if mode == "no-running" { return }
    fmt.Println("0123456789ab")
    fmt.Println("123456789abc")
    return
  }
  if len(args) > 0 && args[0] == "stats" {
    record("stats", args)
    switch mode {
    case "stats-failure":
      fmt.Fprintln(os.Stderr, "synthetic-docker-secret private-host-path 0123456789ab")
      os.Exit(41)
    case "stats-invalid":
      fmt.Println("not-json synthetic-private-path")
      return
    case "stats-timeout":
      fmt.Fprintln(os.Stderr, "synthetic-docker-secret private-host-path")
      time.Sleep(time.Minute)
      return
    default:
      fmt.Println(`{"Name":"/remoteassist_postgres-1","CPUPerc":"12.5%","MemUsage":"128.5MiB / 1GiB","PIDs":"7"}`)
      fmt.Println(`{"Name":"unsafe/name/private-path","CPUPerc":"0.0%","MemUsage":"100 kB / 2000000 B","PIDs":"0"}`)
      return
    }
  }
  record("unexpected", args)
  fmt.Fprintln(os.Stderr, "synthetic-docker-secret unexpected-command")
  os.Exit(97)
}
'@
  [System.IO.File]::WriteAllText($fakeDockerSource, $goSource, [System.Text.Encoding]::ASCII)
  & go build -o $fakeDocker $fakeDockerSource
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $fakeDocker -PathType Leaf)) { throw "Could not build the synthetic Docker executable." }

  $healthyResult = Invoke-ResourceCase "healthy"
  $healthy = Read-ResourceJson $healthyResult "healthy resource snapshot"
  Assert-ResourceFixture ($healthyResult.ExitCode -eq 0 -and $healthy.status -ceq "HEALTHY" -and $healthy.healthy -eq $true -and
    $healthy.containerCount -eq 2 -and $healthy.error -eq $null -and $healthy.containers.Count -eq 2) "Healthy snapshot did not preserve the fixed result contract: $($healthyResult.Stdout)"
  Assert-ResourceReadOnlyCalls $healthyResult "healthy resource snapshot" 2 $true
  $postgres = @($healthy.containers | Where-Object { $_.name -ceq "remoteassist_postgres-1" })
  Assert-ResourceFixture ($postgres.Count -eq 1 -and $postgres[0].cpuPercent -eq 12.5 -and
    $postgres[0].memoryUsageBytes -eq 134742016 -and $postgres[0].memoryLimitBytes -eq 1073741824 -and
    $postgres[0].memoryUsagePercent -eq 12.55 -and $postgres[0].pids -eq 7) "Resource units or memory percentage were parsed incorrectly: $($healthyResult.Stdout)"
  $unnamed = @($healthy.containers | Where-Object { $null -eq $_.name })
  Assert-ResourceFixture ($unnamed.Count -eq 1 -and $unnamed[0].cpuPercent -eq 0 -and
    $unnamed[0].memoryUsageBytes -eq 100000 -and $unnamed[0].memoryLimitBytes -eq 2000000 -and
    $unnamed[0].memoryUsagePercent -eq 5 -and $unnamed[0].pids -eq 0) "Boundary metrics, memory percentage or unsafe-name handling were incorrect: $($healthyResult.Stdout)"
  Assert-ResourceFixture ($healthyResult.Stdout -notmatch 'synthetic-docker-secret|private-host-path|synthetic-private-path|0123456789ab|123456789abc|unreadable-host-path') "Healthy JSON leaked raw diagnostics, host paths or container IDs."
  $passCount++
  Write-Host "PASS healthy snapshot reports selected containers, parses metrics to bytes, and omits unsafe identifiers"

  $noRunningResult = Invoke-ResourceCase "no-running"
  $noRunning = Read-ResourceJson $noRunningResult "no running containers"
  Assert-ResourceFixture ($noRunningResult.ExitCode -ne 0 -and $noRunning.status -ceq "ERROR" -and $noRunning.healthy -eq $false -and
    $noRunning.containerCount -eq 0 -and $noRunning.containers.Count -eq 0 -and $noRunning.error -ceq "no_running_containers") "No-running case did not return a fixed error: $($noRunningResult.Stdout)"
  Assert-ResourceReadOnlyCalls $noRunningResult "no running containers" 1 $false
  Assert-ResourceFixture ($noRunningResult.Stdout -notmatch 'synthetic-docker-secret|private-host-path|0123456789ab|123456789abc') "No-running error leaked fake Docker details."
  $passCount++
  Write-Host "PASS no-running deployment returns the fixed error and stops before stats"

  $statsFailureResult = Invoke-ResourceCase "stats-failure"
  $statsFailure = Read-ResourceJson $statsFailureResult "stats failure"
  Assert-ResourceFixture ($statsFailureResult.ExitCode -ne 0 -and $statsFailure.status -ceq "ERROR" -and $statsFailure.error -ceq "docker_stats_query_failed" -and
    $statsFailure.containers.Count -eq 0) "Stats failure did not return its fixed error: $($statsFailureResult.Stdout)"
  Assert-ResourceReadOnlyCalls $statsFailureResult "stats failure" 2 $true
  Assert-ResourceFixture ($statsFailureResult.Stdout -notmatch 'synthetic-docker-secret|private-host-path|0123456789ab|123456789abc' -and
    [string]::IsNullOrWhiteSpace($statsFailureResult.Stderr)) "Stats failure leaked diagnostics or IDs."
  $passCount++
  Write-Host "PASS Docker stats failure is sanitized and nonzero"

  $statsInvalidResult = Invoke-ResourceCase "stats-invalid"
  $statsInvalid = Read-ResourceJson $statsInvalidResult "invalid stats output"
  Assert-ResourceFixture ($statsInvalidResult.ExitCode -ne 0 -and $statsInvalid.status -ceq "ERROR" -and $statsInvalid.error -ceq "docker_stats_output_invalid") "Invalid stats output was accepted: $($statsInvalidResult.Stdout)"
  Assert-ResourceReadOnlyCalls $statsInvalidResult "invalid stats output" 2 $true
  Assert-ResourceFixture ($statsInvalidResult.Stdout -notmatch 'synthetic-private-path|0123456789ab|123456789abc') "Invalid stats output leaked fake paths or container IDs."
  $passCount++
  Write-Host "PASS malformed Docker stats output returns a fixed sanitized error"

  $statsTimeoutResult = Invoke-ResourceCase "stats-timeout" 1
  $statsTimeout = Read-ResourceJson $statsTimeoutResult "stats timeout"
  Assert-ResourceFixture ($statsTimeoutResult.ExitCode -ne 0 -and $statsTimeout.error -ceq "docker_stats_query_timeout" -and
    $statsTimeout.status -ceq "ERROR" -and $statsTimeoutResult.ElapsedSeconds -lt 8) "Docker stats timeout was not bounded or returned the wrong fixed error: $($statsTimeoutResult.Stdout)"
  Assert-ResourceReadOnlyCalls $statsTimeoutResult "stats timeout" 2 $true
  Assert-ResourceFixture ($statsTimeoutResult.Stdout -notmatch 'synthetic-docker-secret|private-host-path|0123456789ab|123456789abc' -and
    [string]::IsNullOrWhiteSpace($statsTimeoutResult.Stderr)) "Timed-out Docker stats output leaked diagnostics or IDs."
  $passCount++
  Write-Host "PASS Docker stats timeout is bounded, sanitized, and stops after read-only queries"

  Write-Host ("PASS total: {0}/5 resource snapshot cases" -f $passCount)
} finally {
  $resolvedRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if ($resolvedRoot.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedRoot) -match '^remoteassist-resource-report-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
