[CmdletBinding()]
param([switch]$ClientAddressOnly, [switch]$ClientAddressCopyOnly)

$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$sourceEntry = Join-Path $PSScriptRoot "start-windows-kit.ps1"
$sourceManage = Join-Path $PSScriptRoot "manage-self-hosted.ps1"
$tempParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$tempRoot = Join-Path $tempParent ("remoteassist-windows-starter-flow-" + [Guid]::NewGuid().ToString("N"))
$kitRoot = Join-Path $tempRoot "kit"
$kitScripts = Join-Path $kitRoot "scripts"
$envFile = Join-Path $tempRoot "selected.synthetic.env"
$harnessPath = Join-Path $tempRoot "invoke-synthetic-starter-flow.ps1"
$expectedClientAddress = "https://remoteassist-flow.synthetic.invalid"
$syntheticSecret = "synthetic-not-a-real-secret-value"
$assertionCount = 0
$failedAssertions = [System.Collections.Generic.List[string]]::new()

function Assert-True([bool]$Condition, [string]$Message) {
  if (!$Condition) {
    $script:failedAssertions.Add($Message)
    Write-Host "FAIL: $Message"
    return
  }
  $script:assertionCount++
  Write-Host "PASS: $Message"
}

function Write-SyntheticFile([string]$Path, [string]$Content) {
  $directory = Split-Path -Parent $Path
  if (!(Test-Path -LiteralPath $directory -PathType Container)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Content, [System.Text.UTF8Encoding]::new($false))
}

try {
  if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw "Run this focused starter-flow fixture under Windows PowerShell 5.1 (powershell.exe), not another engine."
  }
  if (!(Test-Path -LiteralPath $sourceEntry -PathType Leaf) -or !(Test-Path -LiteralPath $sourceManage -PathType Leaf)) {
    throw "The actual starter or self-hosted management entry is missing."
  }

  if ($ClientAddressOnly -or $ClientAddressCopyOnly) {
    New-Item -ItemType Directory -Path $kitScripts -Force | Out-Null
    Copy-Item -LiteralPath $sourceEntry -Destination (Join-Path $kitScripts "start-windows-kit.ps1") -Force
    Copy-Item -LiteralPath $sourceManage -Destination (Join-Path $kitScripts "manage-self-hosted.ps1") -Force
    $kitDeploy = Join-Path $kitRoot "deploy"
    New-Item -ItemType Directory -Path $kitDeploy -Force | Out-Null
    $syntheticEnv = Join-Path $kitDeploy ".env"
    $harness = Join-Path $tempRoot "invoke-synthetic-client-address.ps1"
    $harnessText = @'
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$EntryScript,
  [Parameter(Mandatory = $true)][string]$ManageScript,
  [switch]$CopyAddress,
  [switch]$InstallerRoute,
  [string]$ExpectedInstallerPath = ""
)

