param([switch]$AclOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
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

function Set-TestProtectedEnvFileAcl([string]$Path) {
  if (!$isWindowsPlatform) { return }
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $icaclsPath = Join-Path $env:SystemRoot "System32\icacls.exe"
  $null = & $icaclsPath $Path "/reset" "/q" 2>$null
  if ($LASTEXITCODE -ne 0) { throw "Could not reset the synthetic env-file ACL fixture." }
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
    $renderedConfig = ($renderedCompose -join "`n") | ConvertFrom-Json -NoEnumerate -ErrorAction Stop
    foreach ($serviceName in @("signaling", "signaling-migrate")) {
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
