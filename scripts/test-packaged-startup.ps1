# This probe may launch the ordinary Release binary only in a disposable hosted job.
# It does not establish NSIS installation, authentication or session acceptance.
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
Set-StrictMode -Version Latest

if (![OperatingSystem]::IsWindows() -or
    $env:GITHUB_ACTIONS -cne "true" -or
    $env:RUNNER_ENVIRONMENT -cne "github-hosted" -or
    $env:RUNNER_OS -cne "Windows" -or
    $env:GITHUB_JOB -cne "windows-installer" -or
    $env:GITHUB_SERVER_URL -cne "https://github.com" -or
    $env:GITHUB_SHA -notmatch '^[0-9a-f]{40}$' -or
    $env:GITHUB_RUN_ID -notmatch '^\d+$' -or
    $env:GITHUB_RUN_ATTEMPT -notmatch '^\d+$') {
  Write-Output "::error title=Packaged startup probe::Base FAIL; reason=hosted_windows_job_required; CDP NOT VERIFIED; auth NOT VERIFIED"
  throw "Hosted startup probe refused: hosted_windows_job_required."
}

function Assert-PlainPath([string]$Path, [string]$Boundary) {
  $cursor = $Path
  while ($cursor) {
    if (((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Hosted startup probe refused: reparse_path."
    }
    if ([string]::Equals($cursor, $Boundary, [StringComparison]::OrdinalIgnoreCase)) { return }
    $cursor = Split-Path -Parent $cursor
  }
  throw "Hosted startup probe refused: path_outside_boundary."
}

try {
  $workspace = (Resolve-Path -LiteralPath $env:GITHUB_WORKSPACE).ProviderPath.TrimEnd('\')
  $scriptRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).ProviderPath.TrimEnd('\')
  if (![string]::Equals($workspace, $scriptRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "workspace_mismatch" }
  $exe = Join-Path $workspace "src-tauri\target\release\remoteassist.exe"
  Assert-PlainPath $exe $workspace
  $runnerTemp = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).ProviderPath.TrimEnd('\')
  Assert-PlainPath $runnerTemp $runnerTemp
  $evidenceDirectory = Join-Path $runnerTemp "remoteassist-startup-probe"
  if (Test-Path -LiteralPath $evidenceDirectory) { throw "evidence_directory_exists" }
  [void][IO.Directory]::CreateDirectory($evidenceDirectory)
  $evidencePath = Join-Path $evidenceDirectory "startup.json"
} catch {
  Write-Output "::error title=Packaged startup probe::Base FAIL; reason=path_preflight_failed; CDP NOT VERIFIED; auth NOT VERIFIED"
  throw "Hosted startup probe refused: path_preflight_failed."
}

function Get-SafeImageValue([string]$Value) {
  if ($Value -match '^[A-Za-z0-9_.-]{1,64}$') { return $Value }
  return "NOT VERIFIED"
}

$evidence = [ordered]@{
  schemaVersion = 1
  scope = "hosted-portable-release-startup"
  sourceSha = $env:GITHUB_SHA.ToLowerInvariant()
  executableSha256 = $null
  osVersion = [Environment]::OSVersion.Version.ToString()
  imageOS = Get-SafeImageValue $env:ImageOS
  imageVersion = Get-SafeImageValue $env:ImageVersion
  installedWebView2FileVersions = @()
  selectedWebView2Runtime = "NOT VERIFIED"
  processIntegrity = "NOT VERIFIED"
  credentialTargetInitiallyAbsent = $false
  visibleWindowStable = $false
  expectedWindowTitleMatched = $false
  closeMessageSent = $false
  normalExit = $false
  exitCode = $null
  forcedRootTerminationAttempted = $false
  rootCleanup = "NOT VERIFIED"
  descendantCleanup = "NOT VERIFIED"
  cdp = "NOT VERIFIED"
  cdpAttempted = $false
  # Full guest UI acceptance remains unverified; guestUiObservation below checks only two visible controls.
  guestUI = "NOT VERIFIED"
  guestLoginControlsVisible = $false
  guestUiObservation = "NOT VERIFIED"
  guestUiObservationAttempted = $false
  guestUiObservationDurationMs = $null
  guestUiFailureCode = $null
  guestUiTargetLabelObserved = $false
  guestBadgeLabelObserved = $false
  guestBadgeTextControlObserved = $false
  guestBadgeVisible = $false
  guestLoginLabelObserved = $false
  guestLoginButtonControlObserved = $false
  guestLoginVisible = $false
  authentication = "NOT VERIFIED"
  baseResult = "FAIL"
  failureCode = $null
}
$process = $null
$started = $false
$birthTicks = 0L
$failureCode = "probe_setup_failed"

try {
  $head = (& git -C $workspace rev-parse HEAD 2>$null)
  if ($LASTEXITCODE -ne 0 -or $head.Trim() -cne $evidence.sourceSha) {
    $failureCode = "source_sha_mismatch"
    throw "source_sha_mismatch"
  }
  $evidence.executableSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  # Only known machine-wide runtime paths are inspected; no profile or registry is read.
  foreach ($runtimeRoot in @(
      'C:\Program Files (x86)\Microsoft\EdgeWebView\Application',
      'C:\Program Files\Microsoft\EdgeWebView\Application')) {
    if (!(Test-Path -LiteralPath $runtimeRoot)) { continue }
    foreach ($versionDirectory in Get-ChildItem -LiteralPath $runtimeRoot -Directory) {
      if ($versionDirectory.Name -notmatch '^\d+\.\d+\.\d+\.\d+$') { continue }
      $runtimeExe = Join-Path $versionDirectory.FullName "msedgewebview2.exe"
      if (!(Test-Path -LiteralPath $runtimeExe)) { continue }
      Assert-PlainPath $runtimeExe $runtimeRoot
      $fileVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($runtimeExe).FileVersion
      if ($fileVersion -match '^\d+\.\d+\.\d+\.\d+$') {
        $evidence.installedWebView2FileVersions += $fileVersion
      }
    }
  }
  $evidence.installedWebView2FileVersions = @($evidence.installedWebView2FileVersions | Sort-Object -Unique)

  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RemoteAssistHostedStartupProbe {
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextW(IntPtr window, System.Text.StringBuilder text, int maximum);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassNameW(IntPtr window, System.Text.StringBuilder className, int maximum);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr credential);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, uint size, out uint required);
  [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  public static bool VisibleWindowBelongsTo(IntPtr window, int expectedId, out bool expectedTitleMatched) {
    expectedTitleMatched = false;
    uint owner;
    if (window == IntPtr.Zero || !IsWindowVisible(window) ||
        GetWindowThreadProcessId(window, out owner) == 0 || owner != (uint)expectedId) return false;
    var title = new System.Text.StringBuilder(260);
    var className = new System.Text.StringBuilder(128);
    if (GetWindowTextW(window, title, title.Capacity) <= 0 ||
        GetClassNameW(window, className, className.Capacity) <= 0) return false;
    expectedTitleMatched = String.Equals(title.ToString(), "RemoteAssist", StringComparison.Ordinal);
    return expectedTitleMatched && className.ToString() != "#32770" && className.ToString() != "ConsoleWindowClass";
  }
  public static bool CredentialTargetIsAbsent() {
    IntPtr credential;
    if (CredReadW("com.remoteassist.desktop.auth", 1, 0, out credential)) {
      CredFree(credential); // Never inspect or copy any credential fields.
      return false;
    }
    return Marshal.GetLastWin32Error() == 1168; // ERROR_NOT_FOUND only.
  }
  public static string Integrity(IntPtr process) {
    IntPtr token, buffer = IntPtr.Zero;
    if (!OpenProcessToken(process, 8, out token)) return "NOT VERIFIED";
    try {
      uint required;
      GetTokenInformation(token, 25, IntPtr.Zero, 0, out required);
      if (required == 0) return "NOT VERIFIED";
      buffer = Marshal.AllocHGlobal((int)required);
      if (!GetTokenInformation(token, 25, buffer, required, out required)) return "NOT VERIFIED";
      IntPtr sid = Marshal.ReadIntPtr(buffer);
      byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
      if (count == 0) return "NOT VERIFIED";
      int rid = Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)count - 1));
      return rid < 4096 ? "untrusted" : rid < 8192 ? "low" : rid < 12288 ? "medium" :
        rid < 16384 ? "high" : rid < 20480 ? "system" : "protected";
    } finally {
      if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
      CloseHandle(token);
    }
  }
}
'@

  $failureCode = "credential_target_not_confirmed_absent"
  if (![RemoteAssistHostedStartupProbe]::CredentialTargetIsAbsent()) { throw $failureCode }
  $evidence.credentialTargetInitiallyAbsent = $true
  $failureCode = "existing_application_process"
  if (Get-Process -Name "remoteassist" -ErrorAction SilentlyContinue) { throw $failureCode }

  $failureCode = "launch_failed"
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $exe
  $startInfo.WorkingDirectory = $workspace
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $false
  $startInfo.WindowStyle = [Diagnostics.ProcessWindowStyle]::Normal
  # No inherited WebView2 debug/profile override is part of this ordinary Release probe.
  foreach ($key in @($startInfo.Environment.Keys)) {
    if ($key.StartsWith("WEBVIEW2_", [StringComparison]::OrdinalIgnoreCase)) {
      [void]$startInfo.Environment.Remove($key)
    }
  }
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if (!$process.Start()) { throw $failureCode }
  $started = $true
  $birthTicks = $process.StartTime.ToUniversalTime().Ticks
  $evidence.processIntegrity = [RemoteAssistHostedStartupProbe]::Integrity($process.Handle)

  $failureCode = "visible_window_timeout"
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $stableSince = -1L
  $lastWindow = [IntPtr]::Zero
  while ($clock.ElapsedMilliseconds -lt 45000) {
    $process.Refresh()
    if ($process.HasExited) { $failureCode = "exited_before_stable_window"; throw $failureCode }
    $window = $process.MainWindowHandle
    $titleMatched = $false
    if ([RemoteAssistHostedStartupProbe]::VisibleWindowBelongsTo($window, $process.Id, [ref]$titleMatched)) {
      $evidence.expectedWindowTitleMatched = $titleMatched
      if ($window -ne $lastWindow -or $stableSince -lt 0) { $stableSince = $clock.ElapsedMilliseconds }
      if ($clock.ElapsedMilliseconds - $stableSince -ge 3000) {
        $evidence.visibleWindowStable = $true
        break
      }
    } else { $stableSince = -1L }
    $lastWindow = $window
    Start-Sleep -Milliseconds 200
  }
  if (!$evidence.visibleWindowStable) { throw $failureCode }

  $evidence.guestUiObservationAttempted = $true
  $uiClock = [Diagnostics.Stopwatch]::StartNew()
  try {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
  } catch {
    $evidence.guestUiFailureCode = "uia_client_unavailable"
  }
  if ($null -eq $evidence.guestUiFailureCode) {
    try {
      $targetAccessibleLabelCondition = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]]@(
        [System.Windows.Automation.Automation]::RawViewCondition,
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, "RemoteAssist 工作台")
      ))
      $guestBadgeCondition = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]]@(
        [System.Windows.Automation.Automation]::RawViewCondition,
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, "自由浏览")
      ))
      $loginButtonCondition = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]]@(
        [System.Windows.Automation.Automation]::RawViewCondition,
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, "登录")
      ))
      while ($uiClock.ElapsedMilliseconds -lt 10000) {
        $process.Refresh()
        if ($process.HasExited) {
          $evidence.guestUiFailureCode = "process_exited_during_ui_observation"
          break
        }
        $window = $process.MainWindowHandle
        $titleMatched = $false
        if ([RemoteAssistHostedStartupProbe]::VisibleWindowBelongsTo($window, $process.Id, [ref]$titleMatched)) {
          $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
          if ($null -ne $root -and $root.Current.ProcessId -eq $process.Id) {
            $targetLabels = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $targetAccessibleLabelCondition)
            $badgeLabels = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $guestBadgeCondition)
            $loginLabels = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $loginButtonCondition)
            $targetLabelObserved = $false
            $badgeLabelObserved = $false
            $badgeTextControlObserved = $false
            $badgeVisible = $false
            $loginLabelObserved = $false
            $loginButtonControlObserved = $false
            $loginVisible = $false
            foreach ($element in $targetLabels) {
              $targetLabelObserved = $true
              break
            }
            foreach ($element in $badgeLabels) {
              $badgeLabelObserved = $true
              if ($element.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
                $badgeTextControlObserved = $true
                if (!$element.Current.IsOffscreen) { $badgeVisible = $true; break }
              }
            }
            foreach ($element in $loginLabels) {
              $loginLabelObserved = $true
              if ($element.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button) {
                $loginButtonControlObserved = $true
                if (!$element.Current.IsOffscreen) { $loginVisible = $true; break }
              }
            }
            $evidence.guestUiTargetLabelObserved = $targetLabelObserved
            $evidence.guestBadgeLabelObserved = $badgeLabelObserved
            $evidence.guestBadgeTextControlObserved = $badgeTextControlObserved
            $evidence.guestBadgeVisible = $badgeVisible
            $evidence.guestLoginLabelObserved = $loginLabelObserved
            $evidence.guestLoginButtonControlObserved = $loginButtonControlObserved
            $evidence.guestLoginVisible = $loginVisible
            if ($badgeVisible -and $loginVisible) {
              $evidence.guestLoginControlsVisible = $true
              $evidence.guestUiObservation = "PASS"
              break
            }
          }
        }
        Start-Sleep -Milliseconds 250
      }
      if (!$evidence.guestLoginControlsVisible -and $null -eq $evidence.guestUiFailureCode) {
        if (!$evidence.guestUiTargetLabelObserved -and
            !$evidence.guestBadgeLabelObserved -and !$evidence.guestLoginLabelObserved) {
          $evidence.guestUiFailureCode = "target_accessible_label_not_observed"
        } elseif (!$evidence.guestBadgeLabelObserved -or !$evidence.guestLoginLabelObserved) {
          $evidence.guestUiFailureCode = "guest_login_labels_not_observed"
        } elseif (!$evidence.guestBadgeTextControlObserved -or !$evidence.guestLoginButtonControlObserved) {
          $evidence.guestUiFailureCode = "guest_login_control_type_mismatch"
        } else {
          $evidence.guestUiFailureCode = "guest_login_control_offscreen"
        }
      }
    } catch {
      $evidence.guestUiFailureCode = "uia_query_failed"
    }
  }
  $evidence.guestUiObservationDurationMs = [int]$uiClock.ElapsedMilliseconds

  $failureCode = "close_request_rejected"
  if ($process.StartTime.ToUniversalTime().Ticks -ne $birthTicks -or !$process.CloseMainWindow()) { throw $failureCode }
  $evidence.closeMessageSent = $true
  $failureCode = "normal_exit_timeout"
  if (!$process.WaitForExit(20000)) { throw $failureCode }
  $evidence.exitCode = $process.ExitCode
  $failureCode = "nonzero_exit"
  if ($process.ExitCode -ne 0) { throw $failureCode }
  $evidence.normalExit = $true
  $evidence.baseResult = "PASS"
} catch {
  # Fixed stage codes only: exception messages can contain local paths or account data.
  $evidence.failureCode = $failureCode
} finally {
  if ($started) {
    try {
      if (!$process.HasExited) {
        if ($process.StartTime.ToUniversalTime().Ticks -ne $birthTicks) { throw "process_identity_mismatch" }
        [void]$process.CloseMainWindow()
        if (!$process.WaitForExit(5000)) {
          $evidence.forcedRootTerminationAttempted = $true
          $evidence.baseResult = "FAIL"
          # Only this retained Process object; never Kill(true) or kill by name.
          $process.Kill()
          if (!$process.WaitForExit(5000)) { throw "root_cleanup_timeout" }
        }
      }
      $evidence.rootCleanup = "PASS"
    } catch {
      $evidence.baseResult = "FAIL"
      $evidence.failureCode = "root_cleanup_failed"
      $evidence.rootCleanup = "FAIL"
    }
  }
  if ($null -ne $process) { $process.Dispose() }
}

