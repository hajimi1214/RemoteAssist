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

function Write-ImageDriftResult(
  [string]$Status,
  [bool]$Healthy,
  [int]$ConfiguredImageCount,
  [int]$RunningImageCount,
  [object]$ErrorCode,
  [int]$ExitCode = 0
) {
  if ($Json) {
    [ordered]@{
      status = $Status
      healthy = $Healthy
      configuredImageCount = $ConfiguredImageCount
      runningImageCount = $RunningImageCount
      error = $ErrorCode
    } | ConvertTo-Json -Depth 3 -Compress | Write-Output
  } else {
    $suffix = if ($null -eq $ErrorCode) { "" } else { "; error=$ErrorCode" }
    Write-Output ("{0}: configuredImages={1}, runningImages={2}{3}" -f $Status, $ConfiguredImageCount, $RunningImageCount, $suffix)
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

if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "invalid_project_name" 1
}

try {
  $EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
  $ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
} catch {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "invalid_deployment_path" 1
}
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "env_file_not_found" 1
}
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_file_not_found" 1
}

$docker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$docker) { $docker = Get-Command docker -ErrorAction SilentlyContinue | Select-Object -First 1 }
if (!$docker) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "docker_cli_not_found" 1
}

# Keep command shims and function mocks usable in focused fixtures. Real
# application commands use the bounded child-process helper from the shared file.
$dockerPath = if ($docker.CommandType -eq [System.Management.Automation.CommandTypes]::Application) { $docker.Source } else { $docker.Name }
$useBoundedDockerProcess = $docker.CommandType -eq [System.Management.Automation.CommandTypes]::Application -and
  [System.IO.Path]::GetExtension([string]$dockerPath).ToLowerInvariant() -notin @(".cmd", ".bat")

function Invoke-ImageDockerRead([string[]]$Arguments, [int]$TimeoutMilliseconds) {
  if ($useBoundedDockerProcess) {
    return Invoke-BoundedDockerStatus $dockerPath $Arguments $TimeoutMilliseconds
  }
  $rawOutput = @(& $dockerPath @Arguments 2>$null)
  $exitCode = $LASTEXITCODE
  $output = @($rawOutput | ForEach-Object { [string]$_ }) -join "`n"
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $exitCode; Output = $output }
}

function Get-ImageQueryBudget {
  return [int][Math]::Ceiling(($queryDeadline - [DateTime]::UtcNow).TotalMilliseconds)
}

$queryDeadline = [DateTime]::UtcNow.AddSeconds($QueryTimeoutSeconds)

# Compose config parsing is the bounded configuration preflight. Keep it in
# the same deadline as the later read-only container queries.
$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "config", "--images")
$remainingMilliseconds = Get-ImageQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_config_query_timeout" 1
}
try {
  $configResult = Invoke-ImageDockerRead $composeArguments $remainingMilliseconds
} catch {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_config_query_failed" 1
}
if ($configResult.TimedOut) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_config_query_timeout" 1
}
if ($configResult.ExitCode -ne 0) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_config_query_failed" 1
}

$configuredImages = @([string]$configResult.Output -split "`r?`n" |
  ForEach-Object { $_.Trim() } |
  Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($configuredImages.Count -eq 0) {
  # Compose config must emit one image reference per configured image service.
  # An empty response is indistinguishable from a failed query after stderr is
  # redacted, so keep the public result at the fixed query-failure category.
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_config_query_failed" 1
}
if (@($configuredImages | Where-Object { $_ -match '\s' }).Count -gt 0) {
  Write-ImageDriftResult "UNKNOWN" $false 0 0 "compose_images_invalid" 1
}
$configuredImageSet = @($configuredImages | Sort-Object -Unique)

# Only running containers participate in the comparison. A stopped deployment
# cannot prove that its configured images are the images actually in use.
$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "ps", "-q")
$remainingMilliseconds = Get-ImageQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "compose_container_query_timeout" 1
}
try {
  $containerResult = Invoke-ImageDockerRead $composeArguments $remainingMilliseconds
} catch {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "compose_container_query_failed" 1
}
if ($containerResult.TimedOut) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "compose_container_query_timeout" 1
}
if ($containerResult.ExitCode -ne 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "compose_container_query_failed" 1
}
$containerIds = @([string]$containerResult.Output -split "`r?`n" |
  ForEach-Object { $_.Trim() } |
  Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($containerIds.Count -eq 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "no_running_containers" 1
}
if (@($containerIds | Where-Object { $_ -cnotmatch '\A[0-9a-fA-F]{12,64}\z' }).Count -gt 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "compose_container_output_invalid" 1
}

$inspectArguments = @("inspect", "--type=container", "--format", "{{json .Config.Image}}|{{json .Image}}") + $containerIds
$remainingMilliseconds = Get-ImageQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "container_inspect_timeout" 1
}
try {
  $inspectResult = Invoke-ImageDockerRead $inspectArguments $remainingMilliseconds
} catch {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "container_inspect_failed" 1
}
if ($inspectResult.TimedOut) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "container_inspect_timeout" 1
}
if ($inspectResult.ExitCode -ne 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count 0 "container_inspect_failed" 1
}

