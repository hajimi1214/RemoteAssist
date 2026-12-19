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

function Set-HealthEndpointDiagnostic([ref]$Diagnostic, [string]$Value) {
  if ($null -ne $Diagnostic) { $Diagnostic.Value = $Value }
}

function Get-HealthEndpointDiagnostic([string]$Output, [object]$CertificateMetadata = $null) {
  if ($null -ne $CertificateMetadata) { $CertificateMetadata.Value = $null }
  $lines = @($Output -split "`r?`n" | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim() })
  if ($lines.Count -lt 1 -or $lines.Count -gt 2) { return "worker_failed" }
  $candidate = $lines[0]
  $diagnostic = $candidate
  if ($candidate -in @("healthy", "timeout", "tls_validation", "redirect", "response_too_large", "invalid_json", "unexpected_status", "connection_failed", "worker_failed")) {
  } elseif ($candidate -notmatch '^http_status_(?:1[0-9]{2}|2[0-9]{2}|4[0-9]{2}|5[0-9]{2})$') {
    return "worker_failed"
  }
  if ($diagnostic -ceq "healthy" -and $lines.Count -eq 2 -and $null -ne $CertificateMetadata) {
    $format = "yyyy-MM-dd'T'HH:mm:ss'Z'"
    $expiresUtc = [DateTime]::MinValue
    $styles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    if ([DateTime]::TryParseExact($lines[1], $format, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$expiresUtc)) {
      $daysRemaining = [Math]::Round(($expiresUtc - [DateTime]::UtcNow).TotalDays, 2, [MidpointRounding]::AwayFromZero)
      $CertificateMetadata.Value = [pscustomobject]@{
        CertificateExpiresUtc = $expiresUtc.ToString($format, [Globalization.CultureInfo]::InvariantCulture)
        CertificateDaysRemaining = [double]$daysRemaining
      }
    }
  }
  return $diagnostic
}

function Test-HealthEndpointWithDiagnostic([Uri]$Uri, [ref]$Diagnostic, [object]$CertificateMetadata = $null) {
  $process = $null
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  $started = $false
  $healthDiagnostic = "worker_failed"
  if ($null -ne $CertificateMetadata) { $CertificateMetadata.Value = $null }
  try {
    $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } elseif ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) { "pwsh.exe" } else { "pwsh" }
    $shellPath = Join-Path $PSHOME $shellName
    $workerPath = Get-HealthEndpointWorkerPath
    if (!(Test-Path -LiteralPath $shellPath -PathType Leaf) -or !(Test-Path -LiteralPath $workerPath -PathType Leaf)) {
      Set-HealthEndpointDiagnostic $Diagnostic $healthDiagnostic
      return $false
    }

    # Keep the endpoint out of command-line arguments; it crosses the private child
    # stdin pipe only after the strict parser accepts it. Windows PowerShell 5.1 can
    # leave an EncodedCommand child alive when its standard streams are redirected,
    # so invoke the non-secret worker path directly with -File.
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $shellPath
    $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$workerPath`""
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo

    if (!$process.Start()) {
      Set-HealthEndpointDiagnostic $Diagnostic $healthDiagnostic
      return $false
    }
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
      $healthDiagnostic = "worker_timeout"
      Set-HealthEndpointDiagnostic $Diagnostic $healthDiagnostic
      return $false
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $null = $stderrTask.GetAwaiter().GetResult()
    $healthDiagnostic = if ($null -ne $CertificateMetadata) {
      Get-HealthEndpointDiagnostic $stdout $CertificateMetadata
    } else {
      Get-HealthEndpointDiagnostic $stdout
    }
    if ($process.ExitCode -ne 0 -and $healthDiagnostic -eq "healthy") {
      $healthDiagnostic = "worker_failed"
      if ($null -ne $CertificateMetadata) { $CertificateMetadata.Value = $null }
    }
    Set-HealthEndpointDiagnostic $Diagnostic $healthDiagnostic
    return $process.ExitCode -eq 0 -and $healthDiagnostic -eq "healthy"
  } catch {
    $healthDiagnostic = "worker_failed"
    Set-HealthEndpointDiagnostic $Diagnostic $healthDiagnostic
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

function Test-HealthEndpoint([Uri]$Uri) {
  return Test-HealthEndpointWithDiagnostic $Uri
}
