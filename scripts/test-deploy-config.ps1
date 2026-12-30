param(
  [switch]$AclOnly,
  [switch]$DockerTimeoutOnly,
  [switch]$PublishedPortsOnly,
  [switch]$ContainerNameOnly,
  [switch]$CaddyPortsOnly,
  [switch]$CaddyDataMountOnly
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
. (Join-Path $PSScriptRoot "env-file-acl.ps1")
$projectRoot = Split-Path -Parent $PSScriptRoot
$fixtureRoot = Join-Path $env:TEMP ("remoteassist-deploy-config-test-" + [Guid]::NewGuid().ToString("N"))
$envFile = Join-Path $fixtureRoot ".env"

$postgresPassword = "TestOnly-Postgres-Password-2026-Secret"
$migrationPassword = "TestOnly-Migration-Database-Password-2026"
$signalingPassword = "TestOnly-Signaling-Database-Password-2026"
$jwtSecret = "TestOnly-JWT-Signing-Secret-2026"
$refreshSecret = "TestOnly-Refresh-Token-Secret-2026"
$turnSecret = "TestOnly-TURN-Shared-Secret-2026"
$fixture = @(
  "REMOTEASSIST_VERSION=local",
  "PUBLIC_DOMAIN=lan-config-test.invalid",
  "PUBLIC_BASE_URL=https://lan-config-test.invalid",
  "SESSION_CODE_TTL=5m",
  "SESSION_ACTIVE_TTL=8h",
  "WS_MAX_MESSAGE_BYTES=65536",
  "RATE_LIMIT_PER_MINUTE=120",
  "LOGIN_FAIL_LIMIT_PER_MINUTE=10",
  "TRUSTED_PROXY_CIDRS=172.16.0.0/12",
  "APP_ORIGINS=http://tauri.localhost,https://tauri.localhost,tauri://localhost",
  "STUN_URLS=stun:stun.lan-config-test.invalid:3478",
  "LOG_LEVEL=info",
  "POSTGRES_DB=remoteassist",
  "POSTGRES_USER=remoteassist_admin",
  "POSTGRES_PASSWORD=$postgresPassword",
  "MIGRATION_DB_USER=remoteassist_migrator",
  "MIGRATION_DB_PASSWORD=$migrationPassword",
  "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist?sslmode=disable",
  "SIGNALING_DB_USER=remoteassist_app",
  "SIGNALING_DB_PASSWORD=$signalingPassword",
  "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist?sslmode=disable",
  "JWT_SECRET=$jwtSecret",
  "REFRESH_TOKEN_SECRET=$refreshSecret",
  "TURN_REALM=lan-config-test.invalid",
  "TURN_EXTERNAL_IP=8.8.8.8",
  "TURN_RELAY_SUBNET=172.30.218.0/28",
  "TURN_RELAY_IP=172.30.218.2",
  "TURN_MIN_PORT=49152",
  "TURN_MAX_PORT=49152",
  "TURN_URLS=turn:lan-config-test.invalid:3478?transport=udp,turn:lan-config-test.invalid:3478?transport=tcp",
  "TURN_SECRET=$turnSecret",
  "TURN_CREDENTIAL_TTL=10m"
)

$isWindowsPlatform = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
$runner = if ($env:GITHUB_ACTIONS -eq "true") { "GitHub Actions/$($env:RUNNER_OS)" } else { "local" }
$dockerCommand = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$composeVersion = "unavailable"
if ($dockerCommand) {
  $composeVersionOutput = @(& $dockerCommand.Source compose version --short 2>$null)
  $composeVersionExitCode = $LASTEXITCODE
  if ($composeVersionExitCode -eq 0 -and $composeVersionOutput.Count -gt 0) {
    $composeVersion = ([string]::Join(" ", [string[]]$composeVersionOutput)).Trim()
  } elseif ($composeVersionExitCode -ne 0) {
    $composeVersion = "probe failed ($composeVersionExitCode)"
  }
}

$overrideNames = @($fixture | ForEach-Object { $_ -replace "=.*$", "" }) + @(
  "COMPOSE_FILE", "COMPOSE_PROFILES", "COMPOSE_PROJECT_NAME", "DOCKER_HOST", "DOCKER_CONTEXT"
)
$environmentOverrides = @($overrideNames | Sort-Object -Unique | Where-Object { $null -ne [Environment]::GetEnvironmentVariable($_, "Process") })
$overrideSummary = if ($environmentOverrides.Count -eq 0) { "none" } else { $environmentOverrides -join "," }
Write-Host "DIAGNOSTIC deployment-config: PowerShell=$($PSVersionTable.PSVersion) edition=$($PSVersionTable.PSEdition) runner=$runner Compose=$composeVersion inheritedOverrideNames=$overrideSummary"

$workflowRunner = "unknown"
$workflowShell = "unknown"
$workflowPath = Join-Path $projectRoot ".github/workflows/ci.yml"
if (Test-Path -LiteralPath $workflowPath -PathType Leaf) {
  $workflowLines = [string[]](Get-Content -LiteralPath $workflowPath)
  $jobStart = [Array]::IndexOf($workflowLines, "  deployment-validation:")
  if ($jobStart -ge 0) {
    for ($index = $jobStart + 1; $index -lt $workflowLines.Length; $index++) {
      $line = $workflowLines[$index].Trim()
      if ($workflowLines[$index].StartsWith("  ") -and $workflowLines[$index].Length -gt 2 -and $workflowLines[$index][2] -ne " ") { break }
      if ($line.StartsWith("runs-on:")) { $workflowRunner = $line.Substring("runs-on:".Length).Trim() }
      if ($line.StartsWith("- run:") -and $line.Contains("deploy-config.ps1") -and $index + 1 -lt $workflowLines.Length) {
        $shellLine = $workflowLines[$index + 1].Trim()
        if ($shellLine.StartsWith("shell:")) { $workflowShell = $shellLine.Substring("shell:".Length).Trim() }
      }
    }
  }
}
$selectedModes = @(
  if ($AclOnly) { "AclOnly" }
  if ($DockerTimeoutOnly) { "DockerTimeoutOnly" }
  if ($PublishedPortsOnly) { "PublishedPortsOnly" }
  if ($ContainerNameOnly) { "ContainerNameOnly" }
  if ($CaddyPortsOnly) { "CaddyPortsOnly" }
  if ($CaddyDataMountOnly) { "CaddyDataMountOnly" }
)
$localScope = if ($selectedModes.Count -eq 0) { "full synthetic suite" } else { "synthetic subset: $($selectedModes -join ",")" }
$localPlatform = if ($isWindowsPlatform) { "Windows" } else { "non-Windows" }
Write-Host "DIAGNOSTIC workflow-expectation: runner=$workflowRunner shell=$workflowShell command=test-deploy-config.ps1; local-validation: platform=$localPlatform scope=$localScope"
if ($isWindowsPlatform) {
  $testSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-21-111-222-333-1001")
  $otherSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-21-111-222-333-1002")
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $readRule = [System.Security.AccessControl.FileSystemAccessRule]::new($testSid, [System.Security.AccessControl.FileSystemRights]::Read, $allow)
  $writeRule = [System.Security.AccessControl.FileSystemAccessRule]::new($testSid, [System.Security.AccessControl.FileSystemRights]::Write, $allow)
  $otherRule = [System.Security.AccessControl.FileSystemAccessRule]::new($otherSid, [System.Security.AccessControl.FileSystemRights]::Read, $allow)
  $denyRule = [System.Security.AccessControl.FileSystemAccessRule]::new($testSid, [System.Security.AccessControl.FileSystemRights]::Write, [System.Security.AccessControl.AccessControlType]::Deny)
  if (!(Test-PrivateEnvFileAcl -AreAccessRulesProtected $true -OwnerSid $testSid.Value -CurrentUserSid $testSid.Value -AccessRules @($readRule, $writeRule))) {
    throw "Split same-user read/write env-file ACL rules were rejected."
  }
  if (Test-PrivateEnvFileAcl -AreAccessRulesProtected $true -OwnerSid $testSid.Value -CurrentUserSid $testSid.Value -AccessRules @($readRule, $writeRule, $otherRule)) {
    throw "Env-file ACL accepted an additional principal."
  }
  if (Test-PrivateEnvFileAcl -AreAccessRulesProtected $true -OwnerSid $testSid.Value -CurrentUserSid $testSid.Value -AccessRules @($readRule, $denyRule)) {
    throw "Env-file ACL accepted a deny rule."
  }
  if (Test-PrivateEnvFileAcl -AreAccessRulesProtected $false -OwnerSid $testSid.Value -CurrentUserSid $testSid.Value -AccessRules @($readRule, $writeRule)) {
    throw "Env-file ACL accepted inherited access rules."
  }
  Write-Host "PASS split same-user ACL rights remain private; other principals, Deny, and inheritance remain rejected"
}

function Set-TestProtectedEnvFileAcl([string]$Path) {
  if (!$isWindowsPlatform) { return }
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $icaclsPath = Join-Path $env:SystemRoot "System32\icacls.exe"
  $null = & $icaclsPath $Path "/reset" "/q" 2>$null
  if ($LASTEXITCODE -ne 0) { throw "Could not reset the synthetic env-file ACL fixture." }
  $actualOwnerSid = (Get-Acl -LiteralPath $Path -ErrorAction Stop).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  if ($actualOwnerSid -cne $identity.Value) {
    $null = & $icaclsPath $Path "/setowner" "*$($identity.Value)" "/q" 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Could not set the synthetic env-file owner fixture." }
  }
  $null = & $icaclsPath $Path "/inheritance:r" "/grant:r" "*$($identity.Value):(R,W)" 2>$null
  if ($LASTEXITCODE -ne 0) { throw "Could not create the synthetic protected env-file ACL fixture." }
}

function Set-TestExtraPrincipalEnvFileAcl([string]$Path) {
  if (!$isWindowsPlatform) { return }
  $icaclsPath = Join-Path $env:SystemRoot "System32\icacls.exe"
  $null = & $icaclsPath $Path "/grant:r" "*S-1-1-0:(R)" 2>$null
  if ($LASTEXITCODE -ne 0) { throw "Could not create the synthetic extra-principal ACL fixture." }
}

function Get-TestEnvFileSddl([string]$Path) {
  if (!$isWindowsPlatform) { return $null }
  return (Get-Acl -LiteralPath $Path -ErrorAction Stop).GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)
}

