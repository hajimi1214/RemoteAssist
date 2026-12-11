[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string[]]$Service = @(),
  [ValidateRange(1, 2147483647)]
  [int]$Tail = 200,
  [string]$Since,
  [string]$Until,
  [switch]$Timestamps,
  [switch]$NoColor,
  [switch]$Follow,
  [switch]$Json,
  [ValidateRange(1, 300)]
  [int]$DockerTimeoutSeconds = 30
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
$sinceSpecified = $PSBoundParameters.ContainsKey("Since")
if ($sinceSpecified -and $Since -notmatch '^0*[1-9][0-9]*[smh]$') {
  throw "Invalid log time range. Use a positive integer followed by s, m, or h (for example, 30m)."
}
$untilSpecified = $PSBoundParameters.ContainsKey("Until")
if ($untilSpecified -and $Until -notmatch '^0*[1-9][0-9]*[smh]$') {
  throw "Invalid log time range. Use a positive integer followed by s, m, or h (for example, 30m)."
}
if ($sinceSpecified -and $untilSpecified) {
  Add-Type -AssemblyName System.Numerics
  $secondsPerUnit = @{ s = 1; m = 60; h = 3600 }
  $sinceSeconds = [System.Numerics.BigInteger]::Parse($Since.Substring(0, $Since.Length - 1)) * $secondsPerUnit[$Since.Substring($Since.Length - 1)]
  $untilSeconds = [System.Numerics.BigInteger]::Parse($Until.Substring(0, $Until.Length - 1)) * $secondsPerUnit[$Until.Substring($Until.Length - 1)]
  if ($sinceSeconds -le $untilSeconds) {
    throw "Invalid log time range. Since must be greater than Until so the start precedes the end."
  }
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

$EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
$ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw "Deployment env file not found: $EnvFile" }
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) { throw "Docker Compose file not found: $ComposeFile" }
$dockerCommand = Get-Command docker -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$dockerCommand) { throw "Docker CLI was not found. Install Docker Desktop or the Docker CLI, then retry." }
$dockerPath = if ($dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application) { $dockerCommand.Source } else { $dockerCommand.Name }
$useBoundedDockerProcess = $dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application -and
  [System.IO.Path]::GetExtension([string]$dockerPath).ToLowerInvariant() -notin @(".cmd", ".bat")
foreach ($serviceName in $Service) {
  if ([string]::IsNullOrWhiteSpace($serviceName) -or $serviceName -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]*$') {
    throw "Invalid Compose service name. Use a service name from the selected Compose file."
  }
}

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
try {
  # Rendered Compose output can contain secrets, so validate it without displaying it.
  $verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
  $null = @(& $verifier @verifierArguments *>&1)
  $validationExitCode = $LASTEXITCODE
} catch {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}
if ($validationExitCode -ne 0) {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}

$engineResult = $null
try {
  if ($useBoundedDockerProcess) {
    $engineResult = Invoke-BoundedDockerStatus $dockerPath @("info") ($DockerTimeoutSeconds * 1000)
  } else {
    & $dockerPath info 1>$null 2>$null
    $engineResult = [pscustomobject]@{ TimedOut = $false; ExitCode = $LASTEXITCODE; Output = "" }
  }
} catch {
  $engineResult = $null
}
if ($engineResult -and $engineResult.TimedOut) {
  throw "Docker Engine preflight timed out (docker_engine_query_timeout). Start Docker Desktop or check the active Docker context, then retry."
}
if (!$engineResult -or $engineResult.ExitCode -ne 0) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "logs", "--tail", [string]$Tail)
if ($sinceSpecified) { $composeArguments += @("--since", $Since) }
if ($untilSpecified) { $composeArguments += @("--until", $Until) }
if ($Timestamps) { $composeArguments += "--timestamps" }
if ($NoColor) { $composeArguments += "--no-color" }
if ($Follow) { $composeArguments += "--follow" }
$composeArguments += $Service

