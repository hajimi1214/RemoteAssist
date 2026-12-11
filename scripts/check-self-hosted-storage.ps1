[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [ValidateRange(1, 300)]
  [int]$QueryTimeoutSeconds = 15,
  [switch]$RequirePersistentStorage,
  [switch]$RequireWritableStorage,
  [long]$MinimumAvailableSpaceBytes = 0,
  [int]$MinimumAvailableSpacePercent = 0
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")

function Write-StorageResult(
  [string]$Status,
  [bool]$Healthy,
  [object]$StorageType,
  [object]$VolumeName,
  [object]$MountReadOnly,
  [object]$ErrorCode,
  [int]$ExitCode = 0,
  [object]$AvailableSpaceBytes = $null,
  [object]$AvailableSpacePercent = $null
) {
  $result = [ordered]@{
    status = $Status
    healthy = $Healthy
    storageType = $StorageType
    volumeName = $VolumeName
    mountReadOnly = $MountReadOnly
    error = $ErrorCode
  }
  if ($minimumSpaceBytesCheckEnabled) {
    $result.availableSpaceBytes = $AvailableSpaceBytes
    $result.minimumAvailableSpaceBytes = $MinimumAvailableSpaceBytes
  }
  if ($minimumSpacePercentCheckEnabled) {
    $result.availableSpacePercent = $AvailableSpacePercent
    $result.minimumAvailableSpacePercent = $MinimumAvailableSpacePercent
  }
  $result | ConvertTo-Json -Depth 3 -Compress | Write-Output
  if ($ExitCode -ne 0) { exit $ExitCode }
}

$minimumSpaceBytesCheckEnabled = $false
$minimumSpacePercentCheckEnabled = $false
$spaceQueryEnabled = $false
if ($MinimumAvailableSpacePercent -lt 0 -or $MinimumAvailableSpacePercent -gt 100) {
  Write-StorageResult "ERROR" $false $null $null $null "invalid_minimum_available_space_percent" 1
}
if ($MinimumAvailableSpaceBytes -lt 0) {
  Write-StorageResult "ERROR" $false $null $null $null "invalid_minimum_available_space" 1
}
$minimumSpacePercentCheckEnabled = $MinimumAvailableSpacePercent -gt 0
$minimumSpaceBytesCheckEnabled = $MinimumAvailableSpaceBytes -gt 0
$spaceQueryEnabled = $minimumSpaceBytesCheckEnabled -or $minimumSpacePercentCheckEnabled

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  Write-StorageResult "ERROR" $false $null $null $null "invalid_project_name" 1
}

try {
  $EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
  $ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
} catch {
  Write-StorageResult "ERROR" $false $null $null $null "invalid_deployment_path" 1
}
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
  Write-StorageResult "ERROR" $false $null $null $null "env_file_not_found" 1
}
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) {
  Write-StorageResult "ERROR" $false $null $null $null "compose_file_not_found" 1
}

$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
if (!$docker) {
  Write-StorageResult "ERROR" $false $null $null $null "docker_cli_not_found" 1
}

$queryDeadline = [DateTime]::UtcNow.AddSeconds($QueryTimeoutSeconds)
# The existing storage fixture uses a command shim. Keep that in-process path
# for compatibility; real Docker applications use the bounded child process.
$useBoundedDockerProcess = [System.IO.Path]::GetExtension([string]$docker.Source).ToLowerInvariant() -notin @(".cmd", ".bat")

function Invoke-StorageDockerRead([string[]]$Arguments, [int]$TimeoutMilliseconds) {
  if ($useBoundedDockerProcess) {
    return Invoke-BoundedDockerStatus $docker.Source $Arguments $TimeoutMilliseconds
  }
  $output = @(& $docker.Source @Arguments 2>$null | ForEach-Object { [string]$_ }) -join "`n"
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $LASTEXITCODE; Output = $output }
}

function Get-StorageQueryBudget {
  return [int][Math]::Ceiling(($queryDeadline - [DateTime]::UtcNow).TotalMilliseconds)
}

