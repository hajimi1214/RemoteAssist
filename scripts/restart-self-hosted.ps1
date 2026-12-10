[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string[]]$Service = @(),
  [ValidateRange(1, 300)]
  [int]$HealthTimeoutSeconds = 60
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
$allowedServices = @("postgres", "signaling", "coturn", "caddy")
$selectedServices = @()
$seenServices = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
if ($Service.Count -eq 0) {
  throw "Specify one or more runtime services: postgres, signaling, coturn, caddy."
}
foreach ($serviceName in $Service) {
  if ([string]::IsNullOrWhiteSpace($serviceName) -or $serviceName -notin $allowedServices -or !$seenServices.Add($serviceName)) {
    throw "Service names must be unique runtime services: postgres, signaling, coturn, caddy."
  }
  $selectedServices += $serviceName.ToLowerInvariant()
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

function ConvertTo-WindowsCommandLine([string[]]$Arguments) {
  return [string]::Join(' ', [string[]]@($Arguments | ForEach-Object { '"' + [string]$_ + '"' }))
}
function Stop-DockerStatusProcess([System.Diagnostics.Process]$Process) {
  if ($Process.HasExited) { return }
  $killTree = [System.Diagnostics.Process].GetMethod('Kill', [type[]]@([bool]))
  if ($killTree) {
    try { $null = $killTree.Invoke($Process, [object[]]@($true)) } catch { }
  } else {
    $taskkill = if (![string]::IsNullOrWhiteSpace($env:SystemRoot)) { Join-Path $env:SystemRoot 'System32\taskkill.exe' } else { '' }
    if ($taskkill -and (Test-Path -LiteralPath $taskkill -PathType Leaf)) {
      $null = & $taskkill /PID $Process.Id /T /F 2>$null
    }
    if (!$Process.HasExited) {
      try { $Process.Kill() } catch { }
    }
  }
  if (!$Process.WaitForExit(5000)) {
    try { $Process.Kill() } catch { }
    $Process.WaitForExit()
  }
}

function Invoke-BoundedDockerStatus([string]$DockerPath, [string[]]$Arguments, [int]$TimeoutMilliseconds) {
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $DockerPath
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  if ($startInfo.PSObject.Properties['ArgumentList']) {
    foreach ($argument in $Arguments) { $startInfo.ArgumentList.Add([string]$argument) }
  } else {
    $startInfo.Arguments = ConvertTo-WindowsCommandLine $Arguments
  }

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw 'Could not start Docker CLI.' }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit([Math]::Max(1, $TimeoutMilliseconds))) {
      Stop-DockerStatusProcess $process
      $null = $stdoutTask.GetAwaiter().GetResult()
      $null = $stderrTask.GetAwaiter().GetResult()
      return [pscustomobject]@{ TimedOut = $true; ExitCode = $null; Output = '' }
    }
    $output = $stdoutTask.GetAwaiter().GetResult()
    $null = $stderrTask.GetAwaiter().GetResult()
    return [pscustomobject]@{ TimedOut = $false; ExitCode = $process.ExitCode; Output = [string]$output }
  } finally {
    if (!$process.HasExited) { Stop-DockerStatusProcess $process }
    $process.Dispose()
  }
}

$EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
$ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw "Deployment env file not found: $EnvFile" }
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) { throw "Docker Compose file not found: $ComposeFile" }
if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker CLI was not found." }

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

$dockerEngineAvailable = $false
try {
  docker info 1>$null 2>$null
  $dockerEngineAvailable = $LASTEXITCODE -eq 0
} catch {
  $dockerEngineAvailable = $false
}
if (!$dockerEngineAvailable) {
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

if ($selectedServices -contains "signaling") {
  Write-Warning "Restarting signaling interrupts active sessions; clients must create or join a new session."
}

$composePrefix = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composePrefix += @("--project-name", $ProjectName) }
$composePrefix += @("--env-file", $EnvFile, "-f", $ComposeFile)
$composeArguments = $composePrefix + @("restart") + $selectedServices
try {
  $null = @(docker @composeArguments 2>&1)
} catch {
  throw "Docker Compose restart could not be invoked. Check Docker Compose access and retry."
}
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) { throw "Docker Compose restart failed (exit $exitCode)." }

