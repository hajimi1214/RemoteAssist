[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [string]$HealthCheckUrl = "",
  [ValidateRange(1, 300)]
  [int]$QueryTimeoutSeconds = 15,
  [switch]$RequireHealthy,
  [switch]$IncludeUptime,
  [switch]$IncludeBackupFreshness,
  [string]$BackupDirectory = "",
  [ValidateRange(1, 8760)]
  [int]$BackupMaxAgeHours = 24,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
. (Join-Path $PSScriptRoot "self-hosted-health-endpoint.ps1")
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
$backupDirectorySpecified = $PSBoundParameters.ContainsKey("BackupDirectory")

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    $Path = Join-Path $root $DefaultRelativePath
  } elseif (![System.IO.Path]::IsPathRooted($Path)) {
    $Path = Join-Path $root $Path
  }
  return [System.IO.Path]::GetFullPath($Path)
}

function New-StatusNextAction([string]$Code, [string]$Operation, [string]$Message, [bool]$RequiresExplicitUserAction = $true) {
  return [ordered]@{
    code = $Code
    operation = $Operation
    requiresExplicitUserAction = $RequiresExplicitUserAction
    message = $Message
  }
}

function Get-StatusNextAction([string]$FailureCode, [string]$RuntimeState = "PARTIAL", [bool]$Healthy = $false, [object]$HealthEndpoint = $null) {
  if ($Healthy) {
    return New-StatusNextAction "none" "none" "No action required; the local deployment status is healthy." $false
  }
  switch ($FailureCode) {
    "env_file_not_found" { return New-StatusNextAction "configure_env" "configure" "Create or select the deployment env file, then run configuration validation again." }
    "compose_file_not_found" { return New-StatusNextAction "select_compose_file" "configure" "Restore or select the Docker Compose file, then run configuration validation again." }
    "docker_cli_not_found" { return New-StatusNextAction "install_docker_cli" "install_docker" "Install Docker Desktop or the Docker CLI, then run Status again." }
    "docker_engine_unavailable" { return New-StatusNextAction "start_docker_engine" "start_docker" "Start Docker Desktop or check the active Docker context, then run Status again." }
    "docker_engine_query_timeout" { return New-StatusNextAction "check_docker_engine" "diagnose" "Docker Engine did not answer in time; check Docker Desktop or the active context, then run Status again." }
    "config_validation_failed" { return New-StatusNextAction "fix_deployment_config" "validate_config" "Fix the selected env and Compose files, then run configuration validation again." }
    "compose_status_query_timeout" { return New-StatusNextAction "check_compose_status" "diagnose" "Compose status did not answer in time; inspect Docker Engine and run read-only Diagnose before retrying." }
    "compose_status_query_failed" { return New-StatusNextAction "check_compose_status" "diagnose" "Compose status could not be read; run read-only Diagnose and inspect the selected project before retrying." }
    "compose_status_invalid_json" { return New-StatusNextAction "check_compose_status" "diagnose" "Compose returned an invalid status response; inspect Docker/Compose output with read-only Diagnose." }
    "compose_inspect_query_timeout" { return New-StatusNextAction "check_compose_status" "diagnose" "Compose container details did not answer in time; inspect Docker/Compose access with read-only Diagnose." }
    "invalid_project_name" { return New-StatusNextAction "correct_project_name" "configure" "Use a valid Compose project name, then run Status again." }
    "invalid_health_check_url" { return New-StatusNextAction "correct_health_url" "configure" "Use an allowed health-check URL, then run Status again." }
  }
  if (!$Healthy -and $null -ne $HealthEndpoint -and [string]$HealthEndpoint.status -ceq "unhealthy") {
    return New-StatusNextAction "review_health_endpoint" "diagnose" "Review DNS, HTTPS certificate trust, and service health; run read-only Diagnose before an explicit retry."
  }
  if ($RuntimeState -ceq "STOPPED") {
    return New-StatusNextAction "start_services" "start" "Review the read-only status, then explicitly choose Start when the deployment is ready."
  }
  if ($RuntimeState -eq "PARTIAL") {
    return New-StatusNextAction "diagnose_deployment" "diagnose" "Run read-only Diagnose to inspect Status and Logs before explicitly retrying services."
  }
  return New-StatusNextAction "diagnose_deployment" "diagnose" "Review the status details and run read-only Diagnose before making deployment changes."
}