function Protect-ComposeLogLine([string]$Line) {
  if ($null -eq $Line) { return "" }

  # Redact URI user-info before key/value masking so credentials are hidden even
  # when the URL is logged outside a DATABASE_URL field.
  $safeLine = [regex]::Replace($Line, '(?i)(\b[a-z][a-z0-9+.-]*://)[^/\s@]+@', '$1[REDACTED]@')

  $sensitiveAssignment = '(?i)\b([a-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|DATABASE_URL|JWT|API_KEY|APIKEY|CREDENTIALS)[a-z0-9_]*)(\s*[:=]\s*)("[^"\r\n]*"|''[^''\r\n]*'')'
  $safeLine = [regex]::Replace($safeLine, $sensitiveAssignment, [System.Text.RegularExpressions.MatchEvaluator]{
    param($match)
    $value = $match.Groups[3].Value
    return $match.Groups[1].Value + $match.Groups[2].Value + $value.Substring(0, 1) + "[REDACTED]" + $value.Substring($value.Length - 1, 1)
  })
  $unquotedSensitiveAssignment = '(?i)\b([a-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|DATABASE_URL|JWT|API_KEY|APIKEY|CREDENTIALS)[a-z0-9_]*)(\s*[:=]\s*)([^\s,;]+)'
  $safeLine = [regex]::Replace($safeLine, $unquotedSensitiveAssignment, '$1$2[REDACTED]')
  $safeLine = [regex]::Replace($safeLine, '(?i)(\bauthorization\s*[:=]\s*bearer\s+)[^\s,;]+', '$1[REDACTED]')
  return $safeLine
}

function ConvertTo-SafeComposeLogLine([object]$Record) {
  $line = if ($Record -is [System.Management.Automation.ErrorRecord]) { $Record.ToString() } else { [string]$Record }
  return Protect-ComposeLogLine $line
}

function Write-SafeComposeLogRecord([object]$Record) {
  $line = ConvertTo-SafeComposeLogLine $Record
  if ($Json) {
    Write-Output (ConvertTo-Json -InputObject ([ordered]@{ line = $line }) -Compress -Depth 3)
  } else {
    Write-Output $line
  }
}

try {
  if ($Follow) {
    # Keep follow mode streaming; each line is sanitized as it arrives.
    & $dockerPath @composeArguments 2>&1 | ForEach-Object {
      Write-SafeComposeLogRecord $_
    }
    $exitCode = $LASTEXITCODE
  } elseif ($useBoundedDockerProcess) {
    # Capture through the bounded process helper so timeout output cannot leak.
    $logsResult = Invoke-BoundedDockerStatus $dockerPath $composeArguments ($DockerTimeoutSeconds * 1000)
  } else {
    # Non-follow mode captures both streams so no raw Compose output can escape.
    $composeOutput = @(& $dockerPath @composeArguments 2>&1)
    $exitCode = $LASTEXITCODE
  }
} catch {
  throw "Docker Compose logs could not be invoked. Check Docker Compose access and retry."
}
if (!$Follow -and $useBoundedDockerProcess) {
  if ($logsResult.TimedOut) {
    throw "Docker Compose logs timed out (compose_logs_query_timeout). Check Docker Engine and Compose access, then retry."
  }
  $exitCode = $logsResult.ExitCode
  $composeOutput = @()
  foreach ($nativeStream in @([string]$logsResult.Output, [string]$logsResult.Error)) {
    if ($nativeStream.EndsWith("`r`n", [System.StringComparison]::Ordinal)) {
      $nativeStream = $nativeStream.Substring(0, $nativeStream.Length - 2)
    } elseif ($nativeStream.EndsWith("`n", [System.StringComparison]::Ordinal)) {
      $nativeStream = $nativeStream.Substring(0, $nativeStream.Length - 1)
    }
    if (![string]::IsNullOrEmpty($nativeStream)) { $composeOutput += @($nativeStream -split "`r?`n") }
  }
}
if (!$Follow) {
  foreach ($record in $composeOutput) {
    Write-SafeComposeLogRecord $record
  }
}
if ($exitCode -ne 0) { throw "Docker Compose logs failed (exit $exitCode)." }
