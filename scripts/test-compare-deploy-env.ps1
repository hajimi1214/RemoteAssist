param([switch]$FailOnDriftOnly, [switch]$JsonOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "compare-deploy-env.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The deployment env comparison entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-compare-deploy-env-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureTenants = Join-Path $fixtureRoot "tenants\staging"
$fixtureScript = Join-Path $fixtureScripts "compare-deploy-env.ps1"
$defaultEnv = Join-Path $fixtureDeploy ".env"
$defaultTemplate = Join-Path $fixtureDeploy ".env.example"
$customEnv = Join-Path $fixtureTenants "staging.env"
$customTemplate = Join-Path $fixtureTenants "template.env"
$secret = "synthetic-env-value-must-not-appear"
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$script:dockerWasCalled = $false

function Assert-EnvCompareFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Invoke-EnvCompareFixture([hashtable]$Parameters = @{}) {
  $failure = $null
  $capturedOutput = New-Object System.Collections.ArrayList
  try {
    & $fixtureScript @Parameters *>&1 | ForEach-Object {
      [void]$capturedOutput.Add($_)
    }
  } catch {
    $failure = $_
  }
  $output = @($capturedOutput.ToArray())
  $transcript = [string]::Join("`n", [string[]]$output)
  if ($failure) { $transcript += "`n" + $failure.Exception.Message }
  return @{ Failure = $failure; Output = $output; Transcript = $transcript }
}

function Get-EnvCompareSnapshot([string[]]$Paths) {
  return @($Paths | ForEach-Object {
    if (Test-Path -LiteralPath $_ -PathType Leaf) {
      "{0}|{1}" -f $_, (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash
    } else {
      "{0}|MISSING" -f $_
    }
  })
}

function Invoke-JsonEnvCompareFixture([hashtable]$Parameters, [string]$LockedPath = "") {
  $paths = @([string]$Parameters.EnvFile, [string]$Parameters.TemplateFile)
  $before = @(Get-EnvCompareSnapshot $paths)
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = Join-Path $PSHOME $shellName
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$jsonHarnessPath`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["REMOTEASSIST_ENV_JSON_SCRIPT"] = $fixtureScript
  $startInfo.EnvironmentVariables["REMOTEASSIST_ENV_JSON_ENV"] = [string]$Parameters.EnvFile
  $startInfo.EnvironmentVariables["REMOTEASSIST_ENV_JSON_TEMPLATE"] = [string]$Parameters.TemplateFile
  $startInfo.EnvironmentVariables["REMOTEASSIST_ENV_JSON_STRICT"] = [string][bool]$Parameters.FailOnDrift
  $startInfo.EnvironmentVariables["REMOTEASSIST_ENV_JSON_DOCKER_LOG"] = $jsonDockerLog
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $fileLock = $null
  try {
    if ($LockedPath) { $fileLock = [System.IO.File]::Open($LockedPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None) }
    if (!$process.Start()) { throw "Could not start the env comparison JSON fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit(10000)) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
      throw "The env comparison JSON fixture did not finish within ten seconds."
    }
    $result = @{
      ExitCode = $process.ExitCode
      Stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
      Stderr = $stderrTask.GetAwaiter().GetResult().Trim()
    }
  } finally {
    if ($fileLock) { $fileLock.Dispose() }
    $process.Dispose()
  }
  $after = @(Get-EnvCompareSnapshot $paths)
  Assert-EnvCompareFixture (($before -join "`n") -ceq ($after -join "`n")) "JSON comparison modified an input file."
  Assert-EnvCompareFixture (!(Test-Path -LiteralPath $jsonDockerLog)) "JSON comparison called Docker."
  Assert-EnvCompareFixture ([string]::IsNullOrWhiteSpace($result.Stderr)) "JSON comparison emitted an exception or stderr instead of one JSON document."
  Assert-EnvCompareFixture ($result.Stdout -notmatch 'synthetic-json-private-value' -and !$result.Stdout.Contains($fixtureRoot)) "JSON comparison exposed an env value or source path."
  Assert-EnvCompareFixture (@($result.Stdout -split "`r?`n").Count -eq 1) "JSON comparison emitted more than one output record."
  $document = ConvertFrom-Json -InputObject $result.Stdout -ErrorAction Stop
  $fields = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  Assert-EnvCompareFixture (($fields -join ",") -ceq "duplicateLocalKeys,duplicateTemplateKeys,error,localOnlyKeys,status,templateOnlyKeys") "JSON comparison returned unexpected fields."
  foreach ($name in @("templateOnlyKeys", "localOnlyKeys", "duplicateLocalKeys", "duplicateTemplateKeys")) {
    Assert-EnvCompareFixture ($document.$name -is [array]) "JSON field '$name' must always be an array."
  }
  $result.Document = $document
  return $result
}

function global:docker {
  $script:dockerWasCalled = $true
  throw "Docker must not be called by the env-key comparison helper."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy, $fixtureTenants -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript

  $templateLines = @(
    "SHARED_KEY=$secret",
    "TEMPLATE_ONLY_KEY=template-secret-value",
    "CaseSensitiveKey=template-case-value",
    "DUPLICATE_KEY=template-duplicate-value",
    "# ignored comment",
    ""
  )
  $localLines = @(
    "SHARED_KEY=local-secret-value",
    "LOCAL_ONLY_KEY=local-private-value",
    "casesensitivekey=local-case-value",
    "DUPLICATE_KEY=first-duplicate-value",
    "DUPLICATE_KEY=second-duplicate-value",
    "# ignored comment",
    ""
  )
  [System.IO.File]::WriteAllLines($defaultTemplate, $templateLines, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($defaultEnv, $localLines, [System.Text.UTF8Encoding]::new($false))

  if ($JsonOnly) {
    $jsonHarnessPath = Join-Path $fixtureScripts "invoke-json-case.ps1"
    $jsonDockerLog = Join-Path $fixtureRoot "docker-calls.log"
    $jsonHarness = @'
$ErrorActionPreference = "Stop"
$global:LASTEXITCODE = 0
function global:docker {
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_ENV_JSON_DOCKER_LOG, "called")
  throw "Docker must not be called by env comparison."
}
$parameters = @{ Json = $true; EnvFile = $env:REMOTEASSIST_ENV_JSON_ENV; TemplateFile = $env:REMOTEASSIST_ENV_JSON_TEMPLATE }
if ($env:REMOTEASSIST_ENV_JSON_STRICT -ceq "True") { $parameters.FailOnDrift = $true }
& $env:REMOTEASSIST_ENV_JSON_SCRIPT @parameters
exit $LASTEXITCODE
'@
    [System.IO.File]::WriteAllText($jsonHarnessPath, $jsonHarness, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllLines($customTemplate, @("B_KEY=synthetic-json-private-value-template", "A_KEY=synthetic-json-private-value-template"), [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllLines($customEnv, @("A_KEY=synthetic-json-private-value-local", "B_KEY=synthetic-json-private-value-local"), [System.Text.UTF8Encoding]::new($false))
    $inSyncJson = Invoke-JsonEnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate; FailOnDrift = $true }
    Assert-EnvCompareFixture ($inSyncJson.ExitCode -eq 0 -and $inSyncJson.Document.status -ceq "IN_SYNC" -and $null -eq $inSyncJson.Document.error) "Matching JSON key sets did not report successful IN_SYNC."
    foreach ($name in @("templateOnlyKeys", "localOnlyKeys", "duplicateLocalKeys", "duplicateTemplateKeys")) {
      Assert-EnvCompareFixture ($inSyncJson.Document.$name.Count -eq 0) "IN_SYNC JSON field '$name' was not empty."
    }
    Write-Host "PASS JSON matching keys emit one IN_SYNC document with empty arrays and no side effects"

    [System.IO.File]::WriteAllLines($customTemplate, @("Z_TEMPLATE=synthetic-json-private-value", "A_TEMPLATE=synthetic-json-private-value", "SHARED=synthetic-json-private-value", "Z_DUP_TEMPLATE=synthetic-json-private-value", "Z_DUP_TEMPLATE=synthetic-json-private-value", "A_DUP_TEMPLATE=synthetic-json-private-value", "A_DUP_TEMPLATE=synthetic-json-private-value", "Z_DUP_LOCAL=synthetic-json-private-value", "A_DUP_LOCAL=synthetic-json-private-value"), [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllLines($customEnv, @("Z_LOCAL=synthetic-json-private-value", "A_LOCAL=synthetic-json-private-value", "SHARED=synthetic-json-private-value", "Z_DUP_LOCAL=synthetic-json-private-value", "Z_DUP_LOCAL=synthetic-json-private-value", "A_DUP_LOCAL=synthetic-json-private-value", "A_DUP_LOCAL=synthetic-json-private-value", "Z_DUP_TEMPLATE=synthetic-json-private-value", "A_DUP_TEMPLATE=synthetic-json-private-value"), [System.Text.UTF8Encoding]::new($false))
    foreach ($strict in @($false, $true)) {
      $driftJson = Invoke-JsonEnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate; FailOnDrift = $strict }
      $expectedExit = if ($strict) { 1 } else { 0 }
      Assert-EnvCompareFixture ($driftJson.ExitCode -eq $expectedExit -and $driftJson.Document.status -ceq "DRIFT" -and $driftJson.Document.error -ceq "env_key_drift") "JSON drift status or FailOnDrift exit semantics were incorrect (strict=$strict)."
      foreach ($expected in @(
        @{ Name = "templateOnlyKeys"; Keys = "A_TEMPLATE,Z_TEMPLATE" },
        @{ Name = "localOnlyKeys"; Keys = "A_LOCAL,Z_LOCAL" },
        @{ Name = "duplicateLocalKeys"; Keys = "A_DUP_LOCAL,Z_DUP_LOCAL" },
        @{ Name = "duplicateTemplateKeys"; Keys = "A_DUP_TEMPLATE,Z_DUP_TEMPLATE" }
      )) {
        Assert-EnvCompareFixture (($driftJson.Document.($expected.Name) -join ",") -ceq $expected.Keys) "JSON drift array '$($expected.Name)' omitted, misclassified or failed to sort keys."
      }
      Write-Host "PASS JSON drift reports all four sorted key arrays before the expected exit (strict=$strict)"
    }

    foreach ($errorCase in @(
      @{ Name = "missing env"; Env = (Join-Path $fixtureRoot "missing.env"); Template = $customTemplate; Locked = ""; Code = "env_file_not_found" },
      @{ Name = "missing template"; Env = $customEnv; Template = (Join-Path $fixtureRoot "missing-template.env"); Locked = ""; Code = "template_file_not_found" },
      @{ Name = "file-share-locked env"; Env = $customEnv; Template = $customTemplate; Locked = $customEnv; Code = "env_file_unreadable" },
      @{ Name = "file-share-locked template"; Env = $customEnv; Template = $customTemplate; Locked = $customTemplate; Code = "template_file_unreadable" }
    )) {
      $errorJson = Invoke-JsonEnvCompareFixture @{ EnvFile = $errorCase.Env; TemplateFile = $errorCase.Template } $errorCase.Locked
      Assert-EnvCompareFixture ($errorJson.ExitCode -ne 0 -and $errorJson.Document.status -ceq "ERROR" -and $errorJson.Document.error -ceq $errorCase.Code) "JSON $($errorCase.Name) did not return its fixed error and nonzero exit."
      foreach ($name in @("templateOnlyKeys", "localOnlyKeys", "duplicateLocalKeys", "duplicateTemplateKeys")) {
        Assert-EnvCompareFixture ($errorJson.Document.$name.Count -eq 0) "JSON $($errorCase.Name) included partial key differences."
      }
      Write-Host "PASS JSON $($errorCase.Name) returns $($errorCase.Code) without values, paths or Docker calls"
    }
    return
  }

  $before = @(Get-EnvCompareSnapshot @($defaultEnv, $defaultTemplate))
  $comparison = Invoke-EnvCompareFixture
  Assert-EnvCompareFixture ($null -eq $comparison.Failure) "Default env-key comparison failed unexpectedly: $($comparison.Failure.Exception.Message)"
  foreach ($key in @("TEMPLATE_ONLY_KEY", "LOCAL_ONLY_KEY", "CaseSensitiveKey", "casesensitivekey", "DUPLICATE_KEY")) {
    Assert-EnvCompareFixture ($comparison.Transcript.Contains($key)) "The comparison output omitted expected key '$key'."
  }
  Assert-EnvCompareFixture ($comparison.Transcript -match "(?i)duplicate") "The output did not identify a duplicated local key."
  Assert-EnvCompareFixture (!$comparison.Transcript.Contains($secret) -and
    !$comparison.Transcript.Contains("template-secret-value") -and
    !$comparison.Transcript.Contains("local-secret-value") -and
    !$comparison.Transcript.Contains("first-duplicate-value") -and
    !$comparison.Transcript.Contains("second-duplicate-value")) "The comparison output exposed an env value."
  $after = @(Get-EnvCompareSnapshot @($defaultEnv, $defaultTemplate))
  Assert-EnvCompareFixture (($before -join "`n") -ceq ($after -join "`n")) "The comparison modified an env file."
  Assert-EnvCompareFixture (!$script:dockerWasCalled) "The comparison called Docker."
  Write-Host "PASS default paths report template-only, local-only, duplicate, and case-sensitive key differences without exposing or changing values"

  [System.IO.File]::WriteAllLines($customTemplate, @("CUSTOM_SHARED=template-private", "CUSTOM_NEW=template-private"), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($customEnv, @("CUSTOM_SHARED=local-private", "CUSTOM_OLD=local-private"), [System.Text.UTF8Encoding]::new($false))
  $customBefore = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  $customResult = Invoke-EnvCompareFixture @{
    EnvFile = "tenants\staging\staging.env"
    TemplateFile = "tenants\staging\template.env"
  }
  Assert-EnvCompareFixture ($null -eq $customResult.Failure) "Custom relative paths failed unexpectedly: $($customResult.Failure.Exception.Message)"
  Assert-EnvCompareFixture ($customResult.Transcript.Contains("CUSTOM_NEW") -and $customResult.Transcript.Contains("CUSTOM_OLD")) "Custom relative paths were not compared."
  $customAfter = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  Assert-EnvCompareFixture (($customBefore -join "`n") -ceq ($customAfter -join "`n")) "The custom-path comparison modified an env file."
  Assert-EnvCompareFixture (!$customResult.Transcript.Contains("template-private") -and !$customResult.Transcript.Contains("local-private")) "Custom-path comparison exposed an env value."
  Assert-EnvCompareFixture (!$script:dockerWasCalled) "The custom-path comparison called Docker."
  Write-Host "PASS custom repository-relative paths compare key names only and leave source files unchanged"

  [System.IO.File]::WriteAllLines($customTemplate, @("ONLY_KEY=template-value", "COMMON_KEY=template-value"), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($customEnv, @("COMMON_KEY=local-value", "ONLY_KEY=local-value"), [System.Text.UTF8Encoding]::new($false))
  $inSync = Invoke-EnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate }
  Assert-EnvCompareFixture ($null -eq $inSync.Failure) "Absolute in-sync paths failed unexpectedly."
  Assert-EnvCompareFixture ($inSync.Transcript -match "(?i)in sync|no differences|match") "Matching key sets were not reported as in sync."
  Assert-EnvCompareFixture (!$inSync.Transcript.Contains("template-value") -and !$inSync.Transcript.Contains("local-value")) "In-sync output exposed env values."
  Write-Host "PASS absolute paths with matching key sets report in-sync without exposing values"

  $driftValues = @("template-secret-value", "template-case-value", "local-value", "local-private-value")
  [System.IO.File]::WriteAllLines($customTemplate, @(
    "COMMON_KEY=$($driftValues[0])",
    "TEMPLATE_ONLY_KEY=$($driftValues[1])"
  ), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($customEnv, @(
    "COMMON_KEY=$($driftValues[2])",
    "LOCAL_ONLY_KEY=$($driftValues[3])"
  ), [System.Text.UTF8Encoding]::new($false))
  $driftBefore = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  $defaultDrift = Invoke-EnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate }
  Assert-EnvCompareFixture ($null -eq $defaultDrift.Failure) "Default mode must continue reporting key drift without failing."
  Assert-EnvCompareFixture ($defaultDrift.Transcript.Contains("TEMPLATE_ONLY_KEY") -and $defaultDrift.Transcript.Contains("LOCAL_ONLY_KEY")) "Default mode omitted drift key names."
  $driftFailure = Invoke-EnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate; FailOnDrift = $true }
  Assert-EnvCompareFixture ($null -ne $driftFailure.Failure) "-FailOnDrift accepted template-only and local-only keys."
  Assert-EnvCompareFixture ($driftFailure.Transcript.Contains("TEMPLATE_ONLY_KEY") -and $driftFailure.Transcript.Contains("LOCAL_ONLY_KEY")) "-FailOnDrift failure did not report the drifting key names."
  Assert-EnvCompareFixture ($driftFailure.Transcript -notmatch "=") "Key drift output contained assignment data instead of key names only."
  foreach ($value in $driftValues) {
    Assert-EnvCompareFixture (!$defaultDrift.Transcript.Contains($value) -and !$driftFailure.Transcript.Contains($value)) "Key drift output exposed an env value."
  }
  $driftAfter = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  Assert-EnvCompareFixture (($driftBefore -join "`n") -ceq ($driftAfter -join "`n")) "Key drift comparison modified an env file."
  Write-Host "PASS -FailOnDrift rejects missing/extra keys while default mode stays report-only and values stay hidden"

  [System.IO.File]::WriteAllLines($customTemplate, @(
    "COMMON_KEY={{SECRET_lqkcnpja}}",
    "DUPLICATE_KEY={{SECRET_v9sj6yhg}}",
    "DUPLICATE_KEY=template-secret-value"
  ), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($customEnv, @(
    "COMMON_KEY={{SECRET_1q8mkg3f}}",
    "DUPLICATE_KEY={{SECRET_4cvq9w3d}}"
  ), [System.Text.UTF8Encoding]::new($false))
  $templateDuplicateBefore = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  $templateDuplicate = Invoke-EnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate; FailOnDrift = $true }
  Assert-EnvCompareFixture ($null -ne $templateDuplicate.Failure) "-FailOnDrift accepted a duplicate key in the template."
  Assert-EnvCompareFixture ($templateDuplicate.Transcript.Contains("DUPLICATE_KEY") -and $templateDuplicate.Transcript -match "(?i)duplicate") "Template duplicate output omitted its key name or duplicate classification."
  Assert-EnvCompareFixture ($templateDuplicate.Transcript -notmatch "=") "Template duplicate output contained assignment data instead of key names only."
  foreach ($value in @("{{SECRET_lqkcnpja}}", "{{SECRET_v9sj6yhg}}", "template-secret-value", "{{SECRET_1q8mkg3f}}", "{{SECRET_4cvq9w3d}}")) {
    Assert-EnvCompareFixture (!$templateDuplicate.Transcript.Contains($value)) "Template duplicate output exposed an env value."
  }
  $templateDuplicateAfter = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  Assert-EnvCompareFixture (($templateDuplicateBefore -join "`n") -ceq ($templateDuplicateAfter -join "`n")) "Template duplicate comparison modified an env file."
  Write-Host "PASS -FailOnDrift rejects duplicate template keys and reports names only"

  [System.IO.File]::WriteAllLines($customTemplate, @(
    "COMMON_KEY=template-secret-value",
    "DUPLICATE_KEY=template-case-value"
  ), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($customEnv, @(
    "COMMON_KEY=local-value",
    "DUPLICATE_KEY={{SECRET_1q8mkg3f}}",
    "DUPLICATE_KEY={{SECRET_4cvq9w3d}}"
  ), [System.Text.UTF8Encoding]::new($false))
  $localDuplicateBefore = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  $localDuplicate = Invoke-EnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate; FailOnDrift = $true }
  Assert-EnvCompareFixture ($null -ne $localDuplicate.Failure) "-FailOnDrift accepted a duplicate key in the deployment env."
  Assert-EnvCompareFixture ($localDuplicate.Transcript.Contains("DUPLICATE_KEY") -and $localDuplicate.Transcript -match "(?i)duplicate") "Deployment env duplicate output omitted its key name or duplicate classification."
  Assert-EnvCompareFixture ($localDuplicate.Transcript -notmatch "=") "Deployment env duplicate output contained assignment data instead of key names only."
  foreach ($value in @("template-secret-value", "template-case-value", "local-value", "{{SECRET_1q8mkg3f}}", "{{SECRET_4cvq9w3d}}")) {
    Assert-EnvCompareFixture (!$localDuplicate.Transcript.Contains($value)) "Deployment env duplicate output exposed an env value."
  }
  $localDuplicateAfter = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  Assert-EnvCompareFixture (($localDuplicateBefore -join "`n") -ceq ($localDuplicateAfter -join "`n")) "Deployment env duplicate comparison modified an env file."
  Write-Host "PASS -FailOnDrift rejects duplicate deployment env keys and reports names only"

  [System.IO.File]::WriteAllLines($customTemplate, @("COMMON_KEY=template-secret-value", "ONLY_KEY=template-case-value"), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllLines($customEnv, @("COMMON_KEY=local-value", "ONLY_KEY=local-private-value"), [System.Text.UTF8Encoding]::new($false))
  $cleanBefore = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  $clean = Invoke-EnvCompareFixture @{ EnvFile = $customEnv; TemplateFile = $customTemplate; FailOnDrift = $true }
  Assert-EnvCompareFixture ($null -eq $clean.Failure) "-FailOnDrift rejected a matching set of unique key names."
  Assert-EnvCompareFixture ($clean.Transcript -match "(?i)in sync") "Matching unique keys were not reported as in sync."
  Assert-EnvCompareFixture ($clean.Transcript -notmatch "=") "In-sync output contained assignment data instead of key names only."
  foreach ($value in @("template-secret-value", "template-case-value", "local-value", "local-private-value")) {
    Assert-EnvCompareFixture (!$clean.Transcript.Contains($value)) "In-sync output exposed an env value."
  }
  $cleanAfter = @(Get-EnvCompareSnapshot @($customEnv, $customTemplate))
  Assert-EnvCompareFixture (($cleanBefore -join "`n") -ceq ($cleanAfter -join "`n")) "In-sync comparison modified an env file."
  Assert-EnvCompareFixture (!$script:dockerWasCalled) "An env-key comparison called Docker."
  Write-Host "PASS -FailOnDrift accepts matching unique key sets without modifying files or calling Docker"
  if ($FailOnDriftOnly) { return }

  foreach ($missing in @(
    @{ Name = "env"; Parameters = @{ EnvFile = (Join-Path $fixtureRoot "missing.env") } },
    @{ Name = "template"; Parameters = @{ TemplateFile = (Join-Path $fixtureRoot "missing-template.env") } }
  )) {
    $missingResult = Invoke-EnvCompareFixture $missing.Parameters
    Assert-EnvCompareFixture ($null -ne $missingResult.Failure) "A missing $($missing.Name) file was accepted."
    Assert-EnvCompareFixture (!$missingResult.Transcript.Contains($secret) -and !$missingResult.Transcript.Contains("private")) "Missing-file output exposed an env value."
  }
  Assert-EnvCompareFixture (!$script:dockerWasCalled) "A missing-file case called Docker."
  Write-Host "PASS missing env/template paths fail closed without Docker"
} finally {
  if ($oldDockerFunction) {
    Set-Item -LiteralPath Function:\docker -Value $oldDockerFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\docker -ErrorAction SilentlyContinue
  }
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-compare-deploy-env-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