$ErrorActionPreference = "Stop"
$kitRoot = Split-Path -Parent (Split-Path -Parent $EntryScript)
$expectedManagePath = [System.IO.Path]::GetFullPath((Join-Path $kitRoot "scripts\manage-self-hosted.ps1"))
$choices = [System.Collections.Generic.Queue[string]]::new()
$menuOption = if ($InstallerRoute) { "7" } elseif ($CopyAddress) { "6" } else { "5" }
$expectedAction = if ($CopyAddress) { "CopyClientAddress" } else { "ClientAddress" }
$choices.Enqueue($menuOption)
$choices.Enqueue("0")
$state = @{ ManageCalls = 0; ManagePath = ""; ManageAction = ""; ClipboardCalls = 0; ClipboardValue = ""; InstallerCalls = 0; InstallerPath = "" }
$inputProvider = {
  if ($choices.Count -eq 0) { throw "First-use menu requested an unexpected extra selection." }
  return $choices.Dequeue()
}.GetNewClosure()
$manageInvoker = {
  param([string]$Path, [string]$Action)
  $state.ManageCalls++
  $state.ManagePath = [System.IO.Path]::GetFullPath($Path)
  $state.ManageAction = $Action
  if (![string]::Equals($state.ManagePath, $expectedManagePath, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Starter invoked an unexpected management script path."
  }
  if ($Action -cne $expectedAction) { throw "Starter requested an unexpected client-address action." }
  if ($CopyAddress) {
    $clipboardWriter = {
      param([string]$Value)
      $state.ClipboardCalls++
      $state.ClipboardValue = $Value
    }.GetNewClosure()
    & $ManageScript -Action $Action -ClipboardWriter $clipboardWriter
  } else {
    & $ManageScript -Action $Action
  }
}.GetNewClosure()
$installerLauncher = {
  param([string]$Path)
  $state.InstallerCalls++
  $state.InstallerPath = [System.IO.Path]::GetFullPath($Path)
}.GetNewClosure()

& $EntryScript -Action Menu -InputProvider $inputProvider -ManageInvoker $manageInvoker -InstallerLauncher $installerLauncher
if ($InstallerRoute) {
  if ($state.InstallerCalls -ne 1) { throw "First-use option 7 did not invoke the installer mock exactly once." }
  if (![string]::Equals($state.InstallerPath, [System.IO.Path]::GetFullPath($ExpectedInstallerPath), [System.StringComparison]::OrdinalIgnoreCase)) { throw "First-use option 7 selected an unexpected installer path." }
  if ($state.ManageCalls -ne 0) { throw "First-use option 7 unexpectedly invoked management." }
  if ($choices.Count -ne 0) { throw "First-use menu did not consume option 7 then exit." }
  Write-Output "INSTALL-ROUTE-TEST: option 7 invoked the checksum-verified installer mock once; no installer process launched."
  return
}
if ($state.ManageCalls -ne 1) { throw "First-use menu did not invoke the selected client-address action exactly once." }
if ($choices.Count -ne 0) { throw "First-use menu did not consume the selected action and exit sequence." }
if ($CopyAddress -and $state.ClipboardCalls -gt 1) { throw "Copy action wrote the clipboard more than once." }
Write-Output ("CLIENT-ADDRESS-FLOW-TEST: actual management entry invoked {0}; clipboard calls={1}; value={2}." -f $expectedAction, $state.ClipboardCalls, $state.ClipboardValue)
'@
    Write-SyntheticFile $harness $harnessText

    $windowsPowerShell = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
    if (!(Test-Path -LiteralPath $windowsPowerShell -PathType Leaf)) {
      throw "Windows PowerShell 5.1 executable was not found at the standard Windows path."
    }

    $entryScript = Join-Path $kitScripts "start-windows-kit.ps1"
    $manageScript = Join-Path $kitScripts "manage-self-hosted.ps1"
    $kitClient = Join-Path $kitRoot "client"
    New-Item -ItemType Directory -Path $kitClient -Force | Out-Null
    $installerPath = Join-Path $kitClient "RemoteAssist_0.15.1-alpha_x64-setup.exe"
    [System.IO.File]::WriteAllBytes($installerPath, [byte[]](1, 2, 3, 4, 5))
    $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText("$installerPath.sha256", "$installerHash  $(Split-Path -Leaf $installerPath)", [System.Text.Encoding]::ASCII)
    $validEnv = "PUBLIC_BASE_URL=$expectedClientAddress`r`n"
    $invalidOrigin = "http://remoteassist-invalid.synthetic.invalid"
    $cases = if ($ClientAddressCopyOnly) {
      @(
        @{ Name = "valid HTTPS origin"; EnvContents = $validEnv; ExpectedOutput = "Client HTTPS address copied to clipboard."; ExpectedClipboard = $expectedClientAddress; ForbiddenOutput = "" },
        @{ Name = "missing environment file"; EnvContents = $null; ExpectedOutput = "Client address could not be copied."; ExpectedClipboard = ""; ForbiddenOutput = "" },
        @{ Name = "invalid non-HTTPS origin"; EnvContents = "PUBLIC_BASE_URL=$invalidOrigin`r`n"; ExpectedOutput = "Client address could not be copied."; ExpectedClipboard = ""; ForbiddenOutput = $invalidOrigin }
      )
    } else {
      @(
        @{ Name = "valid HTTPS origin"; EnvContents = $validEnv; ExpectedOutput = "Client HTTPS address: $expectedClientAddress"; ExpectedClipboard = ""; ForbiddenOutput = "" },
        @{ Name = "missing environment file"; EnvContents = $null; ExpectedOutput = "Client address is unavailable. Check the selected environment file and PUBLIC_BASE_URL; the configured value was not displayed."; ExpectedClipboard = ""; ForbiddenOutput = "" },
        @{ Name = "invalid non-HTTPS origin"; EnvContents = "PUBLIC_BASE_URL=$invalidOrigin`r`n"; ExpectedOutput = "Client address is unavailable. Check the selected environment file and PUBLIC_BASE_URL; the configured value was not displayed."; ExpectedClipboard = ""; ForbiddenOutput = $invalidOrigin }
      )
    }

    foreach ($case in $cases) {
      if (Test-Path -LiteralPath $syntheticEnv) { Remove-Item -LiteralPath $syntheticEnv -Force }
      if ($null -ne $case.EnvContents) { Write-SyntheticFile $syntheticEnv $case.EnvContents }

      $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
      $startInfo.FileName = $windowsPowerShell
      $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$harness`" -EntryScript `"$entryScript`" -ManageScript `"$manageScript`""
      if ($ClientAddressCopyOnly) { $startInfo.Arguments += " -CopyAddress" }
      $startInfo.UseShellExecute = $false
      $startInfo.CreateNoWindow = $true
      $startInfo.RedirectStandardOutput = $true
      $startInfo.RedirectStandardError = $true
      $process = [System.Diagnostics.Process]::new()
      $process.StartInfo = $startInfo
      if (!$process.Start()) { throw "Could not start the synthetic ClientAddress flow child process." }
      $stdoutTask = $process.StandardOutput.ReadToEndAsync()
      $stderrTask = $process.StandardError.ReadToEndAsync()
      if (!$process.WaitForExit(20000)) {
        try { $process.Kill() } catch { }
        throw ("Synthetic ClientAddress flow timed out for case: {0}" -f $case.Name)
      }
      $stdout = $stdoutTask.Result
      $stderr = $stderrTask.Result
      $combinedOutput = $stdout + $stderr

      Assert-True ($process.ExitCode -eq 0) ("{0} completes through the real starter and management scripts (exit {1})" -f $case.Name, $process.ExitCode)
      $expectedAction = if ($ClientAddressCopyOnly) { "CopyClientAddress" } else { "ClientAddress" }
      $expectedOption = if ($ClientAddressCopyOnly) { "6" } else { "5" }
      $expectedFlowMarker = "CLIENT-ADDRESS-FLOW-TEST: actual management entry invoked $expectedAction; clipboard calls=$(if($case.ExpectedClipboard){'1'}else{'0'}); value=$($case.ExpectedClipboard)."
      Assert-True ($stdout.Contains($expectedFlowMarker)) ("{0} routes option {1} to {2}, verifies clipboard output, and returns to the first-use menu" -f $case.Name, $expectedOption, $expectedAction)
      Assert-True ($combinedOutput.Contains($case.ExpectedOutput)) ("{0} displays the expected address result or safe configuration error" -f $case.Name)
      if ($case.Name -ne "valid HTTPS origin") {
        Assert-True (!$combinedOutput.Contains("ERROR:")) ("{0} reports failure without exposing exception details" -f $case.Name)
      }
      if (![string]::IsNullOrEmpty($case.ForbiddenOutput)) {
        Assert-True (!$combinedOutput.Contains($case.ForbiddenOutput)) ("{0} does not reveal the rejected address" -f $case.Name)
      }
      if (!$ClientAddressCopyOnly -and $case.Name -eq "valid HTTPS origin") {
        Assert-True ($stdout.Contains("Health check: $expectedClientAddress/healthz")) "valid HTTPS origin displays its health endpoint"
        Assert-True (!$combinedOutput.Contains("TURN_SECRET=")) "valid HTTPS origin output does not expose environment values"
        Assert-True (!$stdout.Contains("Environment:")) "valid HTTPS origin action does not enter the self-hosted submenu"
      }
    }

    if ($ClientAddressCopyOnly) {
      $installInfo = [System.Diagnostics.ProcessStartInfo]::new()
      $installInfo.FileName = $windowsPowerShell
      $installInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$harness`" -EntryScript `"$entryScript`" -ManageScript `"$manageScript`" -InstallerRoute -ExpectedInstallerPath `"$installerPath`""
      $installInfo.UseShellExecute = $false
      $installInfo.CreateNoWindow = $true
      $installInfo.RedirectStandardOutput = $true
      $installInfo.RedirectStandardError = $true
      $installProcess = [System.Diagnostics.Process]::new()
      $installProcess.StartInfo = $installInfo
      if (!$installProcess.Start()) { throw "Could not start the synthetic option-7 installer-route child process." }
      $installStdoutTask = $installProcess.StandardOutput.ReadToEndAsync()
      $installStderrTask = $installProcess.StandardError.ReadToEndAsync()
      if (!$installProcess.WaitForExit(20000)) {
        try { $installProcess.Kill() } catch { }
        throw "Synthetic option-7 installer route timed out."
      }
      $installStdout = $installStdoutTask.Result
      $installStderr = $installStderrTask.Result
      Assert-True ($installProcess.ExitCode -eq 0) ("option 7 route completes through the real starter and checksum validation (exit {0})" -f $installProcess.ExitCode)
      Assert-True ($installStdout.Contains("INSTALL-ROUTE-TEST: option 7 invoked the checksum-verified installer mock once; no installer process launched.")) "option 7 retains the explicit installer route and does not launch a real installer"
      Assert-True ($installStdout.Contains("The selected Windows installer was started.")) "option 7 reports the mocked installer action"
    }

    Write-Host "Windows starter client-address synthetic assertions passed: $assertionCount; failed: $($failedAssertions.Count)"
    if ($failedAssertions.Count -gt 0) {
      throw ("Windows starter client-address fixture found {0} failed assertion(s): {1}" -f $failedAssertions.Count, ($failedAssertions -join "; "))
    }
    return
  }

  New-Item -ItemType Directory -Path $kitScripts -Force | Out-Null
  Copy-Item -LiteralPath $sourceEntry -Destination (Join-Path $kitScripts "start-windows-kit.ps1") -Force
  Copy-Item -LiteralPath $sourceManage -Destination (Join-Path $kitScripts "manage-self-hosted.ps1") -Force
  $envContents = "PUBLIC_BASE_URL=$expectedClientAddress`r`nTURN_SECRET=$syntheticSecret`r`n"
  Write-SyntheticFile $envFile $envContents

  $envLines = @([System.IO.File]::ReadAllLines($envFile))
  Assert-True ($envLines.Count -eq 2) "synthetic environment contains only the public address and one fake secret"
  Assert-True ($envLines[0] -ceq "PUBLIC_BASE_URL=$expectedClientAddress") "synthetic environment selects the expected HTTPS origin"
  Assert-True ($envLines[1] -ceq "TURN_SECRET=$syntheticSecret") "synthetic environment secret is explicitly fake test data"

  $harness = @'
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$EntryScript,
  [Parameter(Mandatory = $true)][string]$ManageScript,
  [Parameter(Mandatory = $true)][string]$EnvFile
)

$ErrorActionPreference = "Stop"
$kitRoot = Split-Path -Parent (Split-Path -Parent $EntryScript)
$expectedManagePath = [System.IO.Path]::GetFullPath((Join-Path $kitRoot "scripts\manage-self-hosted.ps1"))
$outerChoices = [System.Collections.Generic.Queue[string]]::new()
$outerChoices.Enqueue("1")
$outerChoices.Enqueue("0")
$manageChoices = [System.Collections.Generic.Queue[string]]::new()
$manageChoices.Enqueue("15")
$manageChoices.Enqueue("0")
$state = @{
  ManageCalls = 0
  ManagePath = ""
  ManageAction = ""
}
$outerInput = {
  if ($outerChoices.Count -eq 0) { throw "Outer menu requested an unexpected extra selection." }
  return $outerChoices.Dequeue()
}.GetNewClosure()
$manageInput = {
  if ($manageChoices.Count -eq 0) { throw "Management menu requested an unexpected extra selection." }
  return $manageChoices.Dequeue()
}.GetNewClosure()
$manageInvoker = {
  param([string]$Path, [string]$Action)
  $state.ManageCalls++
  $state.ManagePath = [System.IO.Path]::GetFullPath($Path)
  $state.ManageAction = $Action
  if (![string]::Equals($state.ManagePath, $expectedManagePath, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Starter invoked an unexpected management script path."
  }
  if ($Action -cne "Menu") { throw "Starter did not request the management Menu action." }
  & $ManageScript -Action Menu -EnvFile $EnvFile -InputProvider $manageInput
}.GetNewClosure()

& $EntryScript -Action Menu -InputProvider $outerInput -ManageInvoker $manageInvoker
if ($state.ManageCalls -ne 1) { throw "Outer menu did not invoke the actual management menu exactly once." }
if ($outerChoices.Count -ne 0) { throw "Outer menu did not consume the 1 then 0 selection sequence." }
if ($manageChoices.Count -ne 0) { throw "Management menu did not consume the 15 then 0 selection sequence." }
Write-Output "FLOW-TEST: actual management entry invoked once with Menu; outer 1,0 and inner 15,0 were consumed."
'@
  Write-SyntheticFile $harnessPath $harness

  $windowsPowerShell = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
  if (!(Test-Path -LiteralPath $windowsPowerShell -PathType Leaf)) {
    throw "Windows PowerShell 5.1 executable was not found at the standard Windows path."
  }

  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $windowsPowerShell
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$harnessPath`" -EntryScript `"$(Join-Path $kitScripts 'start-windows-kit.ps1')`" -ManageScript `"$(Join-Path $kitScripts 'manage-self-hosted.ps1')`" -EnvFile `"$envFile`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if (!$process.Start()) { throw "Could not start the default Windows PowerShell child process." }
  $stdoutTask = $process.StandardOutput.ReadToEndAsync()
  $stderrTask = $process.StandardError.ReadToEndAsync()
  if (!$process.WaitForExit(20000)) {
    try { $process.Kill() } catch { }
    throw "Synthetic Windows starter flow timed out in the PowerShell 5.1 child process."
  }
  $stdout = $stdoutTask.Result
  $stderr = $stderrTask.Result

  Assert-True ($process.ExitCode -eq 0) ("default powershell.exe child completes without bypassing execution policy (exit {0}; stderr: {1})" -f $process.ExitCode, ($stderr.Trim() -replace '[\r\n]+', ' '))
  Assert-True ($stdout.Contains("FLOW-TEST: actual management entry invoked once with Menu; outer 1,0 and inner 15,0 were consumed.")) "outer and management menu sequences reached their exit choices"
  Assert-True ($stdout.Contains("Environment: $envFile")) "actual management menu receives the selected temporary environment file"
  Assert-True ($stdout.Contains("Client HTTPS address: $expectedClientAddress")) "nested management menu prints the configured HTTPS client address to captured stdout"
  Assert-True ($stdout.Contains("Health check: $expectedClientAddress/healthz")) "nested management menu prints the HTTPS health endpoint to captured stdout"
  Assert-True (!$stdout.Contains($syntheticSecret)) "captured stdout does not reveal the synthetic environment secret"
  Assert-True (!$stderr.Contains($syntheticSecret)) "captured stderr does not reveal the synthetic environment secret"
  Assert-True ($stdout.Contains("RemoteAssist self-hosted deployment")) "captured output includes the actual management menu"

  Write-Host "Windows starter flow synthetic assertions passed: $assertionCount; failed: $($failedAssertions.Count)"
  if ($failedAssertions.Count -gt 0) {
    throw ("Windows starter flow fixture found {0} failed assertion(s): {1}" -f $failedAssertions.Count, ($failedAssertions -join "; "))
  }
} finally {
  $resolvedTempParent = [System.IO.Path]::GetFullPath($tempParent).TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedTempRoot = [System.IO.Path]::GetFullPath($tempRoot)
  if (!$resolvedTempRoot.StartsWith($resolvedTempParent, [System.StringComparison]::OrdinalIgnoreCase) -or
      [System.IO.Path]::GetFileName($resolvedTempRoot) -notmatch '^remoteassist-windows-starter-flow-[0-9a-f]{32}$') {
    throw "Refusing to clean a temporary path outside this test's unique system temp directory."
  }
  if (Test-Path -LiteralPath $resolvedTempRoot) {
    Remove-Item -LiteralPath $resolvedTempRoot -Recurse -Force
  }
}
