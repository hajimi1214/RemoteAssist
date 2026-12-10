$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "status-self-hosted.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The self-hosted status entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-status-self-hosted-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureScript = Join-Path $fixtureScripts "status-self-hosted.ps1"
$verifyFixture = Join-Path $fixtureScripts "verify-deploy-config.ps1"
$logPath = Join-Path $fixtureRoot "calls.jsonl"
$secret = "SYNTHETIC_STATUS_SECRET_9f73c1"
$environmentNames = @(
  "REMOTEASSIST_STATUS_SELF_HOSTED_LOG",
  "REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON",
  "REMOTEASSIST_STATUS_SELF_HOSTED_SECRET",
  "REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_SCRIPT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_ARGUMENT",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_STATUS",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_BODY",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_FAILURE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL",
  "REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HANDLER_SOURCE",
  "REMOTEASSIST_STATUS_SELF_HOSTED_JSON"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$oldDockerFunction = Get-Item Function:\docker -ErrorAction SilentlyContinue
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-StatusFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-StatusFixtureCalls([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { $_ } | ForEach-Object {
    if ($_ -like "health-mock:*") {
      $fields = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_.Substring("health-mock:".Length)))).Split([char]9)
      [pscustomobject]@{
        kind = "health"
        method = $fields[0]
        uri = $fields[1]
        allowAutoRedirect = [bool]::Parse($fields[2])
        useDefaultCredentials = [bool]::Parse($fields[3])
        credentialsNull = [bool]::Parse($fields[4])
        authorizationPresent = [bool]::Parse($fields[5])
      }
    } else {
      ConvertFrom-Json -InputObject $_ -ErrorAction Stop
    }
  })
}

function Get-StatusFixtureTranscript($Result) {
  $failure = if ($null -ne $Result.Failure) { $Result.Failure.Exception.Message } else { "" }
  return [string]::Join("`n", [string[]]$Result.Output) + "`n" + $failure
}

function Read-StatusFixtureJson($Result, [string]$CaseName) {
  try {
    return ConvertFrom-Json -InputObject $Result.Stdout -ErrorAction Stop
  } catch {
    throw "$CaseName did not emit a single parseable JSON document. stdout=$($Result.Stdout) stderr=$($Result.Stderr)"
  }
}

function Invoke-StatusFixture(
  [int]$VerifyExit = 0,
  [int]$EngineExit = 0,
  [int]$ComposeExit = 0,
  [string]$ComposeJson = "[]",
  [hashtable]$Parameters = @{}
) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT = [string]$EngineExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT = [string]$ComposeExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON = $ComposeJson
  $failure = $null
  $output = @()
  try {
    $output = @(& $fixtureScript @Parameters *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Calls = @(Read-StatusFixtureCalls $logPath)
  }
}

function Invoke-StatusFixtureProcess(
  [string]$PowerShellExecutable,
  [int]$VerifyExit = 0,
  [int]$EngineExit = 0,
  [int]$ComposeExit = 0,
  [string]$ComposeJson = "[]",
  [string]$HealthCheckUrl = "",
  [int]$HealthStatus = 200,
  [string]$HealthBody = '{"status":"ok"}',
  [string]$HealthFailure = "",
  [switch]$Json,
  [switch]$RequireHealthy
) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT = [string]$VerifyExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT = [string]$EngineExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT = [string]$ComposeExit
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON = $ComposeJson
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_SCRIPT = $fixtureScript
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_ARGUMENT = if ($RequireHealthy) { "-RequireHealthy" } else { "" }
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_STATUS = [string]$HealthStatus
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_BODY = $HealthBody
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_FAILURE = $HealthFailure
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL = $HealthCheckUrl
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_JSON = if ($Json) { "true" } else { "false" }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $PowerShellExecutable
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$processProbeScript`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the synthetic status fixture process." }
    $stdout = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    return @{
      ExitCode = $process.ExitCode
      Stdout = $stdout
      Stderr = $stderr
      Transcript = $stdout + "`n" + $stderr
      Calls = @(Read-StatusFixtureCalls $logPath)
    }
  } finally {
    $process.Dispose()
  }
}

function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $record = [ordered]@{ kind = "docker"; arguments = $arguments }
  $line = ConvertTo-Json -InputObject $record -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT
    if ($global:LASTEXITCODE -ne 0) { Write-Error -Message "raw engine diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET" -ErrorAction Continue }
    return
  }
  if ($arguments.Count -gt 0 -and $arguments[0] -ceq "compose") {
    if ($arguments -contains "ps") {
      [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject ([ordered]@{ kind = "compose-stderr"; message = "raw compose diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET" }) -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
      if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT -ne "0") {
        $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT
        Write-Error -Message "raw compose diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET" -ErrorAction Continue
        return
      }
      $global:LASTEXITCODE = 0
      if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON) { Write-Output $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON }
      return
    }
  }
  throw "Unexpected Docker mock command: $($arguments -join ' ')"
}