function New-TestRenderedComposeJson(
  [string]$PublishedService = "",
  [string]$PortsMode = "missing",
  [string]$ContainerNameService = "",
  [string]$ContainerNameValue = "",
  [string]$CaddyPortsMode = "default",
  [string]$CaddyDataMode = "volume"
) {
  $settings = @{}
  foreach ($line in $fixture) {
    if ($line -match '^([^=]+)=(.*)$') { $settings[$Matches[1]] = $Matches[2] }
  }

  $postgresEnvironment = [ordered]@{}
  foreach ($name in @("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD")) {
    $postgresEnvironment[$name] = $settings[$name]
  }
  $signalingEnvironment = [ordered]@{}
  foreach ($name in @("DATABASE_URL", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "PUBLIC_BASE_URL", "TRUSTED_PROXY_CIDRS", "APP_ORIGINS", "STUN_URLS", "TURN_URLS", "TURN_SECRET", "LOG_LEVEL")) {
    $signalingEnvironment[$name] = $settings[$name]
  }
  $signalingEnvironment.SESSION_CODE_TTL = "5m"
  $signalingEnvironment.SESSION_ACTIVE_TTL = "8h"
  $signalingEnvironment.WS_MAX_MESSAGE_BYTES = "65536"
  $signalingEnvironment.RATE_LIMIT_PER_MINUTE = "120"
  $signalingEnvironment.LOGIN_FAIL_LIMIT_PER_MINUTE = "10"
  $signalingEnvironment.TURN_CREDENTIAL_TTL = "10m"

  $postgresService = [ordered]@{
    environment = $postgresEnvironment
    volumes = @(@{
      type = "bind"
      source = Join-Path $projectRoot "deploy\postgres\10-remoteassist-roles.sh"
      target = "/docker-entrypoint-initdb.d/10-remoteassist-roles.sh"
      read_only = $true
    })
    networks = [ordered]@{ database = @{} }
  }
  $signalingService = [ordered]@{
    environment = $signalingEnvironment
    networks = [ordered]@{ default = @{}; database = @{} }
    expose = @("8080")
  }
  $migrationService = [ordered]@{
    environment = [ordered]@{ MIGRATION_DATABASE_URL = $settings.MIGRATION_DATABASE_URL; SIGNALING_DB_USER = $settings.SIGNALING_DB_USER }
    networks = [ordered]@{ database = @{} }
  }
  $adminService = [ordered]@{
    environment = [ordered]@{ ADMIN_DATABASE_URL = "" }
    entrypoint = @("/provision-admin")
    profiles = @("maintenance")
    networks = [ordered]@{ database = @{} }
  }
  $defaultCaddyPorts = @(
    [ordered]@{ target = 80; published = 80; protocol = "tcp" },
    [ordered]@{ target = 443; published = 443; protocol = "tcp" }
  )
  $caddyPorts = switch ($CaddyPortsMode) {
    "default" { $defaultCaddyPorts }
    "missing" { @() }
    "one-port" { @($defaultCaddyPorts[0]) }
    "wrong-published" { @($defaultCaddyPorts[0], [ordered]@{ target = 443; published = 444; protocol = "tcp" }) }
    "wrong-protocol" { @($defaultCaddyPorts[0], [ordered]@{ target = 443; published = 443; protocol = "udp" }) }
    "extra" { @($defaultCaddyPorts) + @([ordered]@{ target = 8443; published = 8443; protocol = "tcp" }) }
    default { throw "Unknown Caddy ports fixture mode '$CaddyPortsMode'." }
  }
  $caddyService = [ordered]@{
    environment = [ordered]@{ PUBLIC_DOMAIN = $settings.PUBLIC_DOMAIN }
    networks = [ordered]@{ default = @{} }
    healthcheck = [ordered]@{ test = @("CMD", "caddy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile") }
    ports = $caddyPorts
  }
  $caddyDataMounts = switch ($CaddyDataMode) {
    "volume" { ,@([ordered]@{ type = "volume"; source = "caddy_data"; target = "/data"; read_only = $false }) }
    "bind" { ,@([ordered]@{ type = "bind"; source = Join-Path $fixtureRoot "caddy-data"; target = "/data"; read_only = $false }) }
    "missing" { ,@() }
    "tmpfs" { ,@([ordered]@{ type = "tmpfs"; target = "/data" }) }
    "readonly" { ,@([ordered]@{ type = "volume"; source = "caddy_data"; target = "/data"; read_only = $true }) }
    "duplicate" { ,@(
      [ordered]@{ type = "volume"; source = "caddy_data"; target = "/data"; read_only = $false },
      [ordered]@{ type = "bind"; source = Join-Path $fixtureRoot "other-caddy-data"; target = "/data"; read_only = $false }
    ) }
    "empty-source" { ,@([ordered]@{ type = "volume"; source = ""; target = "/data"; read_only = $false }) }
    default { throw "Unknown Caddy /data mount fixture mode '$CaddyDataMode'." }
  }
  $caddyService.volumes = $caddyDataMounts
  if ($PublishedService -and $PortsMode -ne "missing") {
    switch ($PortsMode) {
      "null" { $ports = $null }
      "empty" { $ports = @() }
      "published" {
        $targetPort = if ($PublishedService -ceq "postgres") { 5432 } else { 8080 }
        $ports = @([ordered]@{ target = $targetPort; published = $targetPort; protocol = "tcp"; host_ip = "0.0.0.0" })
      }
      default { throw "Unknown published-port fixture mode." }
    }
    if ($PublishedService -ceq "postgres") { $postgresService.ports = $ports }
    elseif ($PublishedService -ceq "signaling") { $signalingService.ports = $ports }
    else { throw "Unsupported published-port fixture service." }
  }
  if ($ContainerNameService) {
    if ($ContainerNameService -ceq "postgres") { $postgresService.container_name = $ContainerNameValue }
    elseif ($ContainerNameService -ceq "signaling") { $signalingService.container_name = $ContainerNameValue }
    else { throw "Unsupported container-name fixture service." }
  }

  $coturnCommand = @(
    "--use-auth-secret", "--static-auth-secret=$($settings.TURN_SECRET)",
    "--listening-ip=172.30.218.2", "--relay-ip=172.30.218.2", "--external-ip=8.8.8.8/172.30.218.2",
    "--listening-port=3478", "--min-port=49152", "--max-port=49152"
  )
  $turnPorts = @(
    [ordered]@{ target = 3478; published = 3478; protocol = "tcp" },
    [ordered]@{ target = 3478; published = 3478; protocol = "udp" },
    [ordered]@{ target = 49152; published = 49152; protocol = "udp" }
  )
  $services = [ordered]@{
    postgres = $postgresService
    signaling = $signalingService
    "signaling-migrate" = $migrationService
    "signaling-admin" = $adminService
    caddy = $caddyService
    coturn = [ordered]@{
      command = $coturnCommand
      networks = [ordered]@{ turn = [ordered]@{ ipv4_address = "172.30.218.2" } }
      healthcheck = [ordered]@{ test = @("CMD", "turnutils_stunclient", "-p", "3478", "172.30.218.2") }
      ports = $turnPorts
    }
  }
  $configuration = [ordered]@{
    services = $services
    networks = [ordered]@{
      default = [ordered]@{ internal = $false }
      database = [ordered]@{ internal = $true }
      turn = [ordered]@{ internal = $false; ipam = [ordered]@{ config = @([ordered]@{ subnet = "172.30.218.0/28" }) } }
    }
  }
  return ConvertTo-Json -InputObject $configuration -Depth 20 -Compress
}