$healthCheckUri = $null
$statusFailureCode = "status_check_failed"
try {
$statusFailureCode = "invalid_project_name"
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
$statusFailureCode = "status_check_failed"
$EnvFile = Resolve-RepoPath $EnvFile "deploy\.env"
$ComposeFile = Resolve-RepoPath $ComposeFile "deploy\docker-compose.yml"
if (![string]::IsNullOrWhiteSpace($HealthCheckUrl)) {
  $statusFailureCode = "invalid_health_check_url"
  $healthCheckUri = Resolve-HealthCheckUri $HealthCheckUrl
}
$statusFailureCode = "status_check_failed"
if (!(Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
  $statusFailureCode = "env_file_not_found"
  throw "Deployment env file not found: $EnvFile"
}
if (!(Test-Path -LiteralPath $ComposeFile -PathType Leaf)) {
  $statusFailureCode = "compose_file_not_found"
  throw "Docker Compose file not found: $ComposeFile"
}
$dockerCommand = Get-Command docker -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$dockerCommand) {
  $statusFailureCode = "docker_cli_not_found"
  throw "Docker CLI was not found. Install Docker Desktop or the Docker CLI, then retry."
}
# Keep the existing in-process function mock contract used by the focused
# fixture. Real application commands run through the bounded child process.
$useBoundedDockerProcess = $dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application
$dockerPath = if ($useBoundedDockerProcess) { $dockerCommand.Source } else { $null }

$verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
$statusFailureCode = "config_validation_failed"
try {
  # The verifier renders effective Compose configuration, which can contain secrets.
  $verifierArguments = @{ EnvFile = $EnvFile; ComposeFile = $ComposeFile }
  if ($projectNameSpecified) { $verifierArguments.ProjectName = $ProjectName }
  $null = @(& $verifier @verifierArguments *>&1)
  $validationExitCode = $LASTEXITCODE
} catch {
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}
if ($validationExitCode -ne 0) {
  $statusFailureCode = "config_validation_failed"
  throw "Deployment configuration validation failed. Correct the selected env and Compose files, then retry."
}

$queryDeadline = [DateTime]::UtcNow.AddSeconds($QueryTimeoutSeconds)
$dockerEngineAvailable = $false
$statusFailureCode = "docker_engine_query_timeout"
$remainingMilliseconds = [int][Math]::Ceiling(($queryDeadline - [DateTime]::UtcNow).TotalMilliseconds)
if ($remainingMilliseconds -le 0) {
  throw "Docker Engine status query exceeded the configured deadline."
}
try {
  if ($useBoundedDockerProcess) {
    $engineResult = Invoke-BoundedDockerStatus $dockerPath @("info") $remainingMilliseconds
  } else {
    docker info 1>$null 2>$null
    $engineResult = [pscustomobject]@{ TimedOut = $false; ExitCode = $LASTEXITCODE; Output = "" }
  }
} catch {
  $statusFailureCode = "docker_engine_unavailable"
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}
if ($engineResult.TimedOut) {
  $statusFailureCode = "docker_engine_query_timeout"
  throw "Docker Engine status query exceeded the configured deadline."
}
$dockerEngineAvailable = $engineResult.ExitCode -eq 0
if (!$dockerEngineAvailable) {
  $statusFailureCode = "docker_engine_unavailable"
  throw "Docker Engine is unavailable. Start Docker Desktop or check the active Docker context, then retry."
}

$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"))
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$composeArguments += @("--env-file", $EnvFile, "-f", $ComposeFile, "ps", "--all", "--format", "json")
$statusFailureCode = "compose_status_query_timeout"
$remainingMilliseconds = [int][Math]::Ceiling(($queryDeadline - [DateTime]::UtcNow).TotalMilliseconds)
if ($remainingMilliseconds -le 0) {
  throw "Compose service status query exceeded the configured deadline."
}
try {
  if ($useBoundedDockerProcess) {
    $composeResult = Invoke-BoundedDockerStatus $dockerPath $composeArguments $remainingMilliseconds
  } else {
    $composeOutput = @((docker @composeArguments 2>$null) | ForEach-Object { [string]$_ }) -join "`n"
    $composeResult = [pscustomobject]@{ TimedOut = $false; ExitCode = $LASTEXITCODE; Output = $composeOutput }
  }
} catch {
  $statusFailureCode = "compose_status_query_failed"
  throw "Could not query the selected Compose service status. Check Docker Compose access and retry."
}
$composeOutput = [string]$composeResult.Output
$composeExitCode = [int]$composeResult.ExitCode
if ($composeResult.TimedOut) {
  $statusFailureCode = "compose_status_query_timeout"
  throw "Compose service status query exceeded the configured deadline."
}
if ($composeExitCode -ne 0) {
  $statusFailureCode = "compose_status_query_failed"
  throw "Could not query the selected Compose service status (exit $composeExitCode). Check Docker Engine, Compose access, and the selected project."
}
$statusFailureCode = "status_check_failed"

$containers = @()
if (![string]::IsNullOrWhiteSpace($composeOutput)) {
  $records = @()
  $statusFailureCode = "compose_status_invalid_json"
  try {
    $parsed = ConvertFrom-Json -InputObject $composeOutput -ErrorAction Stop
    if ($null -eq $parsed) {
      throw "No JSON value was returned."
    }
  } catch {
    # Some Compose versions emit one JSON object per line instead of an array.
    try {
      $parsed = @($composeOutput -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
        ConvertFrom-Json -InputObject $_ -ErrorAction Stop
      })
    } catch {
      $statusFailureCode = "compose_status_invalid_json"
      throw "Compose returned an invalid service-status response. No raw Docker output was displayed."
    }
  }
  if ($parsed -is [System.Array]) {
    $records = @($parsed)
  } else {
    $records = @($parsed)
  }
  foreach ($record in $records) {
    $serviceProperty = $record.PSObject.Properties["Service"]
    $stateProperty = $record.PSObject.Properties["State"]
    if (!$serviceProperty -or !$stateProperty -or [string]::IsNullOrWhiteSpace([string]$serviceProperty.Value)) {
      $statusFailureCode = "compose_status_invalid_json"
      throw "Compose returned an invalid service-status response. No raw Docker output was displayed."
    }
    $healthProperty = $record.PSObject.Properties["Health"]
    $statusProperty = $record.PSObject.Properties["Status"]
    $exitCodeProperty = $record.PSObject.Properties["ExitCode"]
    $idProperty = $record.PSObject.Properties["ID"]
    $containers += [pscustomobject]@{
      Id = if ($idProperty) { [string]$idProperty.Value } else { "" }
      Service = [string]$serviceProperty.Value
      State = [string]$stateProperty.Value
      Health = if ($healthProperty) { [string]$healthProperty.Value } else { "" }
      Status = if ($statusProperty) { [string]$statusProperty.Value } else { "" }
      ExitCode = if ($exitCodeProperty -and $null -ne $exitCodeProperty.Value) { [int]$exitCodeProperty.Value } else { $null }
      RestartCount = $null
      OomKilled = $null
      StartedAtUtc = $null
      UptimeSeconds = $null
    }
  }
}
$statusFailureCode = "status_check_failed"