$inspectLines = @([string]$inspectResult.Output -split "`r?`n" |
  Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($inspectLines.Count -ne $containerIds.Count) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $inspectLines.Count "container_inspect_invalid_json" 1
}
$runningContainers = @()
foreach ($line in $inspectLines) {
  $separatorIndex = $line.IndexOf("|")
  if ($separatorIndex -le 0 -or $separatorIndex -eq ($line.Length - 1)) {
    Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningContainers.Count "container_inspect_invalid_json" 1
  }
  try {
    $imageReference = ConvertFrom-Json -InputObject $line.Substring(0, $separatorIndex) -ErrorAction Stop
    $imageId = ConvertFrom-Json -InputObject $line.Substring($separatorIndex + 1) -ErrorAction Stop
  } catch {
    Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningContainers.Count "container_inspect_invalid_json" 1
  }
  if ($imageReference -isnot [string] -or [string]::IsNullOrWhiteSpace($imageReference)) {
    Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningContainers.Count "container_image_missing" 1
  }
  if ($imageId -isnot [string] -or $imageId -cnotmatch '\Asha256:[0-9a-f]{64}\z') {
    Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningContainers.Count "container_inspect_invalid_json" 1
  }
  $runningContainers += [pscustomobject]@{ Reference = [string]$imageReference; ImageId = [string]$imageId }
}
$runningImageSet = @($runningContainers | ForEach-Object { $_.Reference } | Sort-Object -Unique)

$setsMatch = $configuredImageSet.Count -eq $runningImageSet.Count
if ($setsMatch) {
  foreach ($image in $configuredImageSet) {
    if ($runningImageSet -cnotcontains $image) {
      $setsMatch = $false
      break
    }
  }
}
if (!$setsMatch) {
  Write-ImageDriftResult "DRIFT" $false $configuredImageSet.Count $runningImageSet.Count "image_drift" 1
  return
}

$imageInspectArguments = @("image", "inspect", "--format", "{{.Id}}") + $configuredImageSet
$remainingMilliseconds = Get-ImageQueryBudget
if ($remainingMilliseconds -le 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningImageSet.Count "local_image_inspect_timeout" 1
}
try {
  $imageInspectResult = Invoke-ImageDockerRead $imageInspectArguments $remainingMilliseconds
} catch {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningImageSet.Count "local_image_inspect_failed" 1
}
if ($imageInspectResult.TimedOut) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningImageSet.Count "local_image_inspect_timeout" 1
}
if ($imageInspectResult.ExitCode -ne 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningImageSet.Count "local_image_inspect_failed" 1
}

$localImageIds = @([string]$imageInspectResult.Output -split "`r?`n" |
  ForEach-Object { $_.Trim() } |
  Where-Object { ![string]::IsNullOrWhiteSpace($_) })
if ($localImageIds.Count -ne $configuredImageSet.Count -or
    @($localImageIds | Where-Object { $_ -cnotmatch '\Asha256:[0-9a-f]{64}\z' }).Count -gt 0) {
  Write-ImageDriftResult "UNKNOWN" $false $configuredImageSet.Count $runningImageSet.Count "local_image_inspect_invalid" 1
}
$localImageIdsByReference = @{}
for ($index = 0; $index -lt $configuredImageSet.Count; $index++) {
  $localImageIdsByReference[[string]$configuredImageSet[$index]] = [string]$localImageIds[$index]
}
foreach ($container in $runningContainers) {
  if ($localImageIdsByReference[[string]$container.Reference] -cne [string]$container.ImageId) {
    Write-ImageDriftResult "DRIFT" $false $configuredImageSet.Count $runningImageSet.Count "image_drift" 1
  }
}
Write-ImageDriftResult "MATCH" $true $configuredImageSet.Count $runningImageSet.Count $null 0
return
