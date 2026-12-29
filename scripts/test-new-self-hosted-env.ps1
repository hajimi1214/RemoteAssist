param([switch]$ConfiguredOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
. (Join-Path $PSScriptRoot "env-file-acl.ps1")

$sourceScript = Join-Path $PSScriptRoot "new-self-hosted-env.ps1"
$sourceTemplate = Join-Path (Split-Path -Parent $PSScriptRoot) "deploy\.env.example"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) { throw "The env initializer is missing." }
if (!(Test-Path -LiteralPath $sourceTemplate -PathType Leaf)) { throw "The deployment template is missing." }

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-new-self-hosted-env-test-" + [Guid]::NewGuid().ToString("N"))
$launcherPath = Join-Path $fixtureRoot "invoke-initializer.ps1"
$templatePath = Join-Path $fixtureRoot "env.example"
$outputPath = Join-Path $fixtureRoot "env.generated"
$aclParentDirectory = Join-Path $fixtureRoot "acl-parent"
$aclOutputPath = Join-Path $aclParentDirectory "env.generated"
$verificationFailureScript = Join-Path $fixtureRoot "env.verification-failure.ps1"
$existingPath = Join-Path $fixtureRoot "env.existing"
$malformedTemplatePath = Join-Path $fixtureRoot "env.malformed"
$malformedOutputPath = Join-Path $fixtureRoot "env.malformed-output"
$missingTemplatePath = Join-Path $fixtureRoot "env.missing"
$missingOutputPath = Join-Path $fixtureRoot "env.missing-output"
$initializerEnvironmentNames = @(
  "REMOTEASSIST_TEST_ENV_INITIALIZER_SCRIPT",
  "REMOTEASSIST_TEST_ENV_INITIALIZER_TEMPLATE",
  "REMOTEASSIST_TEST_ENV_INITIALIZER_OUTPUT",
  "REMOTEASSIST_TEST_ENV_INITIALIZER_CONFIGURATION"
)
$previousEnvironment = @{}
$lastInitializerResult = $null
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

function Get-SafeInitializerText([string]$Text) {
  if ([string]::IsNullOrEmpty($Text)) { return "" }
  $safe = $Text -replace '(?i)postgres(?:ql)?://[^\s]+', '<redacted-database-url>'
  $safe = $safe -replace '(?i)(?m)^\s*[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|DATABASE_URL)\s*=.*$', '<redacted-environment-setting>'
  return ($safe -replace '(?i)\b[0-9a-f]{64}\b', '<redacted-secret>')
}

function Invoke-Initializer([string]$Template, [string]$Output, [string]$Script = $sourceScript, [hashtable]$Configuration = @{}) {
  $script:lastInitializerResult = $null
  $env:REMOTEASSIST_TEST_ENV_INITIALIZER_SCRIPT = $Script
  $env:REMOTEASSIST_TEST_ENV_INITIALIZER_TEMPLATE = $Template
  $env:REMOTEASSIST_TEST_ENV_INITIALIZER_OUTPUT = $Output
  $env:REMOTEASSIST_TEST_ENV_INITIALIZER_CONFIGURATION = ConvertTo-Json -InputObject $Configuration -Compress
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
  $result = @{
    ExitCode = $process.ExitCode
    Stdout = $stdout
    Stderr = $stderr
    ParentEdition = [string]$PSVersionTable.PSEdition
    ParentVersion = [string]$PSVersionTable.PSVersion
    ShellName = [string]$shell.Name
  }
    $script:lastInitializerResult = $result
    return $result
  } finally {
    $process.Dispose()
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  Copy-Item -LiteralPath $sourceTemplate -Destination $templatePath
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "env-file-acl.ps1") -Destination (Join-Path $fixtureRoot "env-file-acl.ps1")
  [Environment]::SetEnvironmentVariable($initializerEnvironmentNames[0], $sourceScript, "Process")

  $launcher = @'
$ErrorActionPreference = "Stop"
 [Console]::Out.WriteLine("initializer_runtime edition=$($PSVersionTable.PSEdition); version=$($PSVersionTable.PSVersion)")
