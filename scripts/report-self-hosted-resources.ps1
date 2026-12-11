[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [ValidateRange(1, 300)]
  [int]$QueryTimeoutSeconds = 15,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")

function Write-ResourceResult([string]$Status, [object[]]$Containers, [object]$ErrorCode, [int]$ExitCode = 0) {
  if ($Json) {
    [ordered]@{
      status = $Status
      healthy = $Status -ceq "HEALTHY"
      containerCount = @($Containers).Count
      containers = @($Containers)
      error = $ErrorCode
    } | ConvertTo-Json -Depth 5 -Compress | Write-Output
  } elseif ($Status -ceq "HEALTHY") {
    Write-Output ("Self-hosted resource snapshot: HEALTHY ({0} running containers)" -f @($Containers).Count)
    foreach ($container in $Containers) {
      $name = if ([string]::IsNullOrEmpty([string]$container.name)) { "unknown" } else { [string]$container.name }
      $memoryPercent = if ($null -eq $container.memoryUsagePercent) { "unknown" } else { "{0:N2}%" -f [double]$container.memoryUsagePercent }
      Write-Output ("  {0}: CPU={1:N2}%; memory={2}/{3} bytes ({4}); PIDs={5}" -f
        $name, $container.cpuPercent, $container.memoryUsageBytes, $container.memoryLimitBytes, $memoryPercent, $container.pids)
    }
    Write-Output "This is a point-in-time Docker snapshot; it does not predict capacity or service health."
  } else {
    Write-Output ("Self-hosted resource snapshot: ERROR ({0})" -f $ErrorCode)
  }
  if ($ExitCode -ne 0) { exit $ExitCode }
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

function Get-ResourceQueryBudget {
  return [int][Math]::Ceiling(($queryDeadline - [DateTime]::UtcNow).TotalMilliseconds)
}

function Invoke-ResourceDockerRead([string[]]$Arguments, [int]$TimeoutMilliseconds) {
  return Invoke-BoundedDockerStatus $dockerPath $Arguments $TimeoutMilliseconds
}

function Convert-MemoryValueToBytes([string]$Value, [ref]$Bytes) {
  if ($Value -notmatch '\A\s*([0-9]+(?:\.[0-9]+)?)\s*(B|kB|MB|GB|TB|PB|KiB|MiB|GiB|TiB|PiB)\s*\z') { return $false }
  $amount = [double]0
  if (![double]::TryParse($Matches[1], [System.Globalization.NumberStyles]::AllowDecimalPoint,
      [System.Globalization.CultureInfo]::InvariantCulture, [ref]$amount) -or $amount -lt 0 -or
      [double]::IsNaN($amount) -or [double]::IsInfinity($amount)) { return $false }

  $factor = switch -CaseSensitive ($Matches[2]) {
    "B" { [double]1 }
    "kB" { [double]1000 }
    "MB" { [double]1000000 }
    "GB" { [double]1000000000 }
    "TB" { [double]1000000000000 }
    "PB" { [double]1000000000000000 }
    "KiB" { [double]1024 }
    "MiB" { [double]1048576 }
    "GiB" { [double]1073741824 }
    "TiB" { [double]1099511627776 }
    "PiB" { [double]1125899906842624 }
    default { return $false }
  }
  $scaled = $amount * $factor
  if ([double]::IsNaN($scaled) -or [double]::IsInfinity($scaled) -or $scaled -gt [long]::MaxValue) { return $false }
  $Bytes.Value = [long][Math]::Round($scaled, [MidpointRounding]::AwayFromZero)
  return $true
}

if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  Write-ResourceResult "ERROR" @() "invalid_project_name" 1
}

try {
  $EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
  $ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
} catch {
  Write-ResourceResult "ERROR" @() "invalid_deployment_path" 1
}
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
  Write-ResourceResult "ERROR" @() "env_file_not_found" 1
}
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) {
  Write-ResourceResult "ERROR" @() "compose_file_not_found" 1
}

$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
if (!$docker) { Write-ResourceResult "ERROR" @() "docker_cli_not_found" 1 }
$dockerPath = if (![string]::IsNullOrWhiteSpace([string]$docker.Source)) { [string]$docker.Source } else { [string]$docker.Name }

