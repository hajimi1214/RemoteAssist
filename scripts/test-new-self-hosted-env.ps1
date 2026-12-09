$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "new-self-hosted-env.ps1"
$sourceTemplate = Join-Path (Split-Path -Parent $PSScriptRoot) "deploy\.env.example"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The env initializer is missing." }
if (!(Test-Path -LiteralPath $sourceTemplate -PathType Leaf)) { throw "The deployment template is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-new-self-hosted-env-test-" + [Guid]::NewGuid().ToString("N"))
$launcherPath = Join-Path $fixtureRoot "invoke-initializer.ps1"
$templatePath = Join-Path $fixtureRoot "env.example"
$outputPath = Join-Path $fixtureRoot "env.generated"
$existingPath = Join-Path $fixtureRoot "env.existing"
$malformedTemplatePath = Join-Path $fixtureRoot "env.malformed"
$malformedOutputPath = Join-Path $fixtureRoot "env.malformed-output"
$missingTemplatePath = Join-Path $fixtureRoot "env.missing"
$missingOutputPath = Join-Path $fixtureRoot "env.missing-output"
$initializerEnvironmentNames = @(
  "REMOTEASSIST_TEST_ENV_INITIALIZER_SCRIPT",
  "REMOTEASSIST_TEST_ENV_INITIALIZER_TEMPLATE",
  "REMOTEASSIST_TEST_ENV_INITIALIZER_OUTPUT"
)
$previousEnvironment = @{}
foreach ($name in $initializerEnvironmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}

function Assert-EnvFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-EnvValues([string]$Path) {
  $values = @{}
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
      $name = $Matches[1]
      if ($values.ContainsKey($name)) { throw "The generated env contains a duplicate key: $name." }
      $values[$name] = $Matches[2].Trim().Trim('"')
    }
  }
  return $values
}

function Get-UniqueEnvValue([hashtable]$Values, [string]$Name) {
  if (!$Values.ContainsKey($Name) -or [string]::IsNullOrWhiteSpace([string]$Values[$Name])) {
    throw "The generated env is missing $Name."
  }
  return [string]$Values[$Name]
}