try {
  [IO.File]::WriteAllText($evidencePath, ($evidence | ConvertTo-Json -Depth 4) + "`n", [Text.UTF8Encoding]::new($false))
  if ($env:GITHUB_STEP_SUMMARY) {
    $summary = [IO.Path]::GetFullPath($env:GITHUB_STEP_SUMMARY)
    if ($summary.StartsWith($runnerTemp + '\', [StringComparison]::OrdinalIgnoreCase)) {
      [IO.File]::AppendAllText($summary,
        "Hosted portable Release startup: $($evidence.baseResult). Source: $($evidence.sourceSha). EXE SHA256: $($evidence.executableSha256). Guest login UI observation: $($evidence.guestUiObservation) (failure code: $($evidence.guestUiFailureCode)); no UI interaction performed. Authentication/R1a, descendant teardown and CDP: NOT VERIFIED.`n",
        [Text.UTF8Encoding]::new($false))
    }
  }
} catch {
  Write-Output "::error title=Packaged startup probe::Base FAIL; reason=evidence_write_failed; CDP NOT VERIFIED; auth NOT VERIFIED"
  exit 1
}
if ($evidence.baseResult -ne "PASS") {
  Write-Output "::error title=Packaged startup probe::Base FAIL; reason=$($evidence.failureCode); guest UI $($evidence.guestUiObservation); authentication/R1a NOT VERIFIED"
  exit 1
}
Write-Output "::notice title=Packaged startup probe::Base PASS; visible window and normal exit; guest login UI observation $($evidence.guestUiObservation) (failure code: $($evidence.guestUiFailureCode)); no UI interaction; authentication/R1a NOT VERIFIED"