$deadline = [DateTime]::UtcNow.AddSeconds($HealthTimeoutSeconds)
$dockerExecutable = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$dockerExecutable) {
  throw "Docker CLI executable was not found; the bounded health query could not be started."
}
$healthSummary = @()
$allSelectedServicesHealthy = $false
do {
  $statusArguments = $composePrefix + @("ps", "--all", "--format", "json")
  $remainingMilliseconds = [int][Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
  if ($remainingMilliseconds -lt 0) { $remainingMilliseconds = 0 }
  try {
    $statusResult = Invoke-BoundedDockerStatus $dockerExecutable.Source $statusArguments $remainingMilliseconds
  } catch {
    throw "Restart succeeded, but the selected service health could not be queried; readiness is unverified."
  }
  if ($statusResult.TimedOut) {
    throw "Restart succeeded, but the selected service health query exceeded its remaining readiness deadline; readiness is unverified."
  }
  $statusOutput = [string]$statusResult.Output
  $statusExitCode = [int]$statusResult.ExitCode
  if ($statusExitCode -ne 0) {
    throw "Restart succeeded, but the selected service health query failed (exit $statusExitCode); readiness is unverified."
  }

  $statusRecords = @()
  if (![string]::IsNullOrWhiteSpace($statusOutput)) {
    try {
      $parsedStatus = ConvertFrom-Json -InputObject $statusOutput -ErrorAction Stop
      if ($null -eq $parsedStatus) { throw "Empty status data." }
    } catch {
      try {
        $parsedStatus = @($statusOutput -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
          ConvertFrom-Json -InputObject $_ -ErrorAction Stop
        })
      } catch {
        throw "Restart succeeded, but Compose returned an invalid service health response; readiness is unverified."
      }
    }
    if ($parsedStatus -is [System.Array]) { $statusRecords = @($parsedStatus) }
    else { $statusRecords = @($parsedStatus) }
  }

  $containers = @()
  foreach ($record in $statusRecords) {
    $serviceProperty = $record.PSObject.Properties["Service"]
    $stateProperty = $record.PSObject.Properties["State"]
    if (!$serviceProperty -or !$stateProperty -or [string]::IsNullOrWhiteSpace([string]$serviceProperty.Value)) {
      throw "Restart succeeded, but Compose returned an invalid service health response; readiness is unverified."
    }
    $healthProperty = $record.PSObject.Properties["Health"]
    $rawState = ([string]$stateProperty.Value).ToLowerInvariant()
    $rawHealth = if ($healthProperty) { ([string]$healthProperty.Value).ToLowerInvariant() } else { "" }
    $containers += [pscustomobject]@{
      Service = [string]$serviceProperty.Value
      State = if ($rawState -in @("running", "exited", "created", "paused", "restarting", "removing", "dead")) { $rawState } else { "unknown" }
      Health = if ([string]::IsNullOrWhiteSpace($rawHealth)) { "not_reported" } elseif ($rawHealth -in @("healthy", "unhealthy", "starting")) { $rawHealth } else { "unknown" }
    }
  }

  $healthSummary = @()
  $allSelectedServicesHealthy = $true
  foreach ($serviceName in $selectedServices) {
    $instances = @($containers | Where-Object { $_.Service -ceq $serviceName })
    if (!$instances.Count) {
      $healthSummary += "$serviceName=missing/unknown"
      $allSelectedServicesHealthy = $false
      continue
    }
    foreach ($instance in $instances) {
      $healthSummary += "$serviceName=$($instance.State)/$($instance.Health)"
      if ($instance.State -cne "running" -or $instance.Health -cne "healthy") {
        $allSelectedServicesHealthy = $false
      }
    }
  }

  if ($allSelectedServicesHealthy) { break }
  $remainingMilliseconds = [int][Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
  if ($remainingMilliseconds -le 0) { break }
  Start-Sleep -Milliseconds ([Math]::Min(2000, $remainingMilliseconds))
} while ($true)

if (!$allSelectedServicesHealthy) {
  throw ("Restart completed, but selected services did not become healthy within {0}s: {1}." -f $HealthTimeoutSeconds, ($healthSummary -join ", "))
}
Write-Host ("Restart succeeded; selected service health: {0}." -f ($healthSummary -join ", "))