function Invoke-PublishedPortsVerifier(
  [string]$PublishedService = "",
  [string]$PortsMode = "missing",
  [string]$ContainerNameService = "",
  [string]$ContainerNameValue = "",
  [string]$CaddyPortsMode = "default",
  [string]$CaddyDataMode = "volume"
) {
  $global:REMOTEASSIST_PUBLISHED_PORT_CONFIG = New-TestRenderedComposeJson $PublishedService $PortsMode $ContainerNameService $ContainerNameValue $CaddyPortsMode $CaddyDataMode
  $global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS = 0
  $failureMessage = $null
  try {
    & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  } catch {
    $failureMessage = [string]$_.Exception.Message
  }
  if ($global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS -ne 1) {
    throw "Published-port fixture expected exactly one synthetic Compose render call, got $global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS."
  }
  return $failureMessage
}

function Assert-TestEnvAclRejected([string]$CaseName) {
  if (!$isWindowsPlatform) { return }
  $verifier = Join-Path $PSScriptRoot "verify-deploy-config.ps1"
  $before = Get-TestEnvFileSddl $envFile
  $sentinelPath = Join-Path $fixtureRoot ("docker-called-" + $CaseName + ".txt")
  $sentinelVariable = "REMOTEASSIST_ACL_TEST_DOCKER_SENTINEL"
  $previousSentinel = [Environment]::GetEnvironmentVariable($sentinelVariable, "Process")
  $oldDocker = Get-Item Function:\docker -ErrorAction SilentlyContinue
  $failureMessage = $null
  try {
    [Environment]::SetEnvironmentVariable($sentinelVariable, $sentinelPath, "Process")
    function global:docker {
      [System.IO.File]::WriteAllText($env:REMOTEASSIST_ACL_TEST_DOCKER_SENTINEL, "called", [System.Text.UTF8Encoding]::new($false))
      throw "synthetic docker call $($envFile) {{SECRET_acl_sentinel}}"
    }
    try {
      & $verifier -EnvFile $envFile
    } catch {
      $failureMessage = [string]$_.Exception.Message
    }
  } finally {
    [Environment]::SetEnvironmentVariable($sentinelVariable, $previousSentinel, "Process")
    if ($oldDocker) {
      Set-Item Function:\docker -Value $oldDocker.ScriptBlock
    } else {
      Remove-Item Function:\docker -ErrorAction SilentlyContinue
    }
  }
  if ([string]::IsNullOrWhiteSpace($failureMessage)) {
    throw "The verifier accepted $CaseName env-file ACLs."
  }
  if ($failureMessage -notmatch '(?i)(ACL|access|permission|inherit)') {
    throw "The verifier rejected $CaseName for a non-ACL reason: $failureMessage"
  }
  if ($failureMessage -match '{{SECRET_acl_sentinel}}') {
    throw "The $CaseName ACL rejection exposed a synthetic secret."
  }
  if (Test-Path -LiteralPath $sentinelPath -PathType Leaf) {
    throw "The verifier contacted Docker before rejecting $CaseName env-file ACLs."
  }
  $after = Get-TestEnvFileSddl $envFile
  if ($before -cne $after) {
    throw "The verifier modified the $CaseName env-file ACL while checking it."
  }
  Write-Host "PASS $CaseName env-file ACL is rejected before Docker without changing permissions"
}