# Keep Compose and inspect output in memory: inspect data can contain host paths.
$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "ps", "-q", "postgres")
$remainingMilliseconds = Get-StorageQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-StorageResult "ERROR" $false $null $null $null "compose_status_query_timeout" 1
}
try {
  $composeResult = Invoke-StorageDockerRead $composeArguments $remainingMilliseconds
} catch {
  Write-StorageResult "ERROR" $false $null $null $null "compose_status_query_failed" 1
}
if ($composeResult.TimedOut) {
  Write-StorageResult "ERROR" $false $null $null $null "compose_status_query_timeout" 1
}
if ($composeResult.ExitCode -ne 0) {
  Write-StorageResult "ERROR" $false $null $null $null "compose_status_query_failed" 1
}
$containerOutput = [string]$composeResult.Output
$containerIds = @($containerOutput -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($containerIds.Count -eq 0) {
  Write-StorageResult "ERROR" $false $null $null $null "postgres_container_not_running" 1
}
if ($containerIds.Count -ne 1) {
  Write-StorageResult "ERROR" $false $null $null $null "postgres_container_ambiguous" 1
}
if ($containerIds[0] -cnotmatch '\A[0-9a-fA-F]{12,64}\z') {
  Write-StorageResult "ERROR" $false $null $null $null "invalid_container_id" 1
}

try {
  $inspectArguments = @("inspect", "--format", "{{json .Mounts}}", $containerIds[0])
  $remainingMilliseconds = Get-StorageQueryBudget
  if ($remainingMilliseconds -le 0) {
    Write-StorageResult "ERROR" $false $null $null $null "container_inspect_timeout" 1
  }
  $inspectResult = Invoke-StorageDockerRead $inspectArguments $remainingMilliseconds
} catch {
  Write-StorageResult "ERROR" $false $null $null $null "container_inspect_failed" 1
}
if ($inspectResult.TimedOut) {
  Write-StorageResult "ERROR" $false $null $null $null "container_inspect_timeout" 1
}
if ($inspectResult.ExitCode -ne 0) {
  Write-StorageResult "ERROR" $false $null $null $null "container_inspect_failed" 1
}
$inspectOutput = [string]$inspectResult.Output

$mounts = $null
if ([string]::IsNullOrWhiteSpace($inspectOutput) -or $inspectOutput.TrimStart()[0] -cne '[') {
  Write-StorageResult "ERROR" $false $null $null $null "container_inspect_invalid_json" 1
}
try {
  $mounts = ConvertFrom-Json -InputObject $inspectOutput -ErrorAction Stop
} catch {
  Write-StorageResult "ERROR" $false $null $null $null "container_inspect_invalid_json" 1
}

$dataMounts = @($mounts | Where-Object {
  $destinationProperty = $_.PSObject.Properties["Destination"]
  $destinationProperty -and ([string]$destinationProperty.Value) -ceq "/var/lib/postgresql/data"
})
if ($dataMounts.Count -eq 0) {
  Write-StorageResult "ERROR" $false $null $null $null "postgres_data_mount_missing" 1
}
if ($dataMounts.Count -ne 1) {
  Write-StorageResult "ERROR" $false $null $null $null "postgres_data_mount_ambiguous" 1
}

$mount = $dataMounts[0]
$typeProperty = $mount.PSObject.Properties["Type"]
$readWriteProperty = $mount.PSObject.Properties["RW"]
if (!$typeProperty -or !$readWriteProperty -or $readWriteProperty.Value -isnot [bool]) {
  Write-StorageResult "ERROR" $false "unknown" $null $null "postgres_data_mount_invalid" 1
}
$storageType = ([string]$typeProperty.Value).ToLowerInvariant()
if ($storageType -notin @("volume", "bind", "tmpfs")) {
  Write-StorageResult "ERROR" $false "unknown" $null $null "postgres_data_mount_type_unknown" 1
}
$volumeName = $null
if ($storageType -ceq "volume") {
  $nameProperty = $mount.PSObject.Properties["Name"]
  if (!$nameProperty -or [string]::IsNullOrWhiteSpace([string]$nameProperty.Value)) {
    Write-StorageResult "ERROR" $false "volume" $null ([bool]!$readWriteProperty.Value) "postgres_data_volume_name_missing" 1
  }
  $volumeName = [string]$nameProperty.Value
  if ($volumeName -notmatch '\A[A-Za-z0-9][A-Za-z0-9_.-]*\z') {
    Write-StorageResult "ERROR" $false "volume" $null ([bool]!$readWriteProperty.Value) "postgres_data_volume_name_invalid" 1
  }
}

if ($RequirePersistentStorage -and $storageType -ceq "tmpfs") {
  Write-StorageResult "ERROR" $false $storageType $null ([bool]!$readWriteProperty.Value) "postgres_data_mount_ephemeral" 1
}
if ($RequireWritableStorage -and !$readWriteProperty.Value) {
  Write-StorageResult "ERROR" $false $storageType $volumeName $true "postgres_data_mount_read_only" 1
}

$availableSpaceBytes = $null
$availableSpacePercent = $null
if ($spaceQueryEnabled) {
  $remainingMilliseconds = Get-StorageQueryBudget
  if ($remainingMilliseconds -le 0) {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_query_timeout" 1
  }
  try {
    $spaceResult = Invoke-StorageDockerRead @("exec", $containerIds[0], "df", "-Pk", "/var/lib/postgresql/data") $remainingMilliseconds
  } catch {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_query_failed" 1
  }
  if ($spaceResult.TimedOut) {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_query_timeout" 1
  }
  if ($spaceResult.ExitCode -ne 0) {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_query_failed" 1
  }

  $spaceLines = @([string]$spaceResult.Output -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
  if ($spaceLines.Count -ne 2) {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_output_invalid" 1
  }
  $spaceFields = @($spaceLines[1].Trim() -split '\s+')
  $totalBlocks = [long]0
  $availableBlocks = [long]0
  $totalBlocksValid = $false
  $availableBlocksValid = $false
  if ($spaceFields.Count -ge 6) {
    $totalBlocksValid = [long]::TryParse([string]$spaceFields[1], [System.Globalization.NumberStyles]::None,
      [System.Globalization.CultureInfo]::InvariantCulture, [ref]$totalBlocks)
    $availableBlocksValid = [long]::TryParse([string]$spaceFields[3], [System.Globalization.NumberStyles]::None,
      [System.Globalization.CultureInfo]::InvariantCulture, [ref]$availableBlocks)
  }
  if ($spaceFields.Count -lt 6 -or $spaceFields[-1] -cne "/var/lib/postgresql/data" -or
      !$totalBlocksValid -or $totalBlocks -le 0 -or $totalBlocks -gt ([long]::MaxValue / 1024) -or
      !$availableBlocksValid -or $availableBlocks -lt 0 -or $availableBlocks -gt $totalBlocks -or
      $availableBlocks -gt ([long]::MaxValue / 1024)) {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_output_invalid" 1
  }
  $availableSpaceBytes = $availableBlocks * 1024
  $availableSpacePercentUnrounded = ([double]$availableBlocks / [double]$totalBlocks) * 100.0
  $availableSpacePercent = [Math]::Round($availableSpacePercentUnrounded, 2)
  if (($MinimumAvailableSpaceBytes -gt 0 -and $availableSpaceBytes -lt $MinimumAvailableSpaceBytes) -or
      ($minimumSpacePercentCheckEnabled -and $availableSpacePercentUnrounded -lt $MinimumAvailableSpacePercent)) {
    Write-StorageResult "ERROR" $false $storageType $volumeName ([bool]!$readWriteProperty.Value) "postgres_data_space_below_minimum" 1 $availableSpaceBytes $availableSpacePercent
  }
}

Write-StorageResult "INSPECTED" $true $storageType $volumeName ([bool]!$readWriteProperty.Value) $null 0 $availableSpaceBytes $availableSpacePercent