$restartCountById = @{}
$oomKilledById = @{}
$startedAtUtcById = @{}
$uptimeSecondsById = @{}
$inspectIds = @($containers | Where-Object { $_.Id -match '\A[0-9a-fA-F]{12,64}\z' } | ForEach-Object { $_.Id } | Select-Object -Unique)
if ($inspectIds.Count -gt 0) {
  $inspectSucceeded = $false
  $inspectLines = @()
  $inspectFormat = "{{json .RestartCount}}|{{json .State.OOMKilled}}"
  if ($IncludeUptime) { $inspectFormat += "|{{json .State.StartedAt}}" }
  $inspectArguments = @("inspect", "--type=container", "--format", $inspectFormat) + @($inspectIds)
  $statusFailureCode = "compose_inspect_query_timeout"
  $remainingMilliseconds = [int][Math]::Ceiling(($queryDeadline - [DateTime]::UtcNow).TotalMilliseconds)
  if ($remainingMilliseconds -le 0) {
    throw "Compose container detail query exceeded the configured deadline."
  }
  try {
    if ($useBoundedDockerProcess) {
      $inspectResult = Invoke-BoundedDockerStatus $dockerPath $inspectArguments $remainingMilliseconds
    } else {
      $inspectOutput = @(docker @inspectArguments 2>$null | ForEach-Object { [string]$_ }) -join "`n"
      $inspectResult = [pscustomobject]@{ TimedOut = $false; ExitCode = $LASTEXITCODE; Output = $inspectOutput }
    }
  } catch {
    $inspectResult = $null
  }
  if ($inspectResult -and $inspectResult.TimedOut) {
    throw "Compose container detail query exceeded the configured deadline."
  }
  if ($inspectResult) {
    $inspectLines = @(([string]$inspectResult.Output -split '\r?\n') | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
    $inspectSucceeded = $inspectResult.ExitCode -eq 0
  }

  if ($inspectSucceeded) {
    $inspectLines = @($inspectLines | Where-Object { ![string]::IsNullOrWhiteSpace($_) })
    if ($inspectLines.Count -eq $inspectIds.Count) {
      for ($index = 0; $index -lt $inspectIds.Count; $index++) {
        $inspectFields = @(
          if ($IncludeUptime) {
            [string]$inspectLines[$index] -split '\|', 3
          } else {
            [string]$inspectLines[$index] -split '\|', 2
          }
        )
        $restartCount = [long]0
        if ($inspectFields.Count -ge 1 -and [long]::TryParse([string]$inspectFields[0], [System.Globalization.NumberStyles]::Integer,
            [System.Globalization.CultureInfo]::InvariantCulture, [ref]$restartCount) -and $restartCount -ge 0) {
          $restartCountById[$inspectIds[$index]] = $restartCount
        }
        $oomKilled = $false
        if ($inspectFields.Count -ge 2 -and [bool]::TryParse([string]$inspectFields[1], [ref]$oomKilled)) {
          $oomKilledById[$inspectIds[$index]] = $oomKilled
        }
        if ($IncludeUptime -and $inspectFields.Count -ge 3) {
          $startedAtJson = [string]$inspectFields[2]
          $startedAtText = if ($startedAtJson.Length -ge 2 -and $startedAtJson[0] -ceq '"' -and
              $startedAtJson[$startedAtJson.Length - 1] -ceq '"') {
            $startedAtJson.Substring(1, $startedAtJson.Length - 2)
          } else { $null }
          $container = @($containers | Where-Object { $_.Id -ceq $inspectIds[$index] } | Select-Object -First 1)
          $startedAt = [DateTimeOffset]::MinValue
          if ($container.Count -eq 1 -and ([string]$container[0].State).Trim() -ieq "running" -and
              $startedAtText -is [string] -and $startedAtText -match '\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})\z' -and
              [DateTimeOffset]::TryParse([string]$startedAtText, [System.Globalization.CultureInfo]::InvariantCulture,
                [System.Globalization.DateTimeStyles]::RoundtripKind, [ref]$startedAt)) {
            $startedAt = $startedAt.ToUniversalTime()
            $uptime = ([DateTimeOffset]::UtcNow - $startedAt).TotalSeconds
            if ($startedAt.Year -gt 1 -and $uptime -ge 0 -and ![double]::IsNaN($uptime) -and ![double]::IsInfinity($uptime)) {
              $startedAtUtcById[$inspectIds[$index]] = $startedAt.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
              $uptimeSecondsById[$inspectIds[$index]] = [long][Math]::Floor($uptime)
            }
          }
        }
      }
    }
  }
}
$statusFailureCode = "status_check_failed"
$global:LASTEXITCODE = $composeExitCode
foreach ($container in $containers) {
  if ($restartCountById.ContainsKey($container.Id)) {
    $container.RestartCount = [long]$restartCountById[$container.Id]
  }
  if ($oomKilledById.ContainsKey($container.Id)) {
    $container.OomKilled = [bool]$oomKilledById[$container.Id]
  }
  if ($startedAtUtcById.ContainsKey($container.Id)) {
    $container.StartedAtUtc = [string]$startedAtUtcById[$container.Id]
    $container.UptimeSeconds = [long]$uptimeSecondsById[$container.Id]
  }
}

# The migration container is a one-shot maintenance task, not a long-running service.
$expectedServices = @("postgres", "signaling", "coturn", "caddy")
$containerRestartWarningCount = 3
$healthy = $true
$allRequiredServicesPresent = $true
$allRequiredStatesStopped = $true
$hasRunningRequiredService = $false
$serviceResults = @()
$warnings = @()
$certificateExpiryWarningDays = 30
if (!$Json) { Write-Output "RemoteAssist self-hosted service status (read-only):" }
foreach ($service in $expectedServices) {
  $instances = @($containers | Where-Object { $_.Service -ceq $service })
  if (!$instances.Count) {
    $serviceResults += [pscustomobject][ordered]@{ name = $service; state = "missing"; health = "unknown"; required = $true; present = $false }
    if (!$Json) { Write-Output ("  {0}: MISSING; health=unknown; status=no container is present" -f $service) }
    $allRequiredServicesPresent = $false
    $healthy = $false
    continue
  }

  foreach ($instance in $instances) {
    $state = if ([string]::IsNullOrWhiteSpace($instance.State)) { "unknown" } else { $instance.State.ToLowerInvariant() }
    if ($state -ceq "running") {
      $hasRunningRequiredService = $true
    } elseif ($state -cnotin @("created", "exited")) {
      $allRequiredStatesStopped = $false
    }
    $health = if ([string]::IsNullOrWhiteSpace($instance.Health)) { "not_reported" } else { $instance.Health.ToLowerInvariant() }
    $serviceResult = [ordered]@{ name = $service; state = $state; health = $health; required = $true; present = $true }
    if ($null -ne $instance.ExitCode) { $serviceResult.exitCode = [int]$instance.ExitCode }
    $serviceResult.restartCount = if ($null -ne $instance.RestartCount) { [long]$instance.RestartCount } else { $null }
    $serviceResult.oomKilled = if ($null -ne $instance.OomKilled) { [bool]$instance.OomKilled } else { $null }
    if ($IncludeUptime) {
      $serviceResult.startedAtUtc = $instance.StartedAtUtc
      $serviceResult.uptimeSeconds = if ($null -ne $instance.UptimeSeconds) { [long]$instance.UptimeSeconds } else { $null }
    }
    $serviceResults += [pscustomobject]$serviceResult
    if ($state -ceq "running" -and $null -ne $instance.RestartCount -and
        [long]$instance.RestartCount -ge $containerRestartWarningCount) {
      $warnings += [pscustomobject][ordered]@{
        code = "container_restart_count_high"
        service = $service
        restartCount = [long]$instance.RestartCount
        message = "Core service container has restarted repeatedly since creation; investigate recent instability."
      }
      if (!$Json) {
        Write-Output ("WARNING: {0} container has restarted {1} times since creation; investigate recent instability." -f $service, [long]$instance.RestartCount)
      }
    }
    if ($state -ceq "running" -and $instance.OomKilled -ceq $true) {
      $warnings += [pscustomobject][ordered]@{
        code = "container_oom_killed"
        service = $service
        message = "Core service container was previously killed by the out-of-memory killer; inspect memory use and limits."
      }
      if (!$Json) {
        Write-Output ("WARNING: {0} container was previously killed by the out-of-memory killer; inspect memory use and limits." -f $service)
      }
    }
    if (!$Json) {
      $displayHealth = if ($health -ceq "not_reported") { "not reported" } else { $health }
      $status = if ([string]::IsNullOrWhiteSpace($instance.Status)) { "not reported" } else { $instance.Status }
      $exitCode = if ($null -ne $instance.ExitCode) { "; exitCode=$($instance.ExitCode)" } else { "" }
      $restartCount = if ($null -ne $instance.RestartCount) { [string]$instance.RestartCount } else { "unknown" }
      $oomKilled = if ($null -ne $instance.OomKilled) { [string]$instance.OomKilled } else { "unknown" }
      $uptimeText = if ($IncludeUptime) {
        $startedAt = if ($null -ne $instance.StartedAtUtc) { [string]$instance.StartedAtUtc } else { "unknown" }
        $uptimeSeconds = if ($null -ne $instance.UptimeSeconds) { [string]$instance.UptimeSeconds } else { "unknown" }
        "; startedAtUtc=$startedAt; uptimeSeconds=$uptimeSeconds"
      } else { "" }
      Write-Output ("  {0}: state={1}; health={2}; status={3}{4}; restartCount={5}; oomKilled={6}{7}" -f $service, $state, $displayHealth, $status, $exitCode, $restartCount, $oomKilled, $uptimeText)
    }
    if ($state -cne "running" -or $health -cne "healthy") { $healthy = $false }
  }
}
$runtimeState = if (!$allRequiredServicesPresent) { "PARTIAL" }
elseif ($hasRunningRequiredService) { "RUNNING" }
elseif ($allRequiredStatesStopped) { "STOPPED" }
else { "PARTIAL" }

$runningSignalingInstances = @($containers | Where-Object {
  $_.Service -ceq "signaling" -and ([string]$_.State).Trim() -ieq "running"
})
if ($runningSignalingInstances.Count -gt 1) {
  $healthy = $false
  $warnings += [pscustomobject][ordered]@{
    code = "multiple_signaling_replicas"
    message = "More than one signaling container is running; active sessions are held in process memory. Use a single signaling instance."
  }
  if (!$Json) {
    Write-Output "WARNING: More than one signaling container is running; active sessions are held in process memory. Use a single signaling instance."
  }
}

foreach ($instance in @($containers | Where-Object { $_.Service -cnotin $expectedServices })) {
  $state = if ([string]::IsNullOrWhiteSpace($instance.State)) { "unknown" } else { $instance.State.ToLowerInvariant() }
  $health = if ([string]::IsNullOrWhiteSpace($instance.Health)) { "not_reported" } else { $instance.Health.ToLowerInvariant() }
  $serviceResult = [ordered]@{ name = $instance.Service; state = $state; health = $health; required = $false; present = $true }
  if ($null -ne $instance.ExitCode) { $serviceResult.exitCode = [int]$instance.ExitCode }
  $serviceResult.restartCount = if ($null -ne $instance.RestartCount) { [long]$instance.RestartCount } else { $null }
  $serviceResult.oomKilled = if ($null -ne $instance.OomKilled) { [bool]$instance.OomKilled } else { $null }
  if ($IncludeUptime) {
    $serviceResult.startedAtUtc = $instance.StartedAtUtc
    $serviceResult.uptimeSeconds = if ($null -ne $instance.UptimeSeconds) { [long]$instance.UptimeSeconds } else { $null }
  }
  $serviceResults += [pscustomobject]$serviceResult
  if (!$Json) {
    $displayHealth = if ($health -ceq "not_reported") { "not reported" } else { $health }
    $status = if ([string]::IsNullOrWhiteSpace($instance.Status)) { "not reported" } else { $instance.Status }
    $exitCode = if ($null -ne $instance.ExitCode) { "; exitCode=$($instance.ExitCode)" } else { "" }
    $restartCount = if ($null -ne $instance.RestartCount) { [string]$instance.RestartCount } else { "unknown" }
    $oomKilled = if ($null -ne $instance.OomKilled) { [string]$instance.OomKilled } else { "unknown" }
    $uptimeText = if ($IncludeUptime) {
      $startedAt = if ($null -ne $instance.StartedAtUtc) { [string]$instance.StartedAtUtc } else { "unknown" }
      $uptimeSeconds = if ($null -ne $instance.UptimeSeconds) { [string]$instance.UptimeSeconds } else { "unknown" }
      "; startedAtUtc=$startedAt; uptimeSeconds=$uptimeSeconds"
    } else { "" }
    Write-Output ("  {0}: state={1}; health={2}; status={3}{4}; restartCount={5}; oomKilled={6}{7} (non-runtime service)" -f $instance.Service, $state, $displayHealth, $status, $exitCode, $restartCount, $oomKilled, $uptimeText)
  }
}

$healthEndpoint = [ordered]@{
  status = "not_checked"
  diagnostic = "not_checked"
  certificateExpiresUtc = $null
  certificateDaysRemaining = $null
}
if ($healthCheckUri) {
  $healthDiagnostic = "worker_failed"
  $certificateMetadata = $null
  $healthEndpointHealthy = Test-HealthEndpointWithDiagnostic $healthCheckUri ([ref]$healthDiagnostic) ([ref]$certificateMetadata)
  $healthEndpoint.status = if ($healthEndpointHealthy) { "healthy" } else { "unhealthy" }
  $healthEndpoint.diagnostic = $healthDiagnostic
  if ($null -ne $certificateMetadata) {
    $healthEndpoint.certificateExpiresUtc = $certificateMetadata.CertificateExpiresUtc
    $healthEndpoint.certificateDaysRemaining = $certificateMetadata.CertificateDaysRemaining
    $daysRemaining = [double]$certificateMetadata.CertificateDaysRemaining
    if ($healthEndpointHealthy -and ![double]::IsNaN($daysRemaining) -and ![double]::IsInfinity($daysRemaining) -and
        $daysRemaining -le $certificateExpiryWarningDays) {
      $warnings += [pscustomobject][ordered]@{
        code = "https_certificate_expiring"
        message = "The HTTPS health endpoint certificate expires within 30 days. Renew it before expiry."
        daysRemaining = $daysRemaining
      }
      if (!$Json) {
        Write-Output ("WARNING: HTTPS health endpoint certificate expires within 30 days (daysRemaining={0:N2}). Renew it before expiry." -f $daysRemaining)
      }
    }
  }
  if (!$Json) {
    $certificateExpiresUtc = if ($null -ne $certificateMetadata) { $certificateMetadata.CertificateExpiresUtc } else { "unknown" }
    $certificateDaysRemaining = if ($null -ne $certificateMetadata) { $certificateMetadata.CertificateDaysRemaining } else { "unknown" }
    Write-Output ("  HTTPS /healthz endpoint: {0} (diagnostic={1}; certificateExpiresUtc={2}; certificateDaysRemaining={3})" -f $(if ($healthEndpointHealthy) { "HEALTHY" } else { "UNHEALTHY" }), $healthDiagnostic, $certificateExpiresUtc, $certificateDaysRemaining)
  }
  if (!$healthEndpointHealthy) { $healthy = $false }
}

$backupFreshness = $null
if ($IncludeBackupFreshness) {
  $backupFreshness = [ordered]@{
    status = "ERROR"
    healthy = $false
    lastBackupUtc = $null
    backupAgeHours = $null
    maxAgeHours = $BackupMaxAgeHours
    validBackupCount = 0
    rejectedBackupCount = $null
    warning = $null
    error = "backup_freshness_check_failed"
  }
  $previousBackupExitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
  try {
    $freshnessHelper = Join-Path $PSScriptRoot "check-postgres-backup-freshness.ps1"
    $powerShellExecutable = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq "Core") { "pwsh.exe" } else { "powershell.exe" })
    if (!(Test-Path -LiteralPath $powerShellExecutable -PathType Leaf)) { throw "PowerShell executable not found." }
    $freshnessArguments = @("-NoLogo", "-NoProfile", "-NonInteractive", "-File", $freshnessHelper)
    if ($backupDirectorySpecified) { $freshnessArguments += @("-BackupDirectory", $BackupDirectory) }
    $freshnessArguments += @("-MaxAgeHours", [string]$BackupMaxAgeHours)
    $freshnessProcess = Invoke-BoundedDockerStatus $powerShellExecutable $freshnessArguments ([int]$QueryTimeoutSeconds * 1000)
    if ($freshnessProcess.TimedOut -or [int]$freshnessProcess.ExitCode -notin @(0, 1)) { throw "Backup freshness check failed." }
    $freshnessOutput = [string]$freshnessProcess.Output
    if ([string]::IsNullOrWhiteSpace($freshnessOutput)) { throw "Invalid backup freshness response." }
    $freshness = ConvertFrom-Json -InputObject $freshnessOutput -ErrorAction Stop
    if ($null -eq $freshness -or $freshness -isnot [System.Management.Automation.PSCustomObject]) { throw "Invalid backup freshness response." }
    foreach ($field in @("status", "healthy", "lastBackupUtc", "backupAgeHours", "maxAgeHours", "validBackupCount", "rejectedBackupCount", "warning", "error")) {
      if (!$freshness.PSObject.Properties[$field]) { throw "Invalid backup freshness response." }
    }
    $knownBackupErrors = @(
      "invalid_max_age_hours", "invalid_backup_directory", "backup_directory_not_found", "backup_directory_unsafe",
      "backup_directory_unreadable", "no_valid_backups", "future_backup_timestamp", "latest_backup_stale"
    )
    if ($freshness.status -cnotin @("HEALTHY", "STALE", "ERROR") -or $freshness.healthy -isnot [bool] -or
        $freshness.healthy -ne ($freshness.status -ceq "HEALTHY") -or
        ($null -ne $freshness.error -and $freshness.error -cnotin $knownBackupErrors) -or
        ($null -ne $freshness.warning -and $freshness.warning -cne "backup_candidates_rejected")) {
      throw "Invalid backup freshness response."
    }
    $lastBackupUtc = $null
    if ($null -ne $freshness.lastBackupUtc) {
      if ($freshness.lastBackupUtc -is [DateTime]) {
        $timestamp = $freshness.lastBackupUtc.ToUniversalTime()
      } else {
        $timestamp = [DateTime]::MinValue
        if (![DateTime]::TryParseExact([string]$freshness.lastBackupUtc, "yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture,
            ([Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal), [ref]$timestamp)) {
          throw "Invalid backup freshness response."
        }
      }
      $lastBackupUtc = $timestamp.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
    }
    $backupAgeHours = if ($null -ne $freshness.backupAgeHours) { [double]$freshness.backupAgeHours } else { $null }
    $validBackupCount = [int]$freshness.validBackupCount
    $rejectedBackupCount = if ($null -ne $freshness.rejectedBackupCount) { [int]$freshness.rejectedBackupCount } else { $null }
    if (($null -ne $backupAgeHours -and ([double]::IsNaN($backupAgeHours) -or [double]::IsInfinity($backupAgeHours) -or $backupAgeHours -lt 0)) -or
        $validBackupCount -lt 0 -or ($null -ne $rejectedBackupCount -and $rejectedBackupCount -lt 0) -or [int]$freshness.maxAgeHours -ne $BackupMaxAgeHours) {
      throw "Invalid backup freshness response."
    }
    $backupFreshness = [ordered]@{
      status = [string]$freshness.status
      healthy = [bool]$freshness.healthy
      lastBackupUtc = $lastBackupUtc
      backupAgeHours = $backupAgeHours
      maxAgeHours = $BackupMaxAgeHours
      validBackupCount = $validBackupCount
      rejectedBackupCount = $rejectedBackupCount
      warning = $freshness.warning
      error = $freshness.error
    }
  } catch {
    # Backup diagnostics are advisory; raw paths and helper errors must not enter service status.
  } finally {
    if ($null -ne $previousBackupExitCode) { $global:LASTEXITCODE = $previousBackupExitCode.Value }
    else { Remove-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue }
  }
  if (!$Json) {
    $backupAge = if ($null -ne $backupFreshness.backupAgeHours) { [string]$backupFreshness.backupAgeHours } else { "unknown" }
    $backupError = if ($null -ne $backupFreshness.error) { [string]$backupFreshness.error } else { "none" }
    Write-Output ("PostgreSQL backup freshness (advisory): {0}; ageHours={1}; maxAgeHours={2}; diagnostic={3}" -f $backupFreshness.status, $backupAge, $BackupMaxAgeHours, $backupError)
  }
}