function Invoke-DeployConfigTimeoutFixture([string]$DockerPath, [string]$HarnessPath, [string]$TimeoutEnvFile, [string]$TimeoutComposeFile, [string]$CallLog, [string]$TimeoutValue = "1") {
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$HarnessPath`""
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["PATH"] = (Split-Path -Parent $DockerPath) + [System.IO.Path]::PathSeparator + $env:PATH
  $startInfo.EnvironmentVariables["REMOTEASSIST_VERIFY_TIMEOUT_WRAPPER"] = (Join-Path $PSScriptRoot "verify-deploy-config.ps1")
  $startInfo.EnvironmentVariables["REMOTEASSIST_VERIFY_TIMEOUT_ENV"] = $TimeoutEnvFile
  $startInfo.EnvironmentVariables["REMOTEASSIST_VERIFY_TIMEOUT_COMPOSE"] = $TimeoutComposeFile
  $startInfo.EnvironmentVariables["REMOTEASSIST_VERIFY_TIMEOUT_LOG"] = $CallLog
  $startInfo.EnvironmentVariables["REMOTEASSIST_VERIFY_TIMEOUT_VALUE"] = $TimeoutValue

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    if (!$process.Start()) { throw "Could not start the bounded deployment-config fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) {
      try { $process.Kill() } catch { }
      $null = $process.WaitForExit(2000)
    }
    $clock.Stop()
    $stdout = if ($stdoutTask.Wait(1000)) { $stdoutTask.GetAwaiter().GetResult().Trim() } else { "" }
    $stderr = if ($stderrTask.Wait(1000)) { $stderrTask.GetAwaiter().GetResult().Trim() } else { "" }
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      ElapsedMilliseconds = $clock.ElapsedMilliseconds
      Stdout = $stdout
      Stderr = $stderr
    }
  } finally {
    $process.Dispose()
  }
}

New-Item -ItemType Directory -Path $fixtureRoot | Out-Null
try {
  $initialEnvContent = if ($AclOnly) { @("SYNTHETIC_ACL_MARKER=do-not-display") } else { $fixture }
  [System.IO.File]::WriteAllLines($envFile, $initialEnvContent, [System.Text.UTF8Encoding]::new($false))
  if ($isWindowsPlatform) {
    # A newly created file inherits the temp-directory ACL. Prove that the
    # verifier rejects that shape before tightening the fixture for the
    # normal-path validation below.
    Assert-TestEnvAclRejected "inherited"
    Set-TestProtectedEnvFileAcl $envFile

    # The guard must reject every other principal before Docker is queried.
    Set-TestExtraPrincipalEnvFileAcl $envFile
    Assert-TestEnvAclRejected "extra-principal"
    Set-TestProtectedEnvFileAcl $envFile
  }
  if ($PublishedPortsOnly) {
    if ($isWindowsPlatform) { Set-TestProtectedEnvFileAcl $envFile }
    $oldDocker = Get-Item Function:\docker -ErrorAction SilentlyContinue
    $oldConfigJson = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_CONFIG -Scope Global -ErrorAction SilentlyContinue
    $oldDockerCalls = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS -Scope Global -ErrorAction SilentlyContinue
    $oldLastExitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
    try {
      function global:docker {
        $global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS++
        $global:LASTEXITCODE = 0
        Write-Output $global:REMOTEASSIST_PUBLISHED_PORT_CONFIG
      }

      foreach ($case in @(
        @{ Name = "ports property omitted"; Service = ""; Mode = "missing" },
        @{ Name = "postgres ports null"; Service = "postgres"; Mode = "null" },
        @{ Name = "signaling empty ports with internal expose"; Service = "signaling"; Mode = "empty" }
      )) {
        $failure = Invoke-PublishedPortsVerifier $case.Service $case.Mode
        if ($failure) { throw "$($case.Name) was rejected: $failure" }
        Write-Host "PASS $($case.Name) remains valid"
      }

      foreach ($serviceName in @("postgres", "signaling")) {
        $failure = Invoke-PublishedPortsVerifier $serviceName "published"
        $expected = "$serviceName must not publish host ports."
        if ($failure -cne $expected) {
          throw "$serviceName published host ports were not rejected with the fixed message '$expected'; received '$failure'."
        }
        Write-Host "PASS $serviceName published host ports are rejected"
      }
      Write-Host "PASS PostgreSQL/signaling published-port guard synthetic fixture 5/5"
    } finally {
      if ($oldDocker) { Set-Item Function:\docker -Value $oldDocker.ScriptBlock }
      else { Remove-Item Function:\docker -ErrorAction SilentlyContinue }
      foreach ($name in @("REMOTEASSIST_PUBLISHED_PORT_CONFIG", "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS", "LASTEXITCODE")) {
        $old = switch ($name) {
          "REMOTEASSIST_PUBLISHED_PORT_CONFIG" { $oldConfigJson }
          "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS" { $oldDockerCalls }
          "LASTEXITCODE" { $oldLastExitCode }
        }
        if ($old) { Set-Variable -Name $name -Scope Global -Value $old.Value }
        else { Remove-Variable -Name $name -Scope Global -ErrorAction SilentlyContinue }
      }
    }
    return
  }
  if ($CaddyPortsOnly) {
    if ($isWindowsPlatform) { Set-TestProtectedEnvFileAcl $envFile }
    $oldDocker = Get-Item Function:\docker -ErrorAction SilentlyContinue
    $oldConfigJson = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_CONFIG -Scope Global -ErrorAction SilentlyContinue
    $oldDockerCalls = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS -Scope Global -ErrorAction SilentlyContinue
    $oldLastExitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
    try {
      function global:docker {
        $global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS++
        $global:LASTEXITCODE = 0
        Write-Output $global:REMOTEASSIST_PUBLISHED_PORT_CONFIG
      }

      $failure = Invoke-PublishedPortsVerifier "" "missing" "" "" "default"
      if ($failure) { throw "Default TCP 80/443 Caddy port mapping was rejected: $failure" }
      Write-Host "PASS Caddy TCP ports 80 and 443 with matching host/container ports are accepted"

      foreach ($case in @(
        @{ Name = "missing Caddy port mapping"; Mode = "missing" },
        @{ Name = "Caddy has only one port mapping"; Mode = "one-port" },
        @{ Name = "Caddy HTTPS published port mismatch"; Mode = "wrong-published" },
        @{ Name = "Caddy HTTPS wrong protocol"; Mode = "wrong-protocol" },
        @{ Name = "Caddy has an extra published port"; Mode = "extra" }
      )) {
        $failure = Invoke-PublishedPortsVerifier "" "missing" "" "" $case.Mode
        $expected = "Caddy must publish only TCP ports 80 and 443 with matching host and container port numbers."
        if ($failure -cne $expected) {
          throw "$($case.Name) was not rejected with the fixed message '$expected'; received '$failure'."
        }
        foreach ($sensitiveValue in @($envFile, $postgresPassword, $signalingPassword, $jwtSecret, $turnSecret)) {
          if ($failure.Contains($sensitiveValue)) { throw "$($case.Name) rejection exposed an env path or secret." }
        }
        Write-Host "PASS $($case.Name) is rejected with the fixed Caddy ports error"
      }
      Write-Host "PASS Caddy published-ports synthetic fixture 6/6"
    } finally {
      if ($oldDocker) { Set-Item Function:\docker -Value $oldDocker.ScriptBlock }
      else { Remove-Item Function:\docker -ErrorAction SilentlyContinue }
      foreach ($name in @("REMOTEASSIST_PUBLISHED_PORT_CONFIG", "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS", "LASTEXITCODE")) {
        $old = switch ($name) {
          "REMOTEASSIST_PUBLISHED_PORT_CONFIG" { $oldConfigJson }
          "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS" { $oldDockerCalls }
          "LASTEXITCODE" { $oldLastExitCode }
        }
        if ($old) { Set-Variable -Name $name -Scope Global -Value $old.Value }
        else { Remove-Variable -Name $name -Scope Global -ErrorAction SilentlyContinue }
      }
    }
    return
  }
  if ($CaddyDataMountOnly) {
    if ($isWindowsPlatform) { Set-TestProtectedEnvFileAcl $envFile }
    $oldDocker = Get-Item Function:\docker -ErrorAction SilentlyContinue
    $oldConfigJson = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_CONFIG -Scope Global -ErrorAction SilentlyContinue
    $oldDockerCalls = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS -Scope Global -ErrorAction SilentlyContinue
    $oldLastExitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
    try {
      function global:docker {
        $global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS++
        $global:LASTEXITCODE = 0
        Write-Output $global:REMOTEASSIST_PUBLISHED_PORT_CONFIG
      }

      foreach ($mode in @("volume", "bind")) {
        $failure = Invoke-PublishedPortsVerifier "" "missing" "" "" "default" $mode
        if ($failure) { throw "Caddy /data mount mode '$mode' was rejected: $failure" }
        Write-Host "PASS writable Caddy /data $mode mount is accepted"
      }

      $expected = "Caddy must have one writable persistent mount at /data for certificate state."
      foreach ($mode in @("missing", "tmpfs", "readonly", "duplicate", "empty-source")) {
        $failure = Invoke-PublishedPortsVerifier "" "missing" "" "" "default" $mode
        if ($failure -cne $expected) {
          throw "Caddy /data mount mode '$mode' was not rejected with the fixed message '$expected'; received '$failure'."
        }
        foreach ($sensitiveValue in @($envFile, $postgresPassword, $signalingPassword, $jwtSecret, $turnSecret)) {
          if ($failure.Contains($sensitiveValue)) { throw "Caddy /data mount mode '$mode' rejection exposed an env path or secret." }
        }
        Write-Host "PASS invalid Caddy /data mount mode '$mode' is rejected with a fixed message"
      }
      Write-Host "PASS Caddy persistent-data-mount synthetic fixture 7/7"
    } finally {
      if ($oldDocker) { Set-Item Function:\docker -Value $oldDocker.ScriptBlock }
      else { Remove-Item Function:\docker -ErrorAction SilentlyContinue }
      foreach ($name in @("REMOTEASSIST_PUBLISHED_PORT_CONFIG", "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS", "LASTEXITCODE")) {
        $old = switch ($name) {
          "REMOTEASSIST_PUBLISHED_PORT_CONFIG" { $oldConfigJson }
          "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS" { $oldDockerCalls }
          "LASTEXITCODE" { $oldLastExitCode }
        }
        if ($old) { Set-Variable -Name $name -Scope Global -Value $old.Value }
        else { Remove-Variable -Name $name -Scope Global -ErrorAction SilentlyContinue }
      }
    }
    return
  }
  if ($ContainerNameOnly) {
    if ($isWindowsPlatform) { Set-TestProtectedEnvFileAcl $envFile }
    $oldDocker = Get-Item Function:\docker -ErrorAction SilentlyContinue
    $oldConfigJson = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_CONFIG -Scope Global -ErrorAction SilentlyContinue
    $oldDockerCalls = Get-Variable -Name REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS -Scope Global -ErrorAction SilentlyContinue
    $oldLastExitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
    try {
      function global:docker {
        $global:REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS++
        $global:LASTEXITCODE = 0
        Write-Output $global:REMOTEASSIST_PUBLISHED_PORT_CONFIG
      }

      $baselineFailure = Invoke-PublishedPortsVerifier
      if ($baselineFailure) { throw "The unconfigured Compose fixture was rejected: $baselineFailure" }
      Write-Host "PASS services without fixed container names remain valid"

      $emptyNameFailure = Invoke-PublishedPortsVerifier "postgres" "missing" "postgres" ""
      if ($emptyNameFailure) { throw "An empty container_name was rejected: $emptyNameFailure" }
      Write-Host "PASS an empty container_name remains valid"

      foreach ($serviceName in @("postgres", "signaling")) {
        $failure = Invoke-PublishedPortsVerifier "" "missing" $serviceName "remoteassist-fixed-name"
        $expected = "Compose services must not set container_name; use the Compose project name to isolate deployments."
        if ($failure -cne $expected) {
          throw "$serviceName fixed container_name was not rejected with the fixed message '$expected'; received '$failure'."
        }
        foreach ($sensitiveValue in @($envFile, $postgresPassword, $signalingPassword, $jwtSecret, $turnSecret)) {
          if ($failure.Contains($sensitiveValue)) { throw "$serviceName container_name rejection exposed a path or environment secret." }
        }
        Write-Host "PASS $serviceName fixed container_name is rejected with a safe fixed message"
      }
      Write-Host "PASS fixed container-name guard synthetic fixture 4/4"
    } finally {
      if ($oldDocker) { Set-Item Function:\docker -Value $oldDocker.ScriptBlock }
      else { Remove-Item Function:\docker -ErrorAction SilentlyContinue }
      foreach ($name in @("REMOTEASSIST_PUBLISHED_PORT_CONFIG", "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS", "LASTEXITCODE")) {
        $old = switch ($name) {
          "REMOTEASSIST_PUBLISHED_PORT_CONFIG" { $oldConfigJson }
          "REMOTEASSIST_PUBLISHED_PORT_DOCKER_CALLS" { $oldDockerCalls }
          "LASTEXITCODE" { $oldLastExitCode }
        }
        if ($old) { Set-Variable -Name $name -Scope Global -Value $old.Value }
        else { Remove-Variable -Name $name -Scope Global -ErrorAction SilentlyContinue }
      }
    }
    return
  }
  if ($DockerTimeoutOnly) {
    if ($isWindowsPlatform) { Set-TestProtectedEnvFileAcl $envFile }
    $timeoutComposeFile = Join-Path $fixtureRoot "timeout-compose.yml"
    $timeoutDockerBin = Join-Path $fixtureRoot "docker-bin"
    $timeoutDockerSource = Join-Path $fixtureRoot "timeout-docker.cs"
    $timeoutDockerPath = Join-Path $timeoutDockerBin "docker.exe"
    $timeoutCallLog = Join-Path $fixtureRoot "timeout-docker-calls.log"
    $timeoutHarnessPath = Join-Path $fixtureRoot "invoke-verify-timeout.ps1"
    New-Item -ItemType Directory -Path $timeoutDockerBin -Force | Out-Null
    [System.IO.File]::WriteAllText($timeoutComposeFile, "services: {}`n", [System.Text.UTF8Encoding]::new($false))

    $timeoutDockerCode = @'
using System;
using System.IO;
using System.Text;
using System.Threading;

public static class RemoteAssistVerifyTimeoutDocker {
  public static int Main(string[] args) {
    string log = Environment.GetEnvironmentVariable("REMOTEASSIST_VERIFY_TIMEOUT_LOG");
    File.AppendAllText(log, String.Join("\t", args) + Environment.NewLine, new UTF8Encoding(false));
    Console.WriteLine("SYNTHETIC_VERIFY_TIMEOUT_STDOUT_SECRET_8c41");
    Console.Error.WriteLine("SYNTHETIC_VERIFY_TIMEOUT_STDERR_SECRET_2a77");
    Thread.Sleep(TimeSpan.FromMinutes(1));
    return 0;
  }
}
'@
    [System.IO.File]::WriteAllText($timeoutDockerSource, $timeoutDockerCode, [System.Text.UTF8Encoding]::new($false))
    $compilerCandidates = @(
      (Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
      (Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe")
    )
    $csharpCompiler = $compilerCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (!$csharpCompiler) { throw "The .NET Framework compiler required for the synthetic Docker executable is unavailable." }
    $compileOutput = @(& $csharpCompiler /nologo /target:exe ("/out:" + $timeoutDockerPath) $timeoutDockerSource 2>&1)
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $timeoutDockerPath -PathType Leaf)) {
      throw ("Could not compile the synthetic Docker timeout executable: " + [string]::Join("`n", [string[]]$compileOutput))
    }
    $timeoutHarness = @'
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
try {
  $timeoutValue = if ([string]::IsNullOrWhiteSpace($env:REMOTEASSIST_VERIFY_TIMEOUT_VALUE)) { "1" } else { $env:REMOTEASSIST_VERIFY_TIMEOUT_VALUE }
  & $env:REMOTEASSIST_VERIFY_TIMEOUT_WRAPPER `
    -EnvFile $env:REMOTEASSIST_VERIFY_TIMEOUT_ENV `
    -ComposeFile $env:REMOTEASSIST_VERIFY_TIMEOUT_COMPOSE `
    -ProjectName timeout_fixture -DockerTimeoutSeconds $timeoutValue
  exit 0
} catch {
  Write-Output ("FIXTURE_ERROR: " + $_.Exception.Message)
  exit 7
}
'@
    [System.IO.File]::WriteAllText($timeoutHarnessPath, $timeoutHarness, [System.Text.UTF8Encoding]::new($false))
    $timeoutResult = Invoke-DeployConfigTimeoutFixture $timeoutDockerPath $timeoutHarnessPath $envFile $timeoutComposeFile $timeoutCallLog
    if ($timeoutResult.TimedOut -or $timeoutResult.ExitCode -ne 7) {
      throw "Deployment-config timeout fixture did not return a bounded verifier failure: elapsed=$($timeoutResult.ElapsedMilliseconds)ms exit=$($timeoutResult.ExitCode) stdout=$($timeoutResult.Stdout) stderr=$($timeoutResult.Stderr)"
    }
    if (![string]::IsNullOrEmpty($timeoutResult.Stderr)) { throw "Deployment-config timeout fixture emitted unexpected stderr: $($timeoutResult.Stderr)" }
    if (!$timeoutResult.Stdout.Contains("compose_config_query_timeout")) { throw "Deployment-config timeout omitted the fixed compose_config_query_timeout category: $($timeoutResult.Stdout)" }
    if ($timeoutResult.Stdout.Contains("SYNTHETIC_VERIFY_TIMEOUT_STDOUT_SECRET_8c41") -or $timeoutResult.Stdout.Contains("SYNTHETIC_VERIFY_TIMEOUT_STDERR_SECRET_2a77")) { throw "Deployment-config timeout leaked Docker diagnostics." }
    if ($timeoutResult.ElapsedMilliseconds -ge 8000) { throw "Deployment-config timeout exceeded the bounded query and cleanup window: $($timeoutResult.ElapsedMilliseconds)ms" }
    if (!(Test-Path -LiteralPath $timeoutCallLog -PathType Leaf)) { throw "Deployment-config timeout did not invoke the fake Docker CLI." }
    $timeoutCalls = @([System.IO.File]::ReadAllLines($timeoutCallLog) | Where-Object { $_ })
    if ($timeoutCalls.Count -ne 1 -or $timeoutCalls[0] -notmatch '(?i)^compose\s+.*config\s+--format\s+json') { throw "Deployment-config timeout issued unexpected Docker calls: $($timeoutCalls -join '; ')" }
    if ($timeoutCalls[0] -notmatch [regex]::Escape($envFile) -or $timeoutCalls[0] -notmatch [regex]::Escape($timeoutComposeFile) -or $timeoutCalls[0] -notmatch '(?i)timeout_fixture') { throw "Deployment-config timeout did not preserve selected env/Compose/project arguments: $($timeoutCalls[0])" }
    Write-Host "PASS Docker Compose config timeout is bounded, fixed, redacted, and preserves selection arguments"

    foreach ($invalidTimeout in @("0", "301")) {
      $invalidCallLog = Join-Path $fixtureRoot ("invalid-timeout-{0}.log" -f $invalidTimeout)
      $invalidResult = Invoke-DeployConfigTimeoutFixture $timeoutDockerPath $timeoutHarnessPath $envFile $timeoutComposeFile $invalidCallLog $invalidTimeout
      if ($invalidResult.TimedOut -or $invalidResult.ExitCode -eq 0) { throw "DockerTimeoutSeconds=$invalidTimeout was accepted or did not return in bounds." }
      if ((Test-Path -LiteralPath $invalidCallLog -PathType Leaf) -and [System.IO.File]::ReadAllText($invalidCallLog)) { throw "Docker was contacted before rejecting DockerTimeoutSeconds=$invalidTimeout." }
    }
    Write-Host "PASS DockerTimeoutSeconds rejects values outside 1..300 before Docker"
    return
  }
  if ($AclOnly) {
    if (!$isWindowsPlatform) {
      Write-Host "SKIP Windows env-file ACL fixtures on non-Windows PowerShell"
      return
    }
    $failureMessage = $null
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $failureMessage = [string]$_.Exception.Message
    }
    if ($failureMessage -cne "PUBLIC_DOMAIN is empty or still contains a template value.") {
      throw "The private env-file ACL did not reach configuration validation: $failureMessage"
    }
    if ($failureMessage.Contains("SYNTHETIC_ACL_MARKER")) {
      throw "The private env-file fixture marker appeared in the validation error."
    }
    Write-Host "PASS private env-file ACL reaches configuration validation without calling Docker"
    return
  }
  & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  if ($LASTEXITCODE -ne 0) {
    throw "Valid synthetic deployment configuration failed with exit code $LASTEXITCODE."
  }
  Write-Host "PASS valid synthetic deployment configuration"

  if (!$isWindowsPlatform) {
    Write-Host "SKIP Windows env-file ACL fixtures on non-Windows PowerShell"
  }

  $version = "fixture-" + [Guid]::NewGuid().ToString("N")
  $versionFixture = @($fixture | ForEach-Object {
    if ($_ -like "REMOTEASSIST_VERSION=*") { "REMOTEASSIST_VERSION=$version" } else { $_ }
  })
  [System.IO.File]::WriteAllLines($envFile, $versionFixture, [System.Text.UTF8Encoding]::new($false))
  $hadVersionEnvironment = Test-Path Env:REMOTEASSIST_VERSION
  $previousVersionEnvironment = [Environment]::GetEnvironmentVariable("REMOTEASSIST_VERSION", "Process")
  try {
    Remove-Item Env:REMOTEASSIST_VERSION -ErrorAction SilentlyContinue
    $composeFile = Join-Path $projectRoot "deploy\docker-compose.yml"
    $renderedCompose = & docker compose --project-directory (Join-Path $projectRoot "deploy") --env-file $envFile -f $composeFile --profile maintenance config --format json 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Could not render the synthetic server-version Compose configuration (exit $LASTEXITCODE)." }
    $renderedConfig = ($renderedCompose -join "`n") | ConvertFrom-Json -ErrorAction Stop
    foreach ($serviceName in @("signaling", "signaling-migrate", "signaling-admin")) {
      $buildArgs = $renderedConfig.services.$serviceName.build.args
      $versionArgument = $buildArgs.PSObject.Properties | Where-Object { $_.Name -ceq "REMOTEASSIST_VERSION" } | Select-Object -First 1
      if (!$versionArgument -or [string]$versionArgument.Value -cne $version) {
        throw "The $serviceName image build must receive the same REMOTEASSIST_VERSION from the selected env file."
      }
    }
    Write-Host "PASS signaling and migration images render the same REMOTEASSIST_VERSION"
  } finally {
    if ($hadVersionEnvironment) {
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_VERSION", $previousVersionEnvironment, "Process")
    } else {
      Remove-Item Env:REMOTEASSIST_VERSION -ErrorAction SilentlyContinue
    }
  }
  [System.IO.File]::WriteAllLines($envFile, $fixture, [System.Text.UTF8Encoding]::new($false))

  $privateProxyFixture = @($fixture | ForEach-Object {
    if ($_ -like "TRUSTED_PROXY_CIDRS=*") {
      "TRUSTED_PROXY_CIDRS=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fd12:3456:789a::/48"
    } else {
      $_
    }
  })
  [System.IO.File]::WriteAllLines($envFile, $privateProxyFixture, [System.Text.UTF8Encoding]::new($false))
  & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  if ($LASTEXITCODE -ne 0) { throw "Private trusted proxy CIDRs failed validation (exit $LASTEXITCODE)." }
  Write-Host "PASS RFC1918 and IPv6 unique-local trusted proxy CIDRs"

  $composeText = [System.IO.File]::ReadAllText((Join-Path $projectRoot "deploy\docker-compose.yml"))
  $hookMountPattern = '(?m)^[\t ]*- \./postgres/10-remoteassist-roles\.sh:/docker-entrypoint-initdb\.d/10-remoteassist-roles\.sh:ro\r?\n'
  $composeWithoutRoleHook = [regex]::Replace($composeText, $hookMountPattern, "", 1)
  if ($composeWithoutRoleHook -ceq $composeText) {
    throw "Could not construct the negative PostgreSQL role-hook Compose fixture."
  }
  $negativeComposeFile = Join-Path $fixtureRoot "docker-compose-without-role-hook.yml"
  [System.IO.File]::WriteAllText($negativeComposeFile, $composeWithoutRoleHook, [System.Text.UTF8Encoding]::new($false))
  $missingRoleHookRejected = $false
  try {
    & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile -ComposeFile $negativeComposeFile
  } catch {
    $missingRoleHookRejected = $_.Exception.Message -like "*PostgreSQL must have the read-only roles initialization hook mounted*"
    if (!$missingRoleHookRejected) { Write-Host "Expected missing role-hook mount rejection, received '$($_.Exception.Message)'" }
  }
  if (!$missingRoleHookRejected) { throw "The verifier did not reject a Compose config without the PostgreSQL role hook mount." }
  Write-Host "PASS PostgreSQL role-hook bind mount is required"

  $emptyStunFixture = @($fixture | Where-Object { $_ -notmatch '^STUN_URLS=' }) + "STUN_URLS="
  [System.IO.File]::WriteAllLines($envFile, $emptyStunFixture, [System.Text.UTF8Encoding]::new($false))
  & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  if ($LASTEXITCODE -ne 0) { throw "An empty optional STUN configuration failed validation." }
  Write-Host "PASS empty STUN configuration keeps public STUN disabled"

  $recoveryFixture = @($fixture | ForEach-Object {
    if ($_ -like "POSTGRES_DB=*") { "POSTGRES_DB=remoteassist_restore" }
    elseif ($_ -like "MIGRATION_DATABASE_URL=*") { "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist_restore?sslmode=disable" }
    elseif ($_ -like "DATABASE_URL=*") { "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist_restore?sslmode=disable" }
    else { $_ }
  })
  [System.IO.File]::WriteAllLines($envFile, $recoveryFixture, [System.Text.UTF8Encoding]::new($false))
  & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  if ($LASTEXITCODE -ne 0) { throw "Separate empty recovery database configuration failed (exit $LASTEXITCODE)." }
  Write-Host "PASS separate recovery database configuration"

  foreach ($query in @(
    "dbname=zz_unexpected_database", "%64bname=zz_unexpected_database",
    "host=zz-unexpected.invalid", "%68ost=zz-unexpected.invalid", "hostaddr=127.0.0.1", "port=6543",
    "user=zz_unexpected_role", "password=zz_test_only_value", "service=unexpected", "servicefile=unexpected",
    "options=-csearch_path%3Dunexpected", "sslmode=disable&sslmode=require", "sslmode=disable&%73slmode=require",
    "connect_timeout=1&connect_timeout=2", "SSLmode=disable", "sslmode", "sslmode=disable;host=unexpected",
    "sslmode=disable&&connect_timeout=2", "sslmode=disable&", "%GG=unexpected"
  )) {
    foreach ($setting in @("DATABASE_URL", "MIGRATION_DATABASE_URL")) {
      $queryOverrideFixture = @($fixture | ForEach-Object {
        if ($_ -like "$setting=*") { ($_ -split '\?', 2)[0] + "?" + $query } else { $_ }
      })
      [System.IO.File]::WriteAllLines($envFile, $queryOverrideFixture, [System.Text.UTF8Encoding]::new($false))
      $queryRejected = $false
      try {
        & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
      } catch {
        $queryRejected = $_.Exception.Message -like "*$setting query options must be unique supported non-routing settings*"
        if (!$queryRejected) { throw }
      }
      if (!$queryRejected) { throw "$setting accepted an unsafe PostgreSQL query option." }
    }
  }
  Write-Host "PASS PostgreSQL query routing, credential overrides and ambiguous options are rejected"

  foreach ($databasePath in @("ignored/../remoteassist", "%2E/remoteassist", "/remoteassist")) {
    foreach ($setting in @("DATABASE_URL", "MIGRATION_DATABASE_URL")) {
      $noncanonicalFixture = @($fixture | ForEach-Object {
        if ($_ -like "$setting=*") { [regex]::Replace($_, '/remoteassist\?', "/$databasePath`?") } else { $_ }
      })
      [System.IO.File]::WriteAllLines($envFile, $noncanonicalFixture, [System.Text.UTF8Encoding]::new($false))
      $pathRejected = $false
      try {
        & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
      } catch {
        $pathRejected = $_.Exception.Message -like "*$setting must use a canonical PostgreSQL database URL path*"
        if (!$pathRejected) { throw }
      }
      if (!$pathRejected) { throw "$setting accepted a PostgreSQL URL path that differs from Go parsing." }
    }
  }
  Write-Host "PASS PostgreSQL paths that disagree with Go URL parsing are rejected"

  $supportedQuery = "sslmode=verify-full&connect_timeout=7&sslcert=%2Ftls%2Fclient.crt&sslkey=%2Ftls%2Fclient.key&sslrootcert=%2Ftls%2Fca.crt&sslinline=false&sslsni=1&application_name=remoteassist+test&fallback_application_name=remoteassist"
  $tlsOptionFixture = @($fixture | ForEach-Object {
    if ($_ -match '^(DATABASE_URL|MIGRATION_DATABASE_URL)=') { ($_ -split '\?', 2)[0] + "?" + $supportedQuery } else { $_ }
  })
  [System.IO.File]::WriteAllLines($envFile, $tlsOptionFixture, [System.Text.UTF8Encoding]::new($false))
  & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  if ($LASTEXITCODE -ne 0) { throw "Supported PostgreSQL TLS, timeout or application-name options failed deployment validation." }
  Write-Host "PASS supported PostgreSQL TLS, timeout and application-name options pass deployment validation"

  $defaultUdpFixture = @($fixture | Where-Object { $_ -notmatch '^TURN_URLS=' }) + "TURN_URLS=turn:lan-config-test.invalid:3478"
  [System.IO.File]::WriteAllLines($envFile, $defaultUdpFixture, [System.Text.UTF8Encoding]::new($false))
  & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
  if ($LASTEXITCODE -ne 0) { throw "A TURN URL using default UDP transport failed validation (exit $LASTEXITCODE)." }
  Write-Host "PASS TURN URL without transport query defaults to UDP"

  [System.IO.File]::WriteAllLines($envFile, $fixture, [System.Text.UTF8Encoding]::new($false))
  foreach ($case in @(
    @{ Name = "PUBLIC_BASE_URL host mismatch"; Key = "PUBLIC_BASE_URL"; Line = "PUBLIC_BASE_URL=https://different-domain.invalid"; Message = "PUBLIC_BASE_URL host must match PUBLIC_DOMAIN" },
    @{ Name = "localhost production domain"; Key = "PUBLIC_DOMAIN"; Line = "PUBLIC_DOMAIN=localhost"; Message = "PUBLIC_BASE_URL host must match PUBLIC_DOMAIN" },
    @{ Name = "malformed application origin"; Key = "APP_ORIGINS"; Line = "APP_ORIGINS=https://lan-config-test.invalid/private/path"; Message = "APP_ORIGINS contains a malformed or unsupported application origin" },
    @{ Name = "wildcard application origin"; Key = "APP_ORIGINS"; Line = "APP_ORIGINS=*"; Message = "APP_ORIGINS must use exact origins" },
    @{ Name = "malformed STUN URL"; Key = "STUN_URLS"; Line = "STUN_URLS=https://stun.example.test"; Message = "STUN_URLS must contain comma-separated stun: or stuns: URLs" },
    @{ Name = "malformed additional TURN URL"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:lan-config-test.invalid:3478?transport=udp,turn:bad url:3478?transport=tcp"; Message = "Each TURN_URLS entry must use the supported" },
    @{ Name = "TLS TURN URL without TLS listener"; Key = "TURN_URLS"; Line = "TURN_URLS=turns:lan-config-test.invalid:5349?transport=tcp"; Message = "Each TURN_URLS entry must use the supported" },
    @{ Name = "unsupported TURN port"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:lan-config-test.invalid:5349?transport=udp"; Message = "Each TURN_URLS entry must use the supported" },
    @{ Name = "invalid TURN hostname"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:..:3478?transport=udp"; Message = "Each TURN_URLS entry must use the supported" },
    @{ Name = "uppercase TURN transport value"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:lan-config-test.invalid:3478?transport=UDP"; Message = "TURN_URLS transport query must use the lowercase" },
    @{ Name = "uppercase TURN transport key"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:lan-config-test.invalid:3478?Transport=udp"; Message = "TURN_URLS transport query must use the lowercase" },
    @{ Name = "TCP-only TURN configuration"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:lan-config-test.invalid:3478?transport=tcp"; Message = "TURN_URLS must advertise at least one UDP listener" },
    @{ Name = "empty TURN URL configuration"; Key = "TURN_URLS"; Line = "TURN_URLS="; Message = "TURN_URLS is empty or still contains a template value" },
    @{ Name = "empty TURN URL list entry"; Key = "TURN_URLS"; Line = "TURN_URLS=turn:lan-config-test.invalid:3478?transport=udp,"; Message = "TURN_URLS must contain comma-separated TURN URLs without empty entries" },
    @{ Name = "invalid trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=172.16.0.0"; Message = "TRUSTED_PROXY_CIDRS contains an invalid or unrestricted CIDR range" },
    @{ Name = "unrestricted trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=0.0.0.0/0"; Message = "TRUSTED_PROXY_CIDRS contains an invalid or unrestricted CIDR range" },
    @{ Name = "unrestricted IPv6 trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=::/0"; Message = "TRUSTED_PROXY_CIDRS contains an invalid or unrestricted CIDR range" },
    @{ Name = "broad public trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=0.0.0.0/1"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "broad IPv6 trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=::/1"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "public IPv4 trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=8.8.8.0/24"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "trusted proxy CIDR overlapping public IPv4"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=172.16.0.0/11"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "trusted proxy CIDR spanning private and public IPv4"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=192.168.0.0/15"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "public IPv6 trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=2001:4860::/32"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "IPv6 link-local trusted proxy CIDR"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=fe80::/10"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "mixed private and public trusted proxy CIDRs"; Key = "TRUSTED_PROXY_CIDRS"; Line = "TRUSTED_PROXY_CIDRS=172.16.0.0/12,8.8.8.0/24"; Message = "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks" },
    @{ Name = "external database host"; Key = "DATABASE_URL"; Line = "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@external-postgres:5432/remoteassist?sslmode=disable"; Message = "DATABASE_URL must target the Compose PostgreSQL service" },
    @{ Name = "database name omitted"; Key = "DATABASE_URL"; Line = "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/?sslmode=disable"; Message = "DATABASE_URL must name a nonempty PostgreSQL database" },
    @{ Name = "connection-string-shaped database name"; Key = "DATABASE_URL"; Line = "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/host%3Devil?sslmode=disable"; Message = "DATABASE_URL must not name a libpq connection string" },
    @{ Name = "database role mismatch"; Key = "DATABASE_URL"; Line = "DATABASE_URL=postgres://other:$signalingPassword@postgres:5432/remoteassist?sslmode=disable"; Message = "DATABASE_URL credentials must match its dedicated database role and password" },
    @{ Name = "database password mismatch"; Key = "DATABASE_URL"; Line = "DATABASE_URL=postgres://remoteassist_app:wrong-password@postgres:5432/remoteassist?sslmode=disable"; Message = "DATABASE_URL credentials must match its dedicated database role and password" },
    @{ Name = "external migration database host"; Key = "MIGRATION_DATABASE_URL"; Line = "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@external-postgres:5432/remoteassist?sslmode=disable"; Message = "MIGRATION_DATABASE_URL must target the Compose PostgreSQL service" },
    @{ Name = "migration database role mismatch"; Key = "MIGRATION_DATABASE_URL"; Line = "MIGRATION_DATABASE_URL=postgres://other:$migrationPassword@postgres:5432/remoteassist?sslmode=disable"; Message = "MIGRATION_DATABASE_URL credentials must match its dedicated database role and password" },
    @{ Name = "migration database password mismatch"; Key = "MIGRATION_DATABASE_URL"; Line = "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:wrong-password@postgres:5432/remoteassist?sslmode=disable"; Message = "MIGRATION_DATABASE_URL credentials must match its dedicated database role and password" },
    @{ Name = "runtime and migration database mismatch"; Key = "MIGRATION_DATABASE_URL"; Line = "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/other_database?sslmode=disable"; Message = "DATABASE_URL and MIGRATION_DATABASE_URL must target POSTGRES_DB" },
    @{ Name = "signaling and bootstrap role reuse"; Key = "SIGNALING_DB_USER"; Line = "SIGNALING_DB_USER=remoteassist_admin"; Message = "POSTGRES_USER, MIGRATION_DB_USER, and SIGNALING_DB_USER must be distinct roles" }
  )) {
    $settingPattern = "^{0}=" -f [regex]::Escape($case.Key)
    $invalidFixture = @($fixture | Where-Object { $_ -notmatch $settingPattern }) + $case.Line
    [System.IO.File]::WriteAllLines($envFile, $invalidFixture, [System.Text.UTF8Encoding]::new($false))
    $rejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $rejected = $_.Exception.Message -like "*$($case.Message)*"
      if (!$rejected) { Write-Host "Expected '$($case.Message)', received '$($_.Exception.Message)'" }
    }
    if (!$rejected) { throw "The verifier did not reject $($case.Name)." }
    Write-Host "PASS invalid $($case.Name) is rejected"
  }

  [System.IO.File]::WriteAllLines($envFile, $fixture, [System.Text.UTF8Encoding]::new($false))
  $composeVariableNames = @($fixture | ForEach-Object { if ($_ -match '^([A-Za-z_][A-Za-z0-9_]*)=') { $Matches[1] } })
  $previousEnvironment = @{}
  try {
    foreach ($name in $composeVariableNames) {
      $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
      $settingLine = $fixture | Where-Object { $_ -like "$name=*" } | Select-Object -Last 1
      [Environment]::SetEnvironmentVariable($name, $settingLine.Substring($name.Length + 1), "Process")
    }
    $env:DATABASE_URL = "postgres://other:$signalingPassword@postgres:5432/remoteassist?sslmode=disable"
    $overrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $overrideRejected = $_.Exception.Message -like "*Effective signaling setting 'DATABASE_URL' differs from the deployment env file*"
    }
    if (!$overrideRejected) { throw "The verifier did not reject a process-level DATABASE_URL override." }
    Write-Host "PASS process-level DATABASE_URL overrides are rejected"

    $configuredDatabaseLine = $fixture | Where-Object { $_ -like "DATABASE_URL=*" } | Select-Object -Last 1
    [Environment]::SetEnvironmentVariable("DATABASE_URL", $configuredDatabaseLine.Substring("DATABASE_URL".Length + 1), "Process")

    $env:MIGRATION_DATABASE_URL = "postgres://other:$migrationPassword@postgres:5432/remoteassist?sslmode=disable"
    $migrationOverrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $migrationOverrideRejected = $_.Exception.Message -like "*Effective migration setting 'MIGRATION_DATABASE_URL' differs from the deployment env file*"
    }
    if (!$migrationOverrideRejected) { throw "The verifier did not reject a process-level MIGRATION_DATABASE_URL override." }
    Write-Host "PASS process-level MIGRATION_DATABASE_URL overrides are rejected"
    $migrationDatabaseLine = $fixture | Where-Object { $_ -like "MIGRATION_DATABASE_URL=*" } | Select-Object -Last 1
    [Environment]::SetEnvironmentVariable("MIGRATION_DATABASE_URL", $migrationDatabaseLine.Substring("MIGRATION_DATABASE_URL".Length + 1), "Process")

    $configuredDatabaseLine = $fixture | Where-Object { $_ -like "DATABASE_URL=*" } | Select-Object -Last 1
    [Environment]::SetEnvironmentVariable("DATABASE_URL", $configuredDatabaseLine.Substring("DATABASE_URL".Length + 1), "Process")

    $env:POSTGRES_PASSWORD = "different-process-only-test-password"
    $postgresOverrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $postgresOverrideRejected = $_.Exception.Message -like "*Effective PostgreSQL initialization settings differ from the deployment env file*"
    }
    if (!$postgresOverrideRejected) { throw "The verifier did not reject a rendered POSTGRES_PASSWORD override." }
    Write-Host "PASS process-level PostgreSQL initialization overrides are rejected"

    $postgresPasswordLine = $fixture | Where-Object { $_ -like "POSTGRES_PASSWORD=*" } | Select-Object -Last 1
    [Environment]::SetEnvironmentVariable("POSTGRES_PASSWORD", $postgresPasswordLine.Substring("POSTGRES_PASSWORD".Length + 1), "Process")

    $env:PUBLIC_BASE_URL = "https://another-domain.invalid"
    $serviceUrlOverrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $serviceUrlOverrideRejected = $_.Exception.Message -like "*Effective signaling setting 'PUBLIC_BASE_URL' differs from the deployment env file*"
    }
    if (!$serviceUrlOverrideRejected) { throw "The verifier did not reject a rendered PUBLIC_BASE_URL override." }
    Write-Host "PASS process-level public HTTPS URL overrides are rejected"

    $publicBaseUrlLine = $fixture | Where-Object { $_ -like "PUBLIC_BASE_URL=*" } | Select-Object -Last 1
    [Environment]::SetEnvironmentVariable("PUBLIC_BASE_URL", $publicBaseUrlLine.Substring("PUBLIC_BASE_URL".Length + 1), "Process")

    $env:PUBLIC_DOMAIN = "override.invalid"
    $domainOverrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $domainOverrideRejected = $_.Exception.Message -like "*Effective Caddy HTTPS domain differs from the deployment env file*"
    }
    if (!$domainOverrideRejected) { throw "The verifier did not reject a rendered PUBLIC_DOMAIN override." }
    Write-Host "PASS process-level Caddy/public HTTPS host overrides are rejected"

    $env:APP_ORIGINS = "*"
    $appOriginsOverrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $appOriginsOverrideRejected = $_.Exception.Message -like "*Effective signaling setting 'APP_ORIGINS' differs from the deployment env file*"
    }
    if (!$appOriginsOverrideRejected) { throw "The verifier did not reject a rendered wildcard APP_ORIGINS override." }
    Write-Host "PASS process-level app origin overrides are rejected"

    $appOriginsLine = $fixture | Where-Object { $_ -like "APP_ORIGINS=*" } | Select-Object -Last 1
    [Environment]::SetEnvironmentVariable("APP_ORIGINS", $appOriginsLine.Substring("APP_ORIGINS".Length + 1), "Process")

    $env:TRUSTED_PROXY_CIDRS = "0.0.0.0/0"
    $proxyOverrideRejected = $false
    try {
      & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $envFile
    } catch {
      $proxyOverrideRejected = $_.Exception.Message -like "*Effective signaling setting 'TRUSTED_PROXY_CIDRS' differs from the deployment env file*"
    }
    if (!$proxyOverrideRejected) { throw "The verifier did not reject a broad TRUSTED_PROXY_CIDRS override." }
    Write-Host "PASS process-level trusted proxy overrides are rejected"
  } finally {
    foreach ($name in $composeVariableNames) {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
  }

  $templateFixture = Join-Path $fixtureRoot "env.example"
  Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/.env.example") -Destination $templateFixture
  Set-TestProtectedEnvFileAcl $templateFixture
  $templateRejected = $false
  try {
    & (Join-Path $PSScriptRoot "verify-deploy-config.ps1") -EnvFile $templateFixture
  } catch {
    $templateRejected = $_.Exception.Message -match "PUBLIC_DOMAIN is empty or still contains a template value"
  }
  if (!$templateRejected) { throw "The deployment verifier did not reject the tracked template values." }
  Write-Host "PASS tracked deployment template is rejected"
} finally {
  $resolvedFixtureRoot = (Resolve-Path -LiteralPath $fixtureRoot).Path
  $temporaryRoot = (Resolve-Path -LiteralPath $env:TEMP).Path
  $temporaryPrefix = $temporaryRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (!$resolvedFixtureRoot.StartsWith($temporaryPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Temporary test fixture escaped the system temp directory: $resolvedFixtureRoot"
  }
  Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force
}
