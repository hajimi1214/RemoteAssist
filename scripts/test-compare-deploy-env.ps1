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
  $output = @()
  try {
    $output = @(& $fixtureScript @Parameters *>&1)
  } catch {
    $failure = $_
  }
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
