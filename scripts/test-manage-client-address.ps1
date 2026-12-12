[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$entryPoint = Join-Path $PSScriptRoot "manage-self-hosted.ps1"
if (!(Test-Path -LiteralPath $entryPoint -PathType Leaf)) {
  throw "The self-hosted management entry point is missing."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-manage-client-address-" + [Guid]::NewGuid().ToString("N"))
$validEnvFile = Join-Path $fixtureRoot "selected.env"
$missingEnvFile = Join-Path $fixtureRoot "missing.env"
$secretMarker = "SYNTHETIC_CLIENT_ADDRESS_SECRET_59b2"

function Assert-ClientAddressFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Write-ClientAddressEnv([string]$Path, [string[]]$Lines) {
  [System.IO.File]::WriteAllLines($Path, $Lines, [System.Text.UTF8Encoding]::new($false))
}

function Invoke-ClientAddressFixture([string]$Path, [string]$Action = "ClientAddress", [string[]]$Responses = @()) {
  $responseQueue = [System.Collections.Queue]::new()
  foreach ($response in $Responses) { $responseQueue.Enqueue([string]$response) }
  $inputProvider = {
    param([string]$Prompt)
    if ($responseQueue.Count -eq 0) { throw "Unexpected input prompt in client-address fixture." }
    return [string]$responseQueue.Dequeue()
  }.GetNewClosure()

  $failure = $null
  $output = @()
  $entryArguments = @{
    Action = $Action
    EnvFile = $Path
    ComposeFile = (Join-Path $fixtureRoot "unused-compose.yml")
    InputProvider = $inputProvider
  }
  try {
    $output = @(& $entryPoint @entryArguments *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    RemainingResponses = $responseQueue.Count
  }
}

function Get-ClientAddressText([object]$Result) {
  $parts = @($Result.Output | ForEach-Object { [string]$_ })
  if ($null -ne $Result.Failure) { $parts += [string]$Result.Failure.Exception.Message }
  return [string]::Join("`n", [string[]]$parts)
}

function ConvertTo-PowerShellLiteral([string]$Value) {
  return "'" + $Value.Replace("'", "''") + "'"
}

function Invoke-ClientAddressProcess([string]$Path) {
  $executableName = if ($PSVersionTable.PSEdition -eq "Core") { "pwsh.exe" } else { "powershell.exe" }
  $executable = Join-Path $PSHOME $executableName
  $command = "& $(ConvertTo-PowerShellLiteral $entryPoint) -Action ClientAddress -EnvFile $(ConvertTo-PowerShellLiteral $Path)"
  $encodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $executable
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -EncodedCommand $encodedCommand"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::Start($startInfo)
  $stdout = $process.StandardOutput.ReadToEnd()
  $stderr = $process.StandardError.ReadToEnd()
  $process.WaitForExit()
  return @{
    ExitCode = $process.ExitCode
    Output = $stdout + "`n" + $stderr
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null

  Write-ClientAddressEnv $validEnvFile @(
    "PUBLIC_BASE_URL=https://ra.example.test:443/",
    "DATABASE_PASSWORD=$secretMarker"
  )
  $valid = Invoke-ClientAddressFixture $validEnvFile
  $validText = Get-ClientAddressText $valid
  Assert-ClientAddressFixture ($null -eq $valid.Failure) "A valid selected HTTPS root URL failed: $validText"
  Assert-ClientAddressFixture ($validText.Contains("Client HTTPS address: https://ra.example.test")) "The safe HTTPS origin was not displayed."
  Assert-ClientAddressFixture ($validText.Contains("Health check: https://ra.example.test/healthz")) "The health URL was not derived from the HTTPS origin."
  Assert-ClientAddressFixture ($validText -match "(?i)same address on both clients" -and $validText -match "(?i)not been verified") "The client instructions omitted the shared address or verification limitation."
  Assert-ClientAddressFixture (!$validText.Contains($secretMarker)) "The successful address action exposed another environment value."
  Write-Host "PASS selected HTTPS origin and /healthz are shown without other environment values"

  $failureCases = @(
    @{ Name = "missing file"; Path = $missingEnvFile; Lines = $null; Expected = "The selected environment file is unavailable; client address was not displayed." },
    @{ Name = "missing key"; Path = (Join-Path $fixtureRoot "no-key.env"); Lines = @("DATABASE_PASSWORD=$secretMarker"); Expected = "PUBLIC_BASE_URL is missing; client address was not displayed." },
    @{ Name = "duplicate key"; Path = (Join-Path $fixtureRoot "duplicate.env"); Lines = @("PUBLIC_BASE_URL=https://$secretMarker.example.test", "PUBLIC_BASE_URL=https://ra.example.test"); Expected = "PUBLIC_BASE_URL appears more than once; client address was not displayed." },
    @{ Name = "invalid URL"; Path = (Join-Path $fixtureRoot "invalid.env"); Lines = @("PUBLIC_BASE_URL=$secretMarker"); Expected = "PUBLIC_BASE_URL is invalid; client address was not displayed." },
    @{ Name = "credentials"; Path = (Join-Path $fixtureRoot "credentials.env"); Lines = @("PUBLIC_BASE_URL=https://user:$secretMarker@ra.example.test"); Expected = "PUBLIC_BASE_URL must not contain credentials; client address was not displayed." },
    @{ Name = "path"; Path = (Join-Path $fixtureRoot "path.env"); Lines = @("PUBLIC_BASE_URL=https://ra.example.test/client"); Expected = "PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or fragment; client address was not displayed." },
    @{ Name = "query"; Path = (Join-Path $fixtureRoot "query.env"); Lines = @("PUBLIC_BASE_URL=https://ra.example.test/?value=$secretMarker"); Expected = "PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or fragment; client address was not displayed." },
    @{ Name = "fragment"; Path = (Join-Path $fixtureRoot "fragment.env"); Lines = @("PUBLIC_BASE_URL=https://ra.example.test/#$secretMarker"); Expected = "PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or fragment; client address was not displayed." },
    @{ Name = "control character"; Path = (Join-Path $fixtureRoot "control.env"); Lines = @("PUBLIC_BASE_URL=https://ra.example.test/$([char]9)"); Expected = "PUBLIC_BASE_URL contains unsupported characters; client address was not displayed." },
    @{ Name = "non-HTTPS scheme"; Path = (Join-Path $fixtureRoot "http.env"); Lines = @("PUBLIC_BASE_URL=http://ra.example.test"); Expected = "PUBLIC_BASE_URL must use HTTPS; client address was not displayed." },
    @{ Name = "non-default port"; Path = (Join-Path $fixtureRoot "port.env"); Lines = @("PUBLIC_BASE_URL=https://ra.example.test:8443"); Expected = "PUBLIC_BASE_URL must use the default HTTPS port 443; client address was not displayed." }
  )

  foreach ($case in $failureCases) {
    if ($null -ne $case.Lines) { Write-ClientAddressEnv $case.Path $case.Lines }
    $result = Invoke-ClientAddressFixture $case.Path
    $text = Get-ClientAddressText $result
    Assert-ClientAddressFixture ($null -ne $result.Failure) "$($case.Name) was not rejected by direct -Action ClientAddress."
    Assert-ClientAddressFixture ($text.Contains($case.Expected)) "$($case.Name) did not return its fixed error message."
    Assert-ClientAddressFixture (!$text.Contains($secretMarker)) "$($case.Name) exposed the synthetic secret."
    Write-Host "PASS $($case.Name) is rejected without displaying configured values"
  }

  $menuFailureEnv = Join-Path $fixtureRoot "menu-failure.env"
  Write-ClientAddressEnv $menuFailureEnv @("PUBLIC_BASE_URL=https://$secretMarker.example.test/path")
  $menuFailure = Invoke-ClientAddressFixture $menuFailureEnv "Menu" @("15", "0")
  $menuFailureText = Get-ClientAddressText $menuFailure
  $menuHeaderCount = [regex]::Matches($menuFailureText, [regex]::Escape("RemoteAssist self-hosted deployment")).Count
  Assert-ClientAddressFixture ($null -eq $menuFailure.Failure) "A bad client address prevented the menu from continuing."
  Assert-ClientAddressFixture ($menuFailure.RemainingResponses -eq 0 -and $menuHeaderCount -eq 2) "The menu did not return for another selection after address validation failed."
  Assert-ClientAddressFixture ($menuFailureText.Contains("Client address is unavailable. Check the selected environment file and PUBLIC_BASE_URL; the configured value was not displayed.")) "The menu failure did not use its fixed safe prompt."
  Assert-ClientAddressFixture (!$menuFailureText.Contains($secretMarker)) "The menu failure exposed the configured URL."
  Write-Host "PASS menu address failure returns safely for another selection"

  $directFailure = Invoke-ClientAddressProcess $missingEnvFile
  Assert-ClientAddressFixture ($directFailure.ExitCode -ne 0) "A failed direct -Action ClientAddress process returned exit code 0."
  Assert-ClientAddressFixture ($directFailure.Output.Contains("The selected environment file is unavailable; client address was not displayed.")) "The failed direct process omitted the fixed safe error."
  Assert-ClientAddressFixture (!$directFailure.Output.Contains($secretMarker)) "The failed direct process exposed the synthetic secret."
  Write-Host "PASS failed direct -Action ClientAddress exits nonzero"
  Write-Host "PASS client address fixture"
} finally {
  $directorySeparators = [char[]]@([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
  $resolvedTempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd($directorySeparators)
  $resolvedTempBoundary = $resolvedTempRoot + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  $resolvedFixtureParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetDirectoryName($resolvedFixtureRoot)).TrimEnd($directorySeparators)
  $fixtureName = [System.IO.Path]::GetFileName($resolvedFixtureRoot)
  $isExpectedFixture = $fixtureName -cmatch '^remoteassist-manage-client-address-[0-9a-f]{32}$'
  $isDirectTempChild = $resolvedFixtureParent.Equals($resolvedTempRoot, [System.StringComparison]::OrdinalIgnoreCase)
  $isUnderTemp = $resolvedFixtureRoot.StartsWith($resolvedTempBoundary, [System.StringComparison]::OrdinalIgnoreCase)
  if (!$isExpectedFixture -or !$isDirectTempChild -or !$isUnderTemp) {
    throw "Refusing to remove a client-address fixture outside its expected TEMP directory."
  }
  if (Test-Path -LiteralPath $resolvedFixtureRoot) { Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force }
}
