function ConvertTo-WindowsCommandLine([string[]]$Arguments) {
  $encodedArguments = foreach ($argument in $Arguments) {
    $value = if ($null -eq $argument) { '' } else { [string]$argument }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')
    $backslashes = 0
    for ($index = 0; $index -lt $value.Length; $index++) {
      $character = $value[$index]
      if ($character -ceq '\') {
        $backslashes++
        continue
      }

      if ($character -ceq '"') {
        for ($repeat = 0; $repeat -lt (2 * $backslashes + 1); $repeat++) {
          [void]$builder.Append('\')
        }
        [void]$builder.Append('"')
      } else {
        for ($repeat = 0; $repeat -lt $backslashes; $repeat++) {
          [void]$builder.Append('\')
        }
        [void]$builder.Append($character)
      }
      $backslashes = 0
    }

    for ($repeat = 0; $repeat -lt (2 * $backslashes); $repeat++) {
      [void]$builder.Append('\')
    }
    [void]$builder.Append('"')
    [string]$builder
  }
  return [string]::Join(' ', [string[]]@($encodedArguments))
}

function Stop-DockerStatusProcess([System.Diagnostics.Process]$Process, [int]$TimeoutMilliseconds = 2000) {
  if ($Process.HasExited) { return $true }
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  $getRemainingMilliseconds = {
    return [Math]::Max(0, $TimeoutMilliseconds - [int]$clock.ElapsedMilliseconds)
  }

  $killRequested = $false
  $killTree = [System.Diagnostics.Process].GetMethod('Kill', [type[]]@([bool]))
  if ($killTree) {
    try {
      $null = $killTree.Invoke($Process, [object[]]@($true))
      $killRequested = $true
    } catch { }
  }
  if (!$killRequested) {
    $taskkill = if (![string]::IsNullOrWhiteSpace($env:SystemRoot)) { Join-Path $env:SystemRoot 'System32\taskkill.exe' } else { '' }
    $remainingMilliseconds = & $getRemainingMilliseconds
    if ($taskkill -and (Test-Path -LiteralPath $taskkill -PathType Leaf) -and $remainingMilliseconds -gt 0) {
      $taskkillProcess = $null
      try {
        $taskkillInfo = [System.Diagnostics.ProcessStartInfo]::new()
        $taskkillInfo.FileName = $taskkill
        $taskkillInfo.Arguments = "/PID $($Process.Id) /T /F"
        $taskkillInfo.UseShellExecute = $false
        $taskkillInfo.CreateNoWindow = $true
        $taskkillProcess = [System.Diagnostics.Process]::new()
        $taskkillProcess.StartInfo = $taskkillInfo
        if ($taskkillProcess.Start()) {
          $taskkillWaitMilliseconds = [Math]::Min(500, [Math]::Max(1, $remainingMilliseconds - 1000))
          if (!$taskkillProcess.WaitForExit($taskkillWaitMilliseconds)) {
            try { $taskkillProcess.Kill() } catch { }
            $taskkillCleanupMilliseconds = [Math]::Min(100, (& $getRemainingMilliseconds))
            if ($taskkillCleanupMilliseconds -gt 0) {
              try { $null = $taskkillProcess.WaitForExit($taskkillCleanupMilliseconds) } catch { }
            }
          }
        }
      } catch { }
      finally {
        if ($taskkillProcess) { $taskkillProcess.Dispose() }
      }
    }
    if (!$Process.HasExited) {
      try { $Process.Kill() } catch { }
    }
  }

  $remainingMilliseconds = & $getRemainingMilliseconds
  if ($remainingMilliseconds -gt 0) {
    $firstWaitMilliseconds = [Math]::Min(1000, $remainingMilliseconds)
    try {
      if ($Process.WaitForExit($firstWaitMilliseconds)) { return $true }
    } catch { }
  }
  if (!$Process.HasExited) {
    try {
      $Process.Kill()
    } catch { }
  }
  $remainingMilliseconds = & $getRemainingMilliseconds
  if ($remainingMilliseconds -gt 0) {
    try { return $Process.WaitForExit($remainingMilliseconds) } catch { }
  }
  return $Process.HasExited
}

function Get-BoundedDockerStatusOutput([object]$OutputTask, [int]$TimeoutMilliseconds = 5000) {
  try {
    if (!$OutputTask.Wait([Math]::Max(1, $TimeoutMilliseconds))) { return '' }
    return [string]$OutputTask.GetAwaiter().GetResult()
  } catch {
    return ''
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
  $cleanupAttempted = $false
  try {
    if (!$process.Start()) { throw 'Could not start Docker CLI.' }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit([Math]::Max(1, $TimeoutMilliseconds))) {
      $cleanupAttempted = $true
      $null = Stop-DockerStatusProcess $process
      $null = Get-BoundedDockerStatusOutput $stdoutTask 1000
      $null = Get-BoundedDockerStatusOutput $stderrTask 1000
      return [pscustomobject]@{ TimedOut = $true; ExitCode = $null; Output = ''; Error = '' }
    }
    $output = Get-BoundedDockerStatusOutput $stdoutTask
    $errorOutput = Get-BoundedDockerStatusOutput $stderrTask
    return [pscustomobject]@{ TimedOut = $false; ExitCode = $process.ExitCode; Output = [string]$output; Error = [string]$errorOutput }
  } finally {
    if (!$process.HasExited -and !$cleanupAttempted) {
      $cleanupAttempted = $true
      $null = Stop-DockerStatusProcess $process
    }
    $process.Dispose()
  }
}

function Wait-SelfHostedServicesHealthy(
  [string]$Action,
  [string[]]$DockerArguments,
  [string[]]$SelectedServices,
  [int]$TimeoutSeconds = 60
) {
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  $dockerExecutable = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$dockerExecutable) {
    throw "$Action succeeded, but Docker CLI executable was not found; the bounded health query could not be started."
  }

  $healthSummary = @()
  $allSelectedServicesHealthy = $false
  $hasStatusSnapshot = $false
  do {
    $statusArguments = @($DockerArguments) + @("ps", "--all", "--format", "json")
    $remainingMilliseconds = [int][Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if ($hasStatusSnapshot -and $remainingMilliseconds -le 0) { break }
    try {
      $statusResult = Invoke-BoundedDockerStatus $dockerExecutable.Source $statusArguments $remainingMilliseconds
    } catch {
      throw "$Action succeeded, but the selected service health could not be queried; readiness is unverified."
    }
    if ($statusResult.TimedOut) {
      throw "$Action succeeded, but the selected service health query exceeded its remaining readiness deadline; readiness is unverified."
    }
    $statusOutput = [string]$statusResult.Output
    $statusExitCode = [int]$statusResult.ExitCode
    if ($statusExitCode -ne 0) {
      throw "$Action succeeded, but the selected service health query failed (exit $statusExitCode); readiness is unverified."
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
          throw "$Action succeeded, but Compose returned an invalid service health response; readiness is unverified."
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
        throw "$Action succeeded, but Compose returned an invalid service health response; readiness is unverified."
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

    $hasStatusSnapshot = $true
    $healthSummary = @()
    $allSelectedServicesHealthy = $true
    foreach ($serviceName in $SelectedServices) {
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
    throw ("{0} completed, but selected services did not become healthy within {1}s: {2}." -f $Action, $TimeoutSeconds, ($healthSummary -join ", "))
  }
  Write-Host ("{0} succeeded; selected service health: {1}." -f $Action, ($healthSummary -join ", "))
}