function Invoke-Initializer([string]$Template, [string]$Output) {
  $env:REMOTEASSIST_TEST_ENV_INITIALIZER_TEMPLATE = $Template
  $env:REMOTEASSIST_TEST_ENV_INITIALIZER_OUTPUT = $Output
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh" }
  $shell = Get-Command -Name $shellName -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $startInfo.FileName = $shell.Source
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$launcherPath`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the isolated env initializer process." }
    $stdout = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    return @{ ExitCode = $process.ExitCode; Stdout = $stdout; Stderr = $stderr }
  } finally {
    $process.Dispose()
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  Copy-Item -LiteralPath $sourceTemplate -Destination $templatePath
  [Environment]::SetEnvironmentVariable($initializerEnvironmentNames[0], $sourceScript, "Process")

  $launcher = @'
$ErrorActionPreference = "Stop"
$scriptPath = $env:REMOTEASSIST_TEST_ENV_INITIALIZER_SCRIPT
try {
  & $scriptPath -TemplateFile $env:REMOTEASSIST_TEST_ENV_INITIALIZER_TEMPLATE -OutputFile $env:REMOTEASSIST_TEST_ENV_INITIALIZER_OUTPUT
  exit 0
} catch {
  [Console]::Error.WriteLine("Initializer invocation failed.")
  exit 1
}
'@
  [System.IO.File]::WriteAllText($launcherPath, $launcher, [System.Text.UTF8Encoding]::new($false))

  $templateValues = Read-EnvValues $templatePath
  $generated = Invoke-Initializer $templatePath $outputPath
  Assert-EnvFixture ($generated.ExitCode -eq 0 -and (Test-Path -LiteralPath $outputPath -PathType Leaf)) "A valid template did not produce a new env file successfully."
  if (![System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([System.Runtime.InteropServices.OSPlatform]::Windows)) {
    $outputMode = [int][System.IO.File]::GetUnixFileMode($outputPath)
    Assert-EnvFixture ($outputMode -eq 384) ("The generated env file mode was {0}, expected 0600 (user read/write only)." -f [Convert]::ToString($outputMode, 8))
    Write-Host "PASS generated Unix env file mode is 0600"
  }

  $generatedValues = Read-EnvValues $outputPath
  $secretNames = @("POSTGRES_PASSWORD", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_PASSWORD", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET")
  $generatedSecrets = @()
  foreach ($name in $secretNames) {
    $secretValue = Get-UniqueEnvValue $generatedValues $name
    Assert-EnvFixture ($secretValue -cmatch '^[0-9a-f]{64}$') "$name is not a 32-byte lowercase hexadecimal secret."
    $generatedSecrets += $secretValue
    Assert-EnvFixture (!$generated.Stdout.Contains($secretValue) -and !$generated.Stderr.Contains($secretValue)) "Initializer output exposed a generated secret."
    if ($templateValues.ContainsKey($name)) {
      Assert-EnvFixture (!$generated.Stdout.Contains([string]$templateValues[$name]) -and !$generated.Stderr.Contains([string]$templateValues[$name])) "Initializer output exposed a template credential value."
    }
  }
  Assert-EnvFixture (@($generatedSecrets | Select-Object -Unique).Count -eq $secretNames.Count) "Generated credentials were not all distinct."

  foreach ($urlSetting in @(
      @{ Url = "MIGRATION_DATABASE_URL"; User = "MIGRATION_DB_USER"; Password = "MIGRATION_DB_PASSWORD" },
      @{ Url = "DATABASE_URL"; User = "SIGNALING_DB_USER"; Password = "SIGNALING_DB_PASSWORD" }
    )) {
    $databaseUri = $null
    Assert-EnvFixture ([Uri]::TryCreate([string]$generatedValues[$urlSetting.Url], [UriKind]::Absolute, [ref]$databaseUri)) "$($urlSetting.Url) is not an absolute URL."
    $userInfo = $databaseUri.UserInfo.Split(':', 2)
    Assert-EnvFixture ($userInfo.Count -eq 2) "$($urlSetting.Url) does not contain a role and password."
    Assert-EnvFixture ([Uri]::UnescapeDataString($userInfo[0]) -ceq [string]$generatedValues[$urlSetting.User]) "$($urlSetting.Url) username does not match its role setting."
    Assert-EnvFixture ([Uri]::UnescapeDataString($userInfo[1]) -ceq [string]$generatedValues[$urlSetting.Password]) "$($urlSetting.Url) password does not match its role password."
    Assert-EnvFixture ($databaseUri.Host -ceq "postgres" -and [Uri]::UnescapeDataString($databaseUri.AbsolutePath.TrimStart('/')) -ceq [string]$generatedValues["POSTGRES_DB"]) "$($urlSetting.Url) no longer targets the configured Compose database."
    Assert-EnvFixture ($databaseUri.Query -ceq ([Uri]::new([string]$templateValues[$urlSetting.Url]).Query)) "$($urlSetting.Url) did not preserve its template query options."
  }

  foreach ($name in @("PUBLIC_DOMAIN", "PUBLIC_BASE_URL", "TURN_REALM", "TURN_EXTERNAL_IP", "TURN_RELAY_SUBNET", "TURN_RELAY_IP")) {
    Assert-EnvFixture ([string]$generatedValues[$name] -ceq [string]$templateValues[$name]) "The operator-editable template value $name was unexpectedly changed."
  }
  Write-Host "PASS valid template creates distinct secrets, synchronizes database URLs, preserves operator values, and prints no credentials"

  $sentinel = "preserve-existing-output-4b4cfdf3"
  [System.IO.File]::WriteAllText($existingPath, $sentinel, [System.Text.UTF8Encoding]::new($false))
  $existingAttempt = Invoke-Initializer $templatePath $existingPath
  Assert-EnvFixture ($existingAttempt.ExitCode -ne 0) "The initializer accepted an existing output file."
  Assert-EnvFixture ([System.IO.File]::ReadAllText($existingPath) -ceq $sentinel) "The initializer changed a preexisting output file."
  Assert-EnvFixture (!$existingAttempt.Stdout.Contains($sentinel) -and !$existingAttempt.Stderr.Contains($sentinel)) "The preexisting output contents leaked into diagnostics."
  Write-Host "PASS existing output is refused and preserved byte-for-byte"

  $malformedLines = @([System.IO.File]::ReadAllLines($templatePath) | Where-Object { $_ -notmatch '^TURN_SECRET=' })
  [System.IO.File]::WriteAllLines($malformedTemplatePath, $malformedLines, [System.Text.UTF8Encoding]::new($false))
  $malformedAttempt = Invoke-Initializer $malformedTemplatePath $malformedOutputPath
  Assert-EnvFixture ($malformedAttempt.ExitCode -ne 0) "The initializer accepted a template missing TURN_SECRET."
  Assert-EnvFixture (!(Test-Path -LiteralPath $malformedOutputPath)) "The malformed template left a partial output file."
  Assert-EnvFixture (!$malformedAttempt.Stdout.Contains("TURN_SECRET=") -and !$malformedAttempt.Stderr.Contains("TURN_SECRET=")) "The malformed template's credential setting leaked to diagnostics."
  Write-Host "PASS malformed template is rejected without partial output"

  $missingAttempt = Invoke-Initializer $missingTemplatePath $missingOutputPath
  Assert-EnvFixture ($missingAttempt.ExitCode -ne 0) "The initializer accepted a missing template file."
  Assert-EnvFixture (!(Test-Path -LiteralPath $missingOutputPath)) "A missing template left a partial output file."
  Write-Host "PASS missing template is rejected without partial output"
} finally {
  foreach ($name in $initializerEnvironmentNames) {
    [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
  }

  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-new-self-hosted-env-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