$scriptPath = $env:REMOTEASSIST_TEST_ENV_INITIALIZER_SCRIPT
try {
  $configuration = @{}
  $parsed = ConvertFrom-Json -InputObject $env:REMOTEASSIST_TEST_ENV_INITIALIZER_CONFIGURATION
  foreach ($property in $parsed.PSObject.Properties) { $configuration[$property.Name] = [string]$property.Value }
  & $scriptPath -TemplateFile $env:REMOTEASSIST_TEST_ENV_INITIALIZER_TEMPLATE -OutputFile $env:REMOTEASSIST_TEST_ENV_INITIALIZER_OUTPUT @configuration
  exit 0
} catch {
  $errorRecord = $_
  $exceptionType = $errorRecord.Exception.GetType().Name
  $category = [string]$errorRecord.CategoryInfo.Category
  $errorCode = "0x{0:X8}" -f $errorRecord.Exception.HResult
  $safeMessage = $errorRecord.Exception.Message
  $safeMessage = $safeMessage -replace '(?i)postgres(?:ql)?://[^\s]+', '<redacted-database-url>'
  $safeMessage = $safeMessage -replace '(?i)(?m)^\s*[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|DATABASE_URL)\s*=.*$', '<redacted-environment-setting>'
  $safeMessage = $safeMessage -replace '(?i)\b[0-9a-f]{64}\b', '<redacted-secret>'
  $safeMessage = [regex]::Replace($safeMessage, '[\x00-\x1F\x7F]+', ' ').Trim()
  if ($safeMessage.Length -gt 240) { $safeMessage = $safeMessage.Substring(0, 240) }
  $childEdition = [string]$PSVersionTable.PSEdition
  $childVersion = [string]$PSVersionTable.PSVersion
  $diagnostic = "Initializer invocation failed (category={0}; type={1}; code={2}). message={3} child_edition={4}; child_version={5}" -f $category, $exceptionType, $errorCode, $safeMessage, $childEdition, $childVersion
  [Console]::Error.WriteLine($diagnostic)
  exit 1
}
'@
  [System.IO.File]::WriteAllText($launcherPath, $launcher, [System.Text.UTF8Encoding]::new($false))

  if ($ConfiguredOnly) {
    $configuration = @{ PublicDomain = "ASSIST.EXAMPLE.NET."; TurnExternalIp = "8.8.4.4" }
    $configured = Invoke-Initializer $templatePath $outputPath -Configuration $configuration
    Assert-EnvFixture ($configured.ExitCode -eq 0 -and (Test-Path -LiteralPath $outputPath -PathType Leaf)) "Valid public configuration did not produce an environment file."
    $configuredValues = Read-EnvValues $outputPath
    $expectedConfiguration = @{
      PUBLIC_DOMAIN = "assist.example.net"
      PUBLIC_BASE_URL = "https://assist.example.net"
      TURN_REALM = "assist.example.net"
      TURN_EXTERNAL_IP = "8.8.4.4"
      TURN_URLS = "turn:assist.example.net:3478?transport=udp,turn:assist.example.net:3478?transport=tcp"
    }
    foreach ($name in $expectedConfiguration.Keys) {
      Assert-EnvFixture ([string]$configuredValues[$name] -ceq $expectedConfiguration[$name]) "Configured initialization did not synchronize $name."
    }
    Write-Host "PASS configured initialization normalizes DNS and synchronizes HTTPS and TURN settings"

    $configuredSecrets = @()
    foreach ($name in @("POSTGRES_PASSWORD", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_PASSWORD", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET")) {
      $secretValue = Get-UniqueEnvValue $configuredValues $name
      Assert-EnvFixture ($secretValue -cmatch '^[0-9a-f]{64}$') "Configured initialization did not generate a 32-byte secret for $name."
      Assert-EnvFixture (!$configured.Stdout.Contains($secretValue) -and !$configured.Stderr.Contains($secretValue)) "Configured initialization exposed a generated secret."
      $configuredSecrets += $secretValue
    }
    Assert-EnvFixture (@($configuredSecrets | Select-Object -Unique).Count -eq 6) "Configured initialization reused generated credentials."
    Write-Host "PASS configured initialization preserves distinct random credentials without exposing them"

    $sentinel = "preserve-configured-existing-output"
    [System.IO.File]::WriteAllText($existingPath, $sentinel, [System.Text.UTF8Encoding]::new($false))
    $existingAttempt = Invoke-Initializer $templatePath $existingPath -Configuration $configuration
    Assert-EnvFixture ($existingAttempt.ExitCode -ne 0 -and [System.IO.File]::ReadAllText($existingPath) -ceq $sentinel) "Configured initialization changed an existing output file."
    Write-Host "PASS configured initialization refuses and preserves existing output"

    $invalidConfigurations = @(
      @{ Name = "domain without address"; Values = @{ PublicDomain = "assist.example.net" } },
      @{ Name = "address without domain"; Values = @{ TurnExternalIp = "8.8.4.4" } },
      @{ Name = "empty domain"; Values = @{ PublicDomain = ""; TurnExternalIp = "8.8.4.4" } },
      @{ Name = "empty address"; Values = @{ PublicDomain = "assist.example.net"; TurnExternalIp = "" } },
      @{ Name = "domain URL"; Values = @{ PublicDomain = "https://assist.example.net"; TurnExternalIp = "8.8.4.4" } },
      @{ Name = "domain with port"; Values = @{ PublicDomain = "assist.example.net:443"; TurnExternalIp = "8.8.4.4" } },
      @{ Name = "domain newline injection"; Values = @{ PublicDomain = "assist.example.net`nTURN_SECRET=injected"; TurnExternalIp = "8.8.4.4" } },
      @{ Name = "IPv4 domain"; Values = @{ PublicDomain = "8.8.4.4"; TurnExternalIp = "8.8.4.4" } },
      @{ Name = "non-IPv4 address"; Values = @{ PublicDomain = "assist.example.net"; TurnExternalIp = "not-an-ipv4" } },
      @{ Name = "IPv6 address"; Values = @{ PublicDomain = "assist.example.net"; TurnExternalIp = "2001:db8::1" } },
      @{ Name = "private IPv4 address"; Values = @{ PublicDomain = "assist.example.net"; TurnExternalIp = "192.168.1.20" } }
    )
    $invalidIndex = 0
    foreach ($case in $invalidConfigurations) {
      $invalidPath = Join-Path $fixtureRoot ("env.invalid-config-" + $invalidIndex++)
      $attempt = Invoke-Initializer $templatePath $invalidPath -Configuration $case.Values
      Assert-EnvFixture ($attempt.ExitCode -ne 0 -and !(Test-Path -LiteralPath $invalidPath)) "Invalid configuration '$($case.Name)' was accepted or left an output file."
      Write-Host "PASS $($case.Name) is rejected without output"
    }
    return
  }

  $templateValues = Read-EnvValues $templatePath
  $generated = Invoke-Initializer $templatePath $outputPath
  Assert-EnvFixture ($generated.ExitCode -eq 0 -and (Test-Path -LiteralPath $outputPath -PathType Leaf)) "A valid template did not produce a new env file successfully."
  if (![System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([System.Runtime.InteropServices.OSPlatform]::Windows)) {
    $outputMode = [int][System.IO.File]::GetUnixFileMode($outputPath)
    Assert-EnvFixture ($outputMode -eq 384) ("The generated env file mode was {0}, expected 0600 (user read/write only)." -f [Convert]::ToString($outputMode, 8))
    Write-Host "PASS generated Unix env file mode is 0600"
  } else {
    $userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $parentSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-11")
    New-Item -ItemType Directory -Path $aclParentDirectory | Out-Null
    $parentSecurity = [System.Security.AccessControl.DirectorySecurity]::new()
    $parentSecurity.SetAccessRuleProtection($true, $false)
    $parentSecurity.SetOwner($userSid)
    $parentSecurity.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $userSid,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit,
      [System.Security.AccessControl.PropagationFlags]::None,
      [System.Security.AccessControl.AccessControlType]::Allow
    ))
    $parentSecurity.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $parentSid,
      [System.Security.AccessControl.FileSystemRights]::ReadAndExecute,
      [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit,
      [System.Security.AccessControl.PropagationFlags]::None,
      [System.Security.AccessControl.AccessControlType]::Allow
    ))
    Set-Acl -LiteralPath $aclParentDirectory -AclObject $parentSecurity

    $aclGenerated = Invoke-Initializer $templatePath $aclOutputPath
    $aclGenerationDiagnostics = Get-SafeInitializerText ([string]::Join(" ", @([string]$aclGenerated.Stdout, [string]$aclGenerated.Stderr)))
    $aclGenerationMessage = "A Windows env file could not be generated in a directory with a broad inherited read ACE (exit=$($aclGenerated.ExitCode); parent=$($aclGenerated.ParentEdition) $($aclGenerated.ParentVersion); child=$($aclGenerated.ShellName); output=$aclGenerationDiagnostics)."
    Assert-EnvFixture ($aclGenerated.ExitCode -eq 0 -and (Test-Path -LiteralPath $aclOutputPath -PathType Leaf)) $aclGenerationMessage
    $outputSecurity = Get-Acl -LiteralPath $aclOutputPath
    $outputRules = @($outputSecurity.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    Assert-EnvFixture ($outputSecurity.AreAccessRulesProtected) "The generated Windows env ACL still inherits permissions from its parent directory."
    $outputOwnerSid = $outputSecurity.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    $foreignRuleCount = @($outputRules | Where-Object { $_.IdentityReference.Value -cne $userSid.Value }).Count
    $inheritedRuleCount = @($outputRules | Where-Object IsInherited).Count
    $denyRuleCount = @($outputRules | Where-Object { $_.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow }).Count
    $aclSummary = "protected=$($outputSecurity.AreAccessRulesProtected); ownerMatchesCurrentUser=$($outputOwnerSid -ceq $userSid.Value); ruleCount=$($outputRules.Count); foreignSidRuleCount=$foreignRuleCount; inheritedRuleCount=$inheritedRuleCount; nonAllowRuleCount=$denyRuleCount"
    Assert-EnvFixture (Test-PrivateEnvFileAcl -AreAccessRulesProtected $outputSecurity.AreAccessRulesProtected -OwnerSid $outputOwnerSid -CurrentUserSid $userSid.Value -AccessRules $outputRules) "The generated Windows env ACL does not grant only the current user the required read/write access ($aclSummary)."
    $aclGeneratedValues = Read-EnvValues $aclOutputPath
    foreach ($secretName in @("POSTGRES_PASSWORD", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_PASSWORD", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET")) {
      $secretValue = Get-UniqueEnvValue $aclGeneratedValues $secretName
      Assert-EnvFixture (!$aclGenerated.Stdout.Contains($secretValue) -and !$aclGenerated.Stderr.Contains($secretValue)) "Windows ACL setup output exposed a generated secret."
    }
    Write-Host "PASS Windows env file disables broad parent ACL inheritance and grants only the current user access"

    $verificationSource = [System.IO.File]::ReadAllText($sourceScript)
    $verificationNeedle = 'if (!$aclIsPrivate) { throw "The created environment file did not receive the expected user-only access rules." }'
    if ([regex]::Matches($verificationSource, [regex]::Escape($verificationNeedle)).Count -ne 1) {
      throw "Could not isolate the ACL verification failure path for its cleanup fixture."
    }
    $verificationThrow = 'if ($true) { $diagnosticLines = @("The created environment file did not receive the expected user-only access rules.", "POSTGRES_PASSWORD=fixture-password-do-not-print", "DATABASE_URL=postgres://fixture:fixture-password@postgres/fixture-db", "JWT_SECRET=" + ("a" * 64)); throw [System.IO.InvalidDataException]::new(($diagnosticLines -join [Environment]::NewLine)) }'
    $verificationSource = $verificationSource.Replace($verificationNeedle, $verificationThrow)
    [System.IO.File]::WriteAllText($verificationFailureScript, $verificationSource, [System.Text.UTF8Encoding]::new($false))
    $verificationFailurePath = Join-Path $aclParentDirectory "env.verification-failure"
    $verificationFailure = Invoke-Initializer $templatePath $verificationFailurePath $verificationFailureScript
    Assert-EnvFixture ($verificationFailure.ExitCode -ne 0) "A simulated Windows ACL verification failure was not rejected."
    Assert-EnvFixture (!(Test-Path -LiteralPath $verificationFailurePath)) "A Windows ACL verification failure left the newly created empty output file behind."
    foreach ($secretName in @("POSTGRES_PASSWORD", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_PASSWORD", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET")) {
      if ($templateValues.ContainsKey($secretName)) {
        Assert-EnvFixture (!$verificationFailure.Stdout.Contains([string]$templateValues[$secretName]) -and !$verificationFailure.Stderr.Contains([string]$templateValues[$secretName])) "ACL verification diagnostics exposed a template credential value."
      }
    }
    Assert-EnvFixture ($verificationFailure.Stderr -match 'Initializer invocation failed \(category=\w+; type=RuntimeException; code=0x[0-9A-F]{8}\)\. message=Environment file could not be created\. Check the output path and permissions\.') "A failed initializer did not expose its safe fallback failure message."
    foreach ($sentinel in @("fixture-password-do-not-print", "fixture:fixture-password@postgres/fixture-db", ("a" * 64))) {
      Assert-EnvFixture (!$verificationFailure.Stdout.Contains($sentinel) -and !$verificationFailure.Stderr.Contains($sentinel)) "Initializer failure diagnostics exposed a sensitive fixture value."
    }
    Write-Host "PASS simulated ACL verification failure deletes the newly created file before any environment contents are written"
    $diagnosticFailureScript = Join-Path $fixtureRoot "env.diagnostic-failure.ps1"
    $diagnosticFailureSource = @'
param([string]$TemplateFile, [string]$OutputFile, [string]$PublicDomain, [string]$TurnExternalIp)
$diagnosticLines = @(
  "The created environment file did not receive the expected user-only access rules."
  "POSTGRES_PASSWORD=synthetic-password-do-not-print"
  "DATABASE_URL=postgres://fixture:synthetic-password@postgres/fixture-db"
  "JWT_SECRET=" + ("a" * 64)
  "connection URI: postgres://fixture:synthetic-password@postgres/fixture-db"
)
throw [System.IO.InvalidDataException]::new(($diagnosticLines -join [Environment]::NewLine))
'@
    [System.IO.File]::WriteAllText($diagnosticFailureScript, $diagnosticFailureSource, [System.Text.UTF8Encoding]::new($false))
    $diagnosticFailurePath = Join-Path $fixtureRoot "env.diagnostic-output"
    $diagnosticFailure = Invoke-Initializer $templatePath $diagnosticFailurePath $diagnosticFailureScript
    Assert-EnvFixture ($diagnosticFailure.ExitCode -ne 0 -and !(Test-Path -LiteralPath $diagnosticFailurePath)) "A synthetic child failure was accepted or created an output file."
    $expectedDiagnostic = "message=The created environment file did not receive the expected user-only access rules. <redacted-environment-setting> <redacted-environment-setting> <redacted-environment-setting> connection URI: <redacted-database-url>"
    Assert-EnvFixture ($diagnosticFailure.Stderr.Contains($expectedDiagnostic)) "Synthetic child diagnostics did not preserve the safe message with the expected redaction markers."
    foreach ($sentinel in @("synthetic-password-do-not-print", "fixture:synthetic-password@postgres/fixture-db", ("a" * 64))) {
      Assert-EnvFixture (!$diagnosticFailure.Stdout.Contains($sentinel) -and !$diagnosticFailure.Stderr.Contains($sentinel)) "Synthetic child diagnostics exposed a sensitive fixture value."
    }
    Write-Host "PASS synthetic child diagnostics retain safe context and redact secret settings and URLs"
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
} catch {
  $message = $_.Exception.Message
  if ($null -ne $lastInitializerResult) {
    $details = @("isolated initializer exit code: $($lastInitializerResult.ExitCode)")
    $details += "parent_powershell edition=$($lastInitializerResult.ParentEdition); version=$($lastInitializerResult.ParentVersion); shell=$($lastInitializerResult.ShellName)"
    $safeStdout = Get-SafeInitializerText ([string]$lastInitializerResult.Stdout)
    $safeStderr = Get-SafeInitializerText ([string]$lastInitializerResult.Stderr)
    if ($safeStdout.Trim()) { $details += "isolated initializer stdout: $($safeStdout.Trim())" }
    if ($safeStderr.Trim()) { $details += "isolated initializer stderr: $($safeStderr.Trim())" }
    throw ($message + " (" + ($details -join "; ") + ")")
  }
  throw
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
