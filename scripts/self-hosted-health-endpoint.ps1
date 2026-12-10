function Resolve-HealthCheckUri([string]$HealthCheckUrl) {
  $parsedHealthCheckUri = $null
  $hasHealthCheckUri = $HealthCheckUrl -ceq $HealthCheckUrl.Trim() -and
    [Uri]::TryCreate($HealthCheckUrl, [UriKind]::Absolute, [ref]$parsedHealthCheckUri)
  if (!$hasHealthCheckUri -or $parsedHealthCheckUri.Scheme -cne "https" -or
      !$parsedHealthCheckUri.AbsolutePath.EndsWith("/healthz", [StringComparison]::Ordinal) -or
      ![string]::IsNullOrEmpty($parsedHealthCheckUri.UserInfo) -or
      ![string]::IsNullOrEmpty($parsedHealthCheckUri.Query) -or
      ![string]::IsNullOrEmpty($parsedHealthCheckUri.Fragment) -or
      $HealthCheckUrl.Contains("?") -or $HealthCheckUrl.Contains("#")) {
    throw "Health check URL must be an absolute HTTPS URL ending in /healthz without user information, query, or fragment."
  }
  return $parsedHealthCheckUri
}

if (!(Get-Command Get-HealthEndpointWorkerPath -ErrorAction SilentlyContinue)) {
  function Get-HealthEndpointWorkerPath {
    return Join-Path $PSScriptRoot "self-hosted-health-endpoint-worker.ps1"
  }
}

function Test-HealthEndpoint([Uri]$Uri) {
  $process = $null
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  $started = $false
  try {
    $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } elseif ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) { "pwsh.exe" } else { "pwsh" }
    $shellPath = Join-Path $PSHOME $shellName
    $workerPath = Get-HealthEndpointWorkerPath
    if (!(Test-Path -LiteralPath $shellPath -PathType Leaf) -or !(Test-Path -LiteralPath $workerPath -PathType Leaf)) { return $false }

    # Keep the endpoint out of command-line arguments; it crosses the private child
    # stdin pipe only after the strict parser accepts it. The non-secret worker path
    # is encoded with the launcher so no environment override is needed.
    $workerLiteral = "'" + ([string]$workerPath).Replace("'", "''") + "'"
    $launcher = "& $workerLiteral"
    $encodedLauncher = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($launcher))
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $shellPath
    $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -EncodedCommand $encodedLauncher"
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo

    if (!$process.Start()) { return $false }
    $started = $true
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.WriteLine($Uri.AbsoluteUri)
    $process.StandardInput.Close()
    # Reserve up to 500ms inside the total budget to terminate and reap a stuck
    # worker after DNS resolution or the HTTP handler ignores cancellation.
    $remainingMilliseconds = [int][Math]::Floor(($deadline - [DateTime]::UtcNow).TotalMilliseconds - 500)
    if ($remainingMilliseconds -le 0 -or !$process.WaitForExit($remainingMilliseconds)) {
      try { $process.Kill() } catch { }
      $remainingForCleanup = [int][Math]::Floor(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
      if ($remainingForCleanup -gt 0) { $null = $process.WaitForExit($remainingForCleanup) }
      return $false
    }
    $null = $stdoutTask.GetAwaiter().GetResult()
    $null = $stderrTask.GetAwaiter().GetResult()
    return $process.ExitCode -eq 0
  } catch {
    return $false
  } finally {
    if ($process) {
      if ($started -and !$process.HasExited) {
        try { $process.Kill() } catch { }
        $remainingForCleanup = [int][Math]::Floor(($deadline - [DateTime]::UtcNow).TotalMilliseconds)
        if ($remainingForCleanup -gt 0) { $null = $process.WaitForExit($remainingForCleanup) }
      }
      $process.Dispose()
    }
  }
}