if ($Json) {
  $nextAction = Get-StatusNextAction "status_check_failed" $runtimeState $healthy $healthEndpoint
  $jsonResult = [ordered]@{
    status = if ($healthy) { "HEALTHY" } else { "DEGRADED" }
    healthy = $healthy
    runtimeState = $runtimeState
    services = @($serviceResults)
    healthEndpoint = $healthEndpoint
    warnings = @($warnings)
    nextAction = $nextAction
    error = $null
  }
  if ($IncludeBackupFreshness) { $jsonResult.backupFreshness = $backupFreshness }
  Write-Output (ConvertTo-Json -InputObject $jsonResult -Depth 8 -Compress)
} else {
  Write-Output ("Runtime state: {0}" -f $runtimeState)
  if ($healthy) {
    Write-Output "Deployment runtime services: HEALTHY"
  } else {
    Write-Output "Deployment runtime services: DEGRADED"
  }
  Write-Output "This local Compose snapshot does not verify external network reachability or client connectivity."
  $nextAction = Get-StatusNextAction "status_check_failed" $runtimeState $healthy $healthEndpoint
  $actionRequirement = if ($nextAction.requiresExplicitUserAction) { "manual action required" } else { "no action required" }
  Write-Output ("Next action [{0}; {1}]: {2}" -f $nextAction.operation, $actionRequirement, $nextAction.message)
}
if (!$healthy -and $RequireHealthy) {
  if ($Json) { exit 1 }
  throw "Deployment runtime services are degraded."
}
} catch {
  if ($Json) {
    $nextAction = Get-StatusNextAction $statusFailureCode "PARTIAL" $false $null
    $jsonErrorResult = [ordered]@{
      status = "ERROR"
      healthy = $false
      runtimeState = "PARTIAL"
      services = @()
      healthEndpoint = [ordered]@{ status = "not_checked"; diagnostic = "not_checked"; certificateExpiresUtc = $null; certificateDaysRemaining = $null }
      warnings = @()
      nextAction = $nextAction
      error = $statusFailureCode
    }
    Write-Output (ConvertTo-Json -InputObject $jsonErrorResult -Depth 8 -Compress)
    exit 1
  }
  throw
}