function Get-StatusFixturePhase($Call) {
  if ($Call.kind -ceq "verify") { return "verify" }
  if ($Call.kind -ceq "compose-stderr") { return "compose-stderr" }
  $arguments = @($Call.arguments | ForEach-Object { [string]$_ })
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") { return "engine" }
  if ($arguments -contains "ps") { return "status" }
  return "unexpected"
}

function Assert-StatusQuery([object[]]$Arguments, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [object]$ExpectedProjectName = $null) {
  Assert-StatusFixture ($Arguments.Count -gt 0 -and $Arguments[0] -ceq "compose") "$CaseName did not use Docker Compose."
  Assert-StatusFixture (($Arguments -contains "--env-file") -and ($Arguments -contains $ExpectedEnvFile)) "$CaseName did not pass the validated env file to Compose."
  Assert-StatusFixture (($Arguments -contains "-f") -and ($Arguments -contains $ExpectedComposeFile)) "$CaseName did not pass the validated Compose file to Compose."
  $projectNameIndex = [Array]::IndexOf([object[]]$Arguments, "--project-name")
  $statusIndex = [Array]::IndexOf([object[]]$Arguments, "ps")
  if ($null -eq $ExpectedProjectName) {
    Assert-StatusFixture ($projectNameIndex -eq -1) "$CaseName unexpectedly overrode the Compose project name."
  } else {
    Assert-StatusFixture ($projectNameIndex -ge 0 -and $projectNameIndex + 1 -lt $statusIndex -and $Arguments[$projectNameIndex + 1] -ceq $ExpectedProjectName) "$CaseName did not select the expected Compose project before ps."
  }
  Assert-StatusFixture ($Arguments -contains "ps") "$CaseName did not query Compose service status."
  Assert-StatusFixture ($Arguments -contains "--all") "$CaseName omitted stopped containers from the read-only status query."
  Assert-StatusFixture (($Arguments -contains "--format") -and ($Arguments -contains "json")) "$CaseName did not request structured JSON status output."
  $mutating = @($Arguments | Where-Object { $_ -in @("up", "down", "start", "stop", "restart", "rm", "kill", "pause", "unpause") })
  Assert-StatusFixture ($mutating.Count -eq 0) "$CaseName issued a mutating Docker Compose command: $($mutating -join ', ')."
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureDeploy -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript
  $fixtureSource = [System.IO.File]::ReadAllText($fixtureScript)
  $fixtureSource = $fixtureSource.Replace("[System.Net.Http.HttpClientHandler]::new()", "[RemoteAssist.StatusFixture.MockHandler]::new()")
  [System.IO.File]::WriteAllText($fixtureScript, $fixtureSource, [System.Text.UTF8Encoding]::new($false))
  $processProbeScript = Join-Path $fixtureScripts "invoke-status-process.ps1"
  $healthHandlerSource = @'
using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Authentication;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace RemoteAssist.StatusFixture {
  public sealed class MockHandler : HttpMessageHandler {
    public bool AllowAutoRedirect { get; set; }
    public bool UseDefaultCredentials { get; set; }
    public ICredentials Credentials { get; set; }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) {
      var fields = new string[] {
        request.Method.Method,
        request.RequestUri.AbsoluteUri,
        AllowAutoRedirect.ToString(),
        UseDefaultCredentials.ToString(),
        (Credentials == null).ToString(),
        (request.Headers.Authorization != null).ToString()
      };
      var record = "health-mock:" + Convert.ToBase64String(Encoding.UTF8.GetBytes(String.Join("\t", fields)));
      File.AppendAllText(Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_LOG"), record + Environment.NewLine, new UTF8Encoding(false));

      var failure = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_FAILURE");
      if (failure == "tls") {
        throw new HttpRequestException("synthetic TLS validation failure", new AuthenticationException("synthetic certificate chain failure"));
      }
      if (failure == "timeout") {
        throw new TaskCanceledException("synthetic health request timeout");
      }

      var statusText = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_STATUS");
      var status = (HttpStatusCode)Int32.Parse(statusText);
      var body = Environment.GetEnvironmentVariable("REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_BODY") ?? "";
      var response = new HttpResponseMessage(status) {
        Content = new StringContent(body, Encoding.UTF8, "application/json")
      };
      if ((int)status >= 300 && (int)status < 400) {
        response.Headers.Location = new Uri("https://redirect.invalid/healthz");
      }
      return Task.FromResult(response);
    }
  }
}
'@
  $healthHandlerPath = Join-Path $fixtureScripts "mock-health-handler.cs"
  [System.IO.File]::WriteAllText($healthHandlerPath, $healthHandlerSource, [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HANDLER_SOURCE = Join-Path $fixtureScripts "mock-health-handler.cs"
$processProbeSource = @'
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
Add-Type -AssemblyName System.Net.Http -ErrorAction Stop
$healthHandlerParameters = @{ TypeDefinition = [System.IO.File]::ReadAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_HANDLER_SOURCE); ErrorAction = "Stop" }
if ($PSVersionTable.PSEdition -eq "Desktop") { $healthHandlerParameters.ReferencedAssemblies = @([System.Net.Http.HttpMessageHandler].Assembly.Location) }
Add-Type @healthHandlerParameters
function global:docker {
  $arguments = @($args | ForEach-Object { [string]$_ })
  $line = ConvertTo-Json -InputObject ([ordered]@{ kind = "docker"; arguments = $arguments }) -Compress -Depth 4
  [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
  if ($arguments.Count -eq 1 -and $arguments[0] -ceq "info") {
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_ENGINE_EXIT
    return
  }
  if ($arguments -contains "ps") {
    [System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject ([ordered]@{ kind = "compose-stderr"; message = "synthetic diagnostic" }) -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
    $global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_EXIT
    if ($global:LASTEXITCODE -eq 0 -and $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON) {
      Write-Output $env:REMOTEASSIST_STATUS_SELF_HOSTED_COMPOSE_JSON
    }
    return
  }
  throw "Unexpected synthetic Docker command: $($arguments -join ' ')"
}
$scriptArguments = @{}
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_ARGUMENT -ceq "-RequireHealthy") { $scriptArguments.RequireHealthy = $true }
if (![string]::IsNullOrWhiteSpace($env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL)) { $scriptArguments.HealthCheckUrl = $env:REMOTEASSIST_STATUS_SELF_HOSTED_HEALTH_URL }
if ($env:REMOTEASSIST_STATUS_SELF_HOSTED_JSON -ceq "true") { $scriptArguments.Json = $true }
& $env:REMOTEASSIST_STATUS_SELF_HOSTED_PROCESS_SCRIPT @scriptArguments
$scriptExitCode = $LASTEXITCODE
if ($scriptExitCode -ne 0) { exit $scriptExitCode }
exit 0
'@
  [System.IO.File]::WriteAllText($processProbeScript, $processProbeSource, [System.Text.UTF8Encoding]::new($false))
  $defaultEnv = Join-Path $fixtureDeploy ".env"
  $defaultCompose = Join-Path $fixtureDeploy "docker-compose.yml"
  [System.IO.File]::WriteAllText($defaultEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($defaultCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG = $logPath
  $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET = $secret

  $verifierSource = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$record = [ordered]@{ kind = "verify"; envFile = $EnvFile; composeFile = $ComposeFile; projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName"); projectName = $ProjectName }
[System.IO.File]::AppendAllText($env:REMOTEASSIST_STATUS_SELF_HOSTED_LOG, (ConvertTo-Json -InputObject $record -Compress) + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
Write-Output "validator diagnostic $env:REMOTEASSIST_STATUS_SELF_HOSTED_SECRET"
$global:LASTEXITCODE = [int]$env:REMOTEASSIST_STATUS_SELF_HOSTED_VERIFY_EXIT
'@
  [System.IO.File]::WriteAllText($verifyFixture, $verifierSource, [System.Text.UTF8Encoding]::new($false))

  $customDirectory = Join-Path $fixtureDeploy "operator deployment"
  New-Item -ItemType Directory -Path $customDirectory -Force | Out-Null
  $customEnv = Join-Path $customDirectory "custom.env"
  $customCompose = Join-Path $customDirectory "compose override.yml"
  [System.IO.File]::WriteAllText($customEnv, "SYNTHETIC_ONLY=yes`n", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($customCompose, "services: {}`n", [System.Text.UTF8Encoding]::new($false))

  $statusJson = @(
    [ordered]@{ ID = "id-postgres"; Name = "fixture-postgres-1"; Service = "postgres"; State = "running"; Health = "healthy"; Secret = $secret },
    [ordered]@{ ID = "id-signaling"; Name = "fixture-signaling-1"; Service = "signaling"; State = "running"; Health = "unhealthy"; Secret = $secret },
    [ordered]@{ ID = "id-coturn"; Name = "fixture-coturn-1"; Service = "coturn"; State = "exited"; Health = ""; Secret = $secret }
  ) | ConvertTo-Json -Compress -Depth 4
  $statusResult = Invoke-StatusFixture -ComposeJson $statusJson -Parameters @{
    EnvFile = "deploy\operator deployment\custom.env"
    ComposeFile = "deploy\operator deployment\compose override.yml"
    ProjectName = "tenant_one"
  }
  Assert-StatusFixture ($null -eq $statusResult.Failure) "A valid status query failed unexpectedly: $($statusResult.Failure.Exception.Message)"
  Assert-StatusFixture (($statusResult.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr") "Status phases must validate config, probe Docker Engine, then query Compose exactly in order."
  $validatedEnv = [System.IO.Path]::GetFullPath($customEnv)
  $validatedCompose = [System.IO.Path]::GetFullPath($customCompose)
  $verifierCall = @($statusResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StatusFixture ($verifierCall.Count -eq 1 -and $verifierCall[0].envFile -ceq $validatedEnv -and $verifierCall[0].composeFile -ceq $validatedCompose -and $verifierCall[0].projectNameSpecified -and $verifierCall[0].projectName -ceq "tenant_one") "The validator did not receive the resolved custom paths and selected project name."
  $statusCall = @($statusResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($statusCall.Count -eq 1) "The entry point did not issue exactly one status query."
  Assert-StatusQuery @($statusCall[0].arguments) $validatedEnv $validatedCompose "Custom-path status query" "tenant_one"
  $transcript = Get-StatusFixtureTranscript $statusResult
  foreach ($expected in @("postgres", "signaling", "coturn", "running", "healthy", "unhealthy", "exited")) {
    Assert-StatusFixture ($transcript -match [regex]::Escape($expected)) "Service status output omitted '$expected'."
  }
  Assert-StatusFixture (!$transcript.Contains("services are healthy") -and !$transcript.Contains("Deployment: HEALTHY")) "The output claimed the deployment was healthy despite an unhealthy/stopped service."
  Assert-StatusFixture (!$transcript.Contains($secret)) "The status path exposed a secret from validation output, Compose stderr, or status JSON."
  Write-Host "PASS custom config paths flow through validation and read-only Compose ps; unhealthy/stopped services are shown without an overall healthy claim or secret leakage"

  $jsonLines = @(
    '{"Service":"postgres","State":"running","Health":"healthy"}',
    '{"Service":"signaling","State":"running","Health":"healthy"}',
    '{"Service":"coturn","State":"running","Health":"healthy"}',
    '{"Service":"caddy","State":"running","Health":"healthy"}'
  ) -join "`n"
  $healthyResult = Invoke-StatusFixture -ComposeJson $jsonLines
  Assert-StatusFixture ($null -eq $healthyResult.Failure) "Newline-delimited Compose JSON status failed unexpectedly: $($healthyResult.Failure.Exception.Message)"
  Assert-StatusFixture (([string]::Join("`n", [string[]]$healthyResult.Output)) -match "Deployment runtime services: HEALTHY") "All four running and healthy services were not recognized."
  Write-Host "PASS newline-delimited Compose JSON status records are parsed"

  $defaultResult = Invoke-StatusFixture -ComposeJson $statusJson
  Assert-StatusFixture ($null -eq $defaultResult.Failure) "Default deployment paths failed unexpectedly: $($defaultResult.Failure.Exception.Message)"
  Assert-StatusFixture (($defaultResult.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr") "Default deployment status phases ran out of order."
  $defaultEnvPath = [System.IO.Path]::GetFullPath($defaultEnv)
  $defaultComposePath = [System.IO.Path]::GetFullPath($defaultCompose)
  $defaultVerifierCall = @($defaultResult.Calls | Where-Object kind -CEQ "verify")
  Assert-StatusFixture ($defaultVerifierCall.Count -eq 1 -and $defaultVerifierCall[0].envFile -ceq $defaultEnvPath -and $defaultVerifierCall[0].composeFile -ceq $defaultComposePath) "The validator did not receive the default deployment paths."
  $defaultStatusCall = @($defaultResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($defaultStatusCall.Count -eq 1) "The default entry point did not issue exactly one status query."
  Assert-StatusQuery @($defaultStatusCall[0].arguments) $defaultEnvPath $defaultComposePath "Default-path status query"

  foreach ($invalidProjectName in @("", " ", "TenantOne", "tenant.one", "-tenant")) {
    $invalidProjectResult = Invoke-StatusFixture -Parameters @{ ProjectName = $invalidProjectName }
    Assert-StatusFixture ($null -ne $invalidProjectResult.Failure) "Invalid Compose project name '$invalidProjectName' was accepted."
    Assert-StatusFixture ($invalidProjectResult.Calls.Count -eq 0) "Docker or config validation was invoked before rejecting project name '$invalidProjectName'."
  }
  Write-Host "PASS invalid Compose project names fail before verifier or Docker"

  $secondProjectResult = Invoke-StatusFixture -ComposeJson $statusJson -Parameters @{ ProjectName = "tenant_two" }
  Assert-StatusFixture ($null -eq $secondProjectResult.Failure) "A second explicit project name failed unexpectedly."
  $secondVerifier = @($secondProjectResult.Calls | Where-Object kind -CEQ "verify")
  $secondStatus = @($secondProjectResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($secondVerifier.Count -eq 1 -and $secondVerifier[0].projectNameSpecified -and $secondVerifier[0].projectName -ceq "tenant_two") "The second project name did not reach config validation."
  Assert-StatusQuery @($secondStatus[0].arguments) $defaultEnvPath $defaultComposePath "Second Compose project" "tenant_two"
  Write-Host "PASS a second project name selects a separate Compose status project"
  Write-Host "PASS default paths reach validation and the read-only status query"

  $engineFailure = Invoke-StatusFixture -EngineExit 19
  Assert-StatusFixture ($null -ne $engineFailure.Failure) "An unavailable Docker Engine was accepted."
  Assert-StatusFixture (($engineFailure.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine") "The status query continued after Docker Engine preflight failed."
  $engineTranscript = Get-StatusFixtureTranscript $engineFailure
  Assert-StatusFixture (!$engineTranscript.Contains($secret) -and $engineTranscript -match "(?i)Docker Desktop" -and $engineTranscript -match "(?i)context") "The Engine failure did not provide a sanitized actionable hint."
  Write-Host "PASS Docker Engine failure is actionable, redacted, and stops before Compose ps"

  $validationFailure = Invoke-StatusFixture -VerifyExit 23
  Assert-StatusFixture ($null -ne $validationFailure.Failure) "Invalid deployment configuration was accepted."
  Assert-StatusFixture (($validationFailure.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify") "Docker was invoked after deployment validation failed."
  Assert-StatusFixture (!(Get-StatusFixtureTranscript $validationFailure).Contains($secret)) "Validation failure output exposed its synthetic secret diagnostic."
  Write-Host "PASS deployment configuration validation failure stops before Docker"

  $composeFailure = Invoke-StatusFixture -ComposeExit 37 -ComposeJson $statusJson
  Assert-StatusFixture ($null -ne $composeFailure.Failure) "A failed Compose status query was accepted."
  Assert-StatusFixture (($composeFailure.Calls | ForEach-Object { Get-StatusFixturePhase $_ }) -join "," -ceq "verify,engine,status,compose-stderr") "Compose status failure ran unexpected follow-up phases."
  $composeTranscript = Get-StatusFixtureTranscript $composeFailure
  Assert-StatusFixture ($composeTranscript -match "(?i)(37|status query failed|could not read)") "Compose failure did not provide a fixed failure hint or exit code."
  Assert-StatusFixture (!$composeTranscript.Contains($secret)) "Compose stderr leaked a synthetic credential."
  Write-Host "PASS Compose status errors are nonzero, sanitized, and non-mutating"

  $powerShellExecutable = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq "Core") { "pwsh.exe" } else { "powershell.exe" })
  $allHealthyJson = @(
    [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" },
    [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
  ) | ConvertTo-Json -Compress -Depth 4
  $healthyGate = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -RequireHealthy
  Assert-StatusFixture ($healthyGate.ExitCode -eq 0 -and $healthyGate.Transcript -match "Deployment runtime services: HEALTHY") "-RequireHealthy must succeed when every required service is healthy. Exit=$($healthyGate.ExitCode); output=$($healthyGate.Transcript)"
  $healthyGateStatusCall = @($healthyGate.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
  Assert-StatusFixture ($healthyGateStatusCall.Count -eq 1) "-RequireHealthy did not issue exactly one Compose status query."
  Assert-StatusQuery @($healthyGateStatusCall[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "Healthy gate status query"
  Write-Host "PASS -RequireHealthy succeeds for all healthy runtime services"

  $gateCases = @(
    @{ Name = "missing required service"; Json = (@(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4) },
    @{ Name = "stopped required service"; Json = (@(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "coturn"; State = "exited"; Health = "" },
      [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4) },
    @{ Name = "unhealthy required service"; Json = (@(
      [ordered]@{ Service = "postgres"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "signaling"; State = "running"; Health = "unhealthy" },
      [ordered]@{ Service = "coturn"; State = "running"; Health = "healthy" },
      [ordered]@{ Service = "caddy"; State = "running"; Health = "healthy" }
    ) | ConvertTo-Json -Compress -Depth 4) }
  )
  foreach ($gateCase in $gateCases) {
    $gateResult = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCase.Json -RequireHealthy
    Assert-StatusFixture ($gateResult.ExitCode -ne 0 -and $gateResult.Transcript -match "Deployment runtime services: DEGRADED") "-RequireHealthy must report DEGRADED and exit nonzero for $($gateCase.Name). Exit=$($gateResult.ExitCode); output=$($gateResult.Transcript)"
    $statusCall = @($gateResult.Calls | Where-Object { $_.kind -ceq "docker" -and $_.arguments -contains "ps" })
    Assert-StatusFixture ($statusCall.Count -eq 1) "The $($gateCase.Name) health gate did not issue exactly one status query."
    Assert-StatusQuery @($statusCall[0].arguments) ([System.IO.Path]::GetFullPath($defaultEnv)) ([System.IO.Path]::GetFullPath($defaultCompose)) "The $($gateCase.Name) health gate"
    Write-Host "PASS -RequireHealthy rejects $($gateCase.Name) as DEGRADED without mutating services"
  }

  $informationalDegraded = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCases[0].Json
  Assert-StatusFixture ($informationalDegraded.ExitCode -eq 0 -and $informationalDegraded.Transcript -match "Deployment runtime services: DEGRADED") "A degraded status without -RequireHealthy must remain informational. Exit=$($informationalDegraded.ExitCode); output=$($informationalDegraded.Transcript)"
  Write-Host "PASS degraded status remains informational without -RequireHealthy"

  $jsonHealthy = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -Json
  $jsonHealthyDocument = Read-StatusFixtureJson $jsonHealthy "healthy JSON status"
  Assert-StatusFixture ($jsonHealthy.ExitCode -eq 0) "Healthy JSON status exited nonzero: $($jsonHealthy.ExitCode); stderr=$($jsonHealthy.Stderr)"
  Assert-StatusFixture ($jsonHealthyDocument.status -ceq "HEALTHY" -and $jsonHealthyDocument.healthy -eq $true) "Healthy JSON status did not report HEALTHY/healthy=true. stdout=$($jsonHealthy.Stdout)"
  Assert-StatusFixture ($jsonHealthyDocument.healthEndpoint.status -ceq "not_checked") "JSON status without an endpoint did not report healthEndpoint.status=not_checked. stdout=$($jsonHealthy.Stdout)"
  $jsonExpectedServices = @("postgres", "signaling", "coturn", "caddy")
  foreach ($serviceName in $jsonExpectedServices) {
    $serviceRow = @($jsonHealthyDocument.services | Where-Object { $_.name -ceq $serviceName })
    Assert-StatusFixture ($serviceRow.Count -eq 1 -and $serviceRow[0].required -eq $true -and $serviceRow[0].present -eq $true -and $serviceRow[0].state -ceq "running" -and $serviceRow[0].health -ceq "healthy") "Healthy JSON status omitted or misreported required service '$serviceName'. stdout=$($jsonHealthy.Stdout)"
  }
  Assert-StatusFixture (!$jsonHealthy.Stdout.Contains($secret) -and !$jsonHealthy.Stdout.Contains("synthetic diagnostic")) "Healthy JSON status exposed synthetic secrets or diagnostics. stdout=$($jsonHealthy.Stdout)"
  Write-Host "PASS -Json emits parseable healthy service state with endpoint not_checked"

  $jsonDegraded = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCases[0].Json -Json
  $jsonDegradedDocument = Read-StatusFixtureJson $jsonDegraded "degraded JSON status"
  Assert-StatusFixture ($jsonDegraded.ExitCode -eq 0) "Degraded JSON status without -RequireHealthy exited nonzero: $($jsonDegraded.ExitCode); stderr=$($jsonDegraded.Stderr)"
  Assert-StatusFixture ($jsonDegradedDocument.status -ceq "DEGRADED" -and $jsonDegradedDocument.healthy -eq $false) "Degraded JSON status did not report DEGRADED/healthy=false. stdout=$($jsonDegraded.Stdout)"
  $missingServiceRow = @($jsonDegradedDocument.services | Where-Object { $_.name -ceq "caddy" })
  Assert-StatusFixture ($missingServiceRow.Count -eq 1 -and $missingServiceRow[0].required -eq $true -and $missingServiceRow[0].present -eq $false) "Degraded JSON status did not represent the missing required caddy service. stdout=$($jsonDegraded.Stdout)"
  Assert-StatusFixture ($jsonDegradedDocument.healthEndpoint.status -ceq "not_checked") "Degraded JSON status without an endpoint did not report not_checked. stdout=$($jsonDegraded.Stdout)"
  Assert-StatusFixture (!$jsonDegraded.Stdout.Contains($secret) -and !$jsonDegraded.Stdout.Contains("synthetic diagnostic")) "Degraded JSON status exposed synthetic secrets or diagnostics. stdout=$($jsonDegraded.Stdout)"
  Write-Host "PASS -Json emits parseable degraded service state without changing default exit behavior"

  $jsonRequiredDegraded = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $gateCases[0].Json -Json -RequireHealthy
  $jsonRequiredDegradedDocument = Read-StatusFixtureJson $jsonRequiredDegraded "required degraded JSON status"
  Assert-StatusFixture ($jsonRequiredDegraded.ExitCode -ne 0) "-Json -RequireHealthy accepted degraded services. stdout=$($jsonRequiredDegraded.Stdout)"
  Assert-StatusFixture ($jsonRequiredDegradedDocument.status -ceq "DEGRADED" -and $jsonRequiredDegradedDocument.healthy -eq $false) "-Json -RequireHealthy did not emit the degraded document before failing. stdout=$($jsonRequiredDegraded.Stdout)"
  Write-Host "PASS -Json -RequireHealthy emits degraded JSON before nonzero exit"

  $jsonHealthProbeUrl = "https://health.example.test/healthz"
  $jsonEndpointHealthy = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $jsonHealthProbeUrl -Json -RequireHealthy
  $jsonEndpointHealthyDocument = Read-StatusFixtureJson $jsonEndpointHealthy "healthy endpoint JSON status"
  Assert-StatusFixture ($jsonEndpointHealthy.ExitCode -eq 0 -and $jsonEndpointHealthyDocument.status -ceq "HEALTHY" -and $jsonEndpointHealthyDocument.healthy -eq $true -and $jsonEndpointHealthyDocument.healthEndpoint.status -ceq "healthy") "-Json did not include a healthy HTTPS endpoint result. stdout=$($jsonEndpointHealthy.Stdout)"
  Write-Host "PASS -Json includes healthy HTTPS endpoint result"

  $jsonEndpointFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $jsonHealthProbeUrl -HealthStatus 503 -HealthBody '{"status":"unavailable"}' -Json -RequireHealthy
  $jsonEndpointFailureDocument = Read-StatusFixtureJson $jsonEndpointFailure "failed endpoint JSON status"
  Assert-StatusFixture ($jsonEndpointFailure.ExitCode -ne 0 -and $jsonEndpointFailureDocument.status -ceq "DEGRADED" -and $jsonEndpointFailureDocument.healthy -eq $false -and $jsonEndpointFailureDocument.healthEndpoint.status -ceq "unhealthy") "-Json -RequireHealthy did not represent the failed endpoint as DEGRADED/unhealthy. stdout=$($jsonEndpointFailure.Stdout)"
  Assert-StatusFixture (!$jsonEndpointFailure.Stdout.Contains($secret) -and !$jsonEndpointFailure.Stdout.Contains("unavailable")) "Failed endpoint JSON exposed response content or secrets. stdout=$($jsonEndpointFailure.Stdout)"
  Write-Host "PASS -Json -RequireHealthy emits unhealthy endpoint JSON before nonzero exit"

  $jsonEngineFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -EngineExit 19 -Json
  $jsonEngineFailureDocument = Read-StatusFixtureJson $jsonEngineFailure "Docker engine error JSON status"
  Assert-StatusFixture ($jsonEngineFailure.ExitCode -ne 0 -and $jsonEngineFailureDocument.status -ceq "ERROR" -and $jsonEngineFailureDocument.healthy -eq $false) "JSON Docker engine failure did not emit ERROR/healthy=false with nonzero exit. stdout=$($jsonEngineFailure.Stdout)"
  Assert-StatusFixture (!$jsonEngineFailure.Stdout.Contains($secret) -and !$jsonEngineFailure.Stdout.Contains("raw engine diagnostic")) "JSON Docker engine error exposed raw diagnostics. stdout=$($jsonEngineFailure.Stdout)"
  Write-Host "PASS -Json sanitizes Docker engine errors"

  $jsonComposeFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeExit 37 -ComposeJson $statusJson -Json
  $jsonComposeFailureDocument = Read-StatusFixtureJson $jsonComposeFailure "Compose query error JSON status"
  Assert-StatusFixture ($jsonComposeFailure.ExitCode -ne 0 -and $jsonComposeFailureDocument.status -ceq "ERROR" -and $jsonComposeFailureDocument.healthy -eq $false) "JSON Compose query failure did not emit ERROR/healthy=false with nonzero exit. stdout=$($jsonComposeFailure.Stdout)"
  Assert-StatusFixture (!$jsonComposeFailure.Stdout.Contains($secret) -and !$jsonComposeFailure.Stdout.Contains("raw compose diagnostic")) "JSON Compose query error exposed raw diagnostics. stdout=$($jsonComposeFailure.Stdout)"
  Write-Host "PASS -Json sanitizes Compose query errors"

  $healthSource = [System.IO.File]::ReadAllText($sourceScript)
  Assert-StatusFixture ($healthSource -notmatch "ServerCertificateCustomValidationCallback|DangerousAcceptAnyServerCertificateValidator|SkipCertificateCheck") "The production probe must not install a certificate bypass."
  Assert-StatusFixture ($healthSource -match 'AllowAutoRedirect\s*=\s*\$false' -and $healthSource -match 'UseDefaultCredentials\s*=\s*\$false' -and $healthSource -match 'Credentials\s*=\s*\$null') "The production probe must disable redirects and default credentials."
  Write-Host "PASS production health probe retains certificate validation and forbids redirects/default credentials"

  $healthProbeUrl = "https://health.example.test/healthz"
  $healthProbeHealthy = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -RequireHealthy
  Assert-StatusFixture ($healthProbeHealthy.ExitCode -eq 0 -and $healthProbeHealthy.Transcript -match "HTTPS /healthz endpoint: HEALTHY" -and $healthProbeHealthy.Transcript -match "Deployment runtime services: HEALTHY") "HTTP 200 with the expected JSON status must pass the health gate. Exit=$($healthProbeHealthy.ExitCode); output=$($healthProbeHealthy.Transcript)"
  $healthCall = @($healthProbeHealthy.Calls | Where-Object kind -CEQ "health")
  Assert-StatusFixture ($healthCall.Count -eq 1 -and $healthCall[0].method -ceq "GET" -and $healthCall[0].uri -ceq $healthProbeUrl) "The supplied health URL was not queried exactly once with GET."
  Assert-StatusFixture (!$healthCall[0].allowAutoRedirect -and !$healthCall[0].useDefaultCredentials -and $healthCall[0].credentialsNull -and !$healthCall[0].authorizationPresent) "The health request enabled redirects or sent credentials."
  Assert-StatusFixture (!$healthProbeHealthy.Transcript.Contains($secret)) "A successful probe leaked synthetic sensitive text."
  Write-Host "PASS HTTPS health endpoint accepts only the expected anonymous GET response"

  $healthFailures = @(
    @{ Name = "non-200 response"; Status = 503; Body = '{"status":"unavailable"}'; Failure = "" },
    @{ Name = "malformed JSON response"; Status = 200; Body = "not-json"; Failure = "" },
    @{ Name = "unexpected JSON status"; Status = 200; Body = '{"status":"unavailable"}'; Failure = "" },
    @{ Name = "redirect response"; Status = 302; Body = '{"status":"ok"}'; Failure = "" },
    @{ Name = "TLS validation failure"; Status = 200; Body = '{"status":"ok"}'; Failure = "tls" },
    @{ Name = "request timeout"; Status = 200; Body = '{"status":"ok"}'; Failure = "timeout" }
  )
  foreach ($healthFailureCase in $healthFailures) {
    $failedProbe = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthStatus $healthFailureCase.Status -HealthBody $healthFailureCase.Body -HealthFailure $healthFailureCase.Failure -RequireHealthy
    $failedTranscript = $failedProbe.Transcript
    Assert-StatusFixture ($failedProbe.ExitCode -ne 0 -and $failedTranscript -match "HTTPS /healthz endpoint: UNHEALTHY" -and $failedTranscript -match "Deployment runtime services: DEGRADED") "-RequireHealthy must reject $($healthFailureCase.Name) as DEGRADED. Exit=$($failedProbe.ExitCode); output=$failedTranscript"
    Assert-StatusFixture (!$failedTranscript.Contains($secret) -and $failedTranscript -notmatch "synthetic TLS validation failure|synthetic certificate chain failure|synthetic health request timeout") "The failed probe exposed raw response or transport diagnostics for $($healthFailureCase.Name)."
    $failedCall = @($failedProbe.Calls | Where-Object kind -CEQ "health")
    Assert-StatusFixture ($failedCall.Count -eq 1 -and !$failedCall[0].allowAutoRedirect -and !$failedCall[0].useDefaultCredentials -and $failedCall[0].credentialsNull -and !$failedCall[0].authorizationPresent) "The $($healthFailureCase.Name) case violated request security settings."
    Write-Host "PASS -RequireHealthy rejects $($healthFailureCase.Name) without exposing diagnostics"
  }

  $informationalHealthFailure = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl $healthProbeUrl -HealthStatus 503 -HealthBody '{"status":"unavailable"}'
  Assert-StatusFixture ($informationalHealthFailure.ExitCode -eq 0 -and $informationalHealthFailure.Transcript -match "HTTPS /healthz endpoint: UNHEALTHY" -and $informationalHealthFailure.Transcript -match "Deployment runtime services: DEGRADED") "A failed endpoint without -RequireHealthy must remain informational. Exit=$($informationalHealthFailure.ExitCode); output=$($informationalHealthFailure.Transcript)"
  Write-Host "PASS endpoint failure remains informational without -RequireHealthy"

  $noHealthProbe = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson
  Assert-StatusFixture ($noHealthProbe.ExitCode -eq 0 -and $noHealthProbe.Transcript -notmatch "HTTPS /healthz endpoint") "The default status command unexpectedly performed or reported an HTTPS request."
  Assert-StatusFixture (@($noHealthProbe.Calls | Where-Object kind -CEQ "health").Count -eq 0) "The default status command issued an HTTPS request without an explicit URL."
  Write-Host "PASS omitted URL performs no HTTP request"

  $invalidHealthUrl = Invoke-StatusFixtureProcess -PowerShellExecutable $powerShellExecutable -ComposeJson $allHealthyJson -HealthCheckUrl "http://health.example.test/healthz"
  Assert-StatusFixture ($invalidHealthUrl.ExitCode -ne 0 -and $invalidHealthUrl.Transcript -match "absolute HTTPS URL") "A non-HTTPS health URL must be rejected. Exit=$($invalidHealthUrl.ExitCode); output=$($invalidHealthUrl.Transcript)"
  Assert-StatusFixture ($invalidHealthUrl.Calls.Count -eq 0) "An invalid health URL must fail before querying services or making HTTP requests."
  Write-Host "PASS HTTP health URL is rejected before any external operation"
} finally {
  foreach ($name in $environmentNames) {
    if ($null -eq $previousEnvironment[$name]) {
      Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    } else {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
  }
  $global:LASTEXITCODE = $previousLastExitCode
  if ($oldDockerFunction) {
    Set-Item -LiteralPath Function:\docker -Value $oldDockerFunction.ScriptBlock
  } else {
    Remove-Item -LiteralPath Function:\docker -ErrorAction SilentlyContinue
  }
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-status-self-hosted-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