$queryDeadline = [DateTime]::UtcNow.AddSeconds($QueryTimeoutSeconds)
$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "ps", "-q")
$remainingMilliseconds = Get-ResourceQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-ResourceResult "ERROR" @() "compose_status_query_timeout" 1
}
try {
  $composeResult = Invoke-ResourceDockerRead $composeArguments $remainingMilliseconds
} catch {
  Write-ResourceResult "ERROR" @() "compose_status_query_failed" 1
}
if ($composeResult.TimedOut) {
  Write-ResourceResult "ERROR" @() "compose_status_query_timeout" 1
}
if ($composeResult.ExitCode -ne 0) {
  Write-ResourceResult "ERROR" @() "compose_status_query_failed" 1
}
$containerIds = @([string]$composeResult.Output -split "`r?`n" |
  ForEach-Object { $_.Trim() } |
  Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($containerIds.Count -eq 0) { Write-ResourceResult "ERROR" @() "no_running_containers" 1 }
if (@($containerIds | Where-Object { $_ -cnotmatch '\A[0-9a-fA-F]{12,64}\z' }).Count -gt 0) {
  Write-ResourceResult "ERROR" @() "compose_container_output_invalid" 1
}

$statsArguments = @("stats", "--no-stream", "--format", "{{json .}}") + $containerIds
$remainingMilliseconds = Get-ResourceQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-ResourceResult "ERROR" @() "docker_stats_query_timeout" 1
}
try {
  $statsResult = Invoke-ResourceDockerRead $statsArguments $remainingMilliseconds
} catch {
  Write-ResourceResult "ERROR" @() "docker_stats_query_failed" 1
}
if ($statsResult.TimedOut) {
  Write-ResourceResult "ERROR" @() "docker_stats_query_timeout" 1
}
if ($statsResult.ExitCode -ne 0) {
  Write-ResourceResult "ERROR" @() "docker_stats_query_failed" 1
}

$statsLines = @([string]$statsResult.Output -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($statsLines.Count -ne $containerIds.Count) {
  Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
}
$containers = @()
foreach ($line in $statsLines) {
  try {
    $record = ConvertFrom-Json -InputObject $line -ErrorAction Stop
  } catch {
    Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
  }
  $nameProperty = $record.PSObject.Properties["Name"]
  $cpuProperty = $record.PSObject.Properties["CPUPerc"]
  $memoryProperty = $record.PSObject.Properties["MemUsage"]
  $pidsProperty = $record.PSObject.Properties["PIDs"]
  if (!$nameProperty -or !$cpuProperty -or !$memoryProperty -or !$pidsProperty) {
    Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
  }

  $name = $null
  $nameMatch = [regex]::Match([string]$nameProperty.Value, '\A/?([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\z')
  if ($nameMatch.Success) { $name = $nameMatch.Groups[1].Value }
  $cpuText = ([string]$cpuProperty.Value).Trim()
  if ($cpuText -notmatch '\A([0-9]+(?:\.[0-9]+)?)%\z') {
    Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
  }
  $cpuPercent = [double]0
  if (![double]::TryParse($Matches[1], [System.Globalization.NumberStyles]::AllowDecimalPoint,
      [System.Globalization.CultureInfo]::InvariantCulture, [ref]$cpuPercent) -or
      [double]::IsNaN($cpuPercent) -or [double]::IsInfinity($cpuPercent)) {
    Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
  }

  $memoryParts = ([string]$memoryProperty.Value) -split '\s*/\s*', 2
  $memoryUsageBytes = [long]0
  $memoryLimitBytes = [long]0
  if ($memoryParts.Count -ne 2 -or
      !(Convert-MemoryValueToBytes $memoryParts[0] ([ref]$memoryUsageBytes)) -or
      !(Convert-MemoryValueToBytes $memoryParts[1] ([ref]$memoryLimitBytes))) {
    Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
  }

  $pids = [long]0
  if (![long]::TryParse([string]$pidsProperty.Value, [System.Globalization.NumberStyles]::Integer,
      [System.Globalization.CultureInfo]::InvariantCulture, [ref]$pids) -or $pids -lt 0) {
    Write-ResourceResult "ERROR" @() "docker_stats_output_invalid" 1
  }
  $containers += [pscustomobject]@{
    name = $name
    cpuPercent = $cpuPercent
    memoryUsageBytes = $memoryUsageBytes
    memoryLimitBytes = $memoryLimitBytes
    memoryUsagePercent = if ($memoryLimitBytes -gt 0) { [Math]::Round(([double]$memoryUsageBytes / [double]$memoryLimitBytes) * 100.0, 2) } else { $null }
    pids = $pids
  }
}

Write-ResourceResult "HEALTHY" $containers $null 0
