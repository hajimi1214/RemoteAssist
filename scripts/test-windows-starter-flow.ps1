[CmdletBinding()]
param()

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
