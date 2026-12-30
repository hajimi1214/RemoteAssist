param(
  [string]$EnvFile = "",
  [string]$ComposeFile = "",
  [string]$ProjectName,
  [ValidateRange(1, 300)]
  [int]$DockerTimeoutSeconds = 15
)

$ErrorActionPreference = "Stop"
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
if ($projectNameSpecified -and ([string]::IsNullOrWhiteSpace($ProjectName) -or $ProjectName -cnotmatch '\A[a-z0-9][a-z0-9_-]*\z')) {
  throw "Invalid Compose project name. Use lowercase letters, digits, hyphens, and underscores; start with a lowercase letter or digit."
}
. (Join-Path $PSScriptRoot "postgres-maintenance.ps1")
. (Join-Path $PSScriptRoot "self-hosted-health.ps1")
. (Join-Path $PSScriptRoot "env-file-acl.ps1")
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($EnvFile)) {
  $EnvFile = Join-Path $root "deploy\.env"
} elseif (!(Split-Path -IsAbsolute $EnvFile)) {
  $EnvFile = Join-Path $root $EnvFile
}
if ([string]::IsNullOrWhiteSpace($ComposeFile)) {
  $composeFile = Join-Path $root "deploy\docker-compose.yml"
} elseif (!(Split-Path -IsAbsolute $ComposeFile)) {
  $composeFile = Join-Path $root $ComposeFile
} else {
  $composeFile = $ComposeFile
}

if (!(Test-Path -LiteralPath $EnvFile)) {
  throw "Deployment env file not found: $EnvFile. Copy deploy/.env.example to deploy/.env and replace every placeholder first."
}

if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
  $envFileAclIsPrivate = $false
  try {
    $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($null -ne $currentUserSid) {
      $envFileSecurity = Get-Acl -LiteralPath $EnvFile -ErrorAction Stop
      $envFileRules = @($envFileSecurity.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
      $envFileAclIsPrivate = Test-PrivateEnvFileAcl -AreAccessRulesProtected $envFileSecurity.AreAccessRulesProtected -OwnerSid $envFileSecurity.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -CurrentUserSid $currentUserSid.Value -AccessRules $envFileRules
    }
  } catch {
    $envFileAclIsPrivate = $false
  }
  if (!$envFileAclIsPrivate) {
    throw "Deployment env file access is not restricted. On Windows, disable ACL inheritance and grant read/write access only to the current user, then retry."
  }
}

$values = @{}
foreach ($line in Get-Content -LiteralPath $EnvFile) {
  if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
    $values[$Matches[1]] = $Matches[2].Trim().Trim('"')
  }
}
$required = @(
  "PUBLIC_DOMAIN", "PUBLIC_BASE_URL", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD",
  "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "MIGRATION_DATABASE_URL",
  "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD", "DATABASE_URL",
  "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_REALM", "TURN_EXTERNAL_IP",
  "TURN_URLS", "TURN_SECRET", "APP_ORIGINS", "TRUSTED_PROXY_CIDRS"
)
foreach ($name in $required) {
  $value = [string]$values[$name]
  if ([string]::IsNullOrWhiteSpace($value) -or $value -match 'replace-with|example\.com|203\.0\.113\.') {
    throw "$name is empty or still contains a template value."
  }
}
foreach ($name in @("JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET")) {
  if (([string]$values[$name]).Length -lt 32) {
    throw "$name must contain at least 32 characters."
  }
}
if ($values["JWT_SECRET"] -eq $values["REFRESH_TOKEN_SECRET"] -or
    $values["JWT_SECRET"] -eq $values["TURN_SECRET"] -or
    $values["REFRESH_TOKEN_SECRET"] -eq $values["TURN_SECRET"]) {
  throw "JWT_SECRET, REFRESH_TOKEN_SECRET, and TURN_SECRET must be distinct."
}
$publicUri = $null
if (![Uri]::TryCreate([string]$values["PUBLIC_BASE_URL"], [UriKind]::Absolute, [ref]$publicUri) -or
    $publicUri.Scheme -cne "https" -or $publicUri.UserInfo -or $publicUri.Query -or $publicUri.Fragment -or
    ($publicUri.AbsolutePath -ne "/" -and $publicUri.AbsolutePath -ne "")) {
  throw "PUBLIC_BASE_URL must be a credential-free HTTPS service root."
}
$domain = ([string]$values["PUBLIC_DOMAIN"]).Trim().TrimEnd('.').ToLowerInvariant()
$publicHost = $publicUri.DnsSafeHost.TrimEnd('.').ToLowerInvariant()
$domainAddress = $null
$domainIsIp = [Net.IPAddress]::TryParse($domain, [ref]$domainAddress)
if ([Uri]::CheckHostName($domain) -ne [UriHostNameType]::Dns -or $domain -eq "localhost" -or $domain.EndsWith(".localhost") -or
    $domainIsIp -or
    $publicHost -cne $domain -or ($publicUri.Port -ne -1 -and $publicUri.Port -ne 443)) {
  throw "PUBLIC_BASE_URL host must match PUBLIC_DOMAIN and use the default HTTPS port."
}
$databaseUri = $null
if (![Uri]::TryCreate([string]$values["DATABASE_URL"], [UriKind]::Absolute, [ref]$databaseUri) -or $databaseUri.Scheme -notin @("postgres", "postgresql")) {
  throw "DATABASE_URL must be an absolute PostgreSQL connection URL."
}
$postgresDatabase = [string]$values["POSTGRES_DB"]
foreach ($name in @("POSTGRES_USER", "MIGRATION_DB_USER", "SIGNALING_DB_USER", "POSTGRES_DB")) {
  $identifier = [string]$values[$name]
  if ([string]::IsNullOrWhiteSpace($identifier) -or [System.Text.Encoding]::UTF8.GetByteCount($identifier) -gt 63 -or $identifier -match '[\x00-\x1F\x7F]') {
    throw "$name must be a nonempty PostgreSQL identifier of at most 63 UTF-8 bytes."
  }
  if ($identifier.Contains('=') -or $identifier -match '^(postgres|postgresql)://') {
    throw "$name must not contain a libpq connection string."
  }
}
$roleNames = @([string]$values["POSTGRES_USER"], [string]$values["MIGRATION_DB_USER"], [string]$values["SIGNALING_DB_USER"])
if (@($roleNames | Select-Object -Unique).Count -ne 3) {
  throw "POSTGRES_USER, MIGRATION_DB_USER, and SIGNALING_DB_USER must be distinct roles."
}
$databaseSecrets = @([string]$values["POSTGRES_PASSWORD"], [string]$values["MIGRATION_DB_PASSWORD"], [string]$values["SIGNALING_DB_PASSWORD"])
foreach ($secret in $databaseSecrets) {
  if ($secret.Length -lt 32) { throw "PostgreSQL bootstrap, migration, and signaling passwords must each contain at least 32 characters." }
}
if (@($databaseSecrets | Select-Object -Unique).Count -ne 3) {
  throw "PostgreSQL bootstrap, migration, and signaling passwords must be distinct."
}

function Get-VerifiedDatabaseTarget([string]$Setting, [string]$ExpectedUser, [string]$ExpectedPassword) {
  $uri = $null
  $rawUrl = [string]$values[$Setting]
  if (![Uri]::TryCreate($rawUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @("postgres", "postgresql")) {
    throw "$Setting must be an absolute PostgreSQL connection URL."
  }
  if ($uri.Host -cne "postgres" -or ($uri.Port -ne -1 -and $uri.Port -ne 5432)) {
    throw "$Setting must target the Compose PostgreSQL service."
  }
  Assert-ComposePostgresUrlOptions $uri $Setting
  $parts = $uri.UserInfo.Split(':', 2)
  if ($parts.Count -ne 2 -or [Uri]::UnescapeDataString($parts[0]) -cne $ExpectedUser -or
      [Uri]::UnescapeDataString($parts[1]) -cne $ExpectedPassword) {
    throw "$Setting credentials must match its dedicated database role and password."
  }
  $name = [Uri]::UnescapeDataString($uri.AbsolutePath.TrimStart('/'))
  if ([string]::IsNullOrWhiteSpace($name) -or [System.Text.Encoding]::UTF8.GetByteCount($name) -gt 63 -or $name -match '[\x00-\x1F\x7F]') {
    throw "$Setting must name a nonempty PostgreSQL database of at most 63 UTF-8 bytes."
  }
  if ($name.Contains('=') -or $name -match '^(postgres|postgresql)://') {
    throw "$Setting must not name a libpq connection string."
  }
  return [pscustomobject]@{ Uri = $uri; DatabaseName = $name; UserName = [Uri]::UnescapeDataString($parts[0]) }
}

$databaseTarget = Get-VerifiedDatabaseTarget "DATABASE_URL" ([string]$values["SIGNALING_DB_USER"]) ([string]$values["SIGNALING_DB_PASSWORD"])
$migrationDatabaseTarget = Get-VerifiedDatabaseTarget "MIGRATION_DATABASE_URL" ([string]$values["MIGRATION_DB_USER"]) ([string]$values["MIGRATION_DB_PASSWORD"])
if ($databaseTarget.DatabaseName -cne $postgresDatabase -or $migrationDatabaseTarget.DatabaseName -cne $postgresDatabase) {
  throw "DATABASE_URL and MIGRATION_DATABASE_URL must target POSTGRES_DB."
}
$turnUrls = @(([string]$values["TURN_URLS"]).Split(',', [StringSplitOptions]::None) | ForEach-Object { $_.Trim() })
if ($turnUrls.Count -eq 0 -or @($turnUrls | Where-Object { [string]::IsNullOrWhiteSpace($_) }).Count -gt 0) {
  throw "TURN_URLS must contain comma-separated TURN URLs without empty entries."
}
$hasUdpTurnUrl = $false
foreach ($turnUrl in $turnUrls) {
  $turnUrlMatch = [regex]::Match($turnUrl, '^(?i:turn):(?<host>[A-Za-z0-9.-]+):3478(?:\?(?<query>[^?#]*))?$')
  if (!$turnUrlMatch.Success -or [Uri]::CheckHostName($turnUrlMatch.Groups["host"].Value) -eq [UriHostNameType]::Unknown) {
    throw "Each TURN_URLS entry must use the supported turn:hostname:3478 URL with optional UDP or TCP transport."
  }
  $query = $turnUrlMatch.Groups["query"]
  if ($query.Success -and $query.Value -cnotin @("transport=udp", "transport=tcp")) {
    throw "TURN_URLS transport query must use the lowercase transport=udp or transport=tcp form."
  }
  $transport = if ($query.Success) { $query.Value.Substring("transport=".Length) } else { "udp" }
  if ($transport -eq "udp") { $hasUdpTurnUrl = $true }
}
if (!$hasUdpTurnUrl) {
  throw "TURN_URLS must advertise at least one UDP listener at port 3478."
}
$stunUrls = @(([string]$values["STUN_URLS"] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }))
foreach ($stunUrl in $stunUrls) {
  if ($stunUrl -notmatch '^stuns?:(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?(?:\?transport=(?:udp|tcp))?$') {
    throw "STUN_URLS must contain comma-separated stun: or stuns: URLs with a hostname or bracketed IPv6 address."
  }
  if ($stunUrl -match ':(\d+)(?:\?transport=(?:udp|tcp))?$' -and ([int]$Matches[1] -lt 1 -or [int]$Matches[1] -gt 65535)) {
    throw "STUN_URLS port must be between 1 and 65535."
  }
}
if ([string]$values["APP_ORIGINS"] -match '\*') {
  throw "APP_ORIGINS must use exact origins; wildcards are not allowed."
}
$appOrigins = @((([string]$values["APP_ORIGINS"]) -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }))
if ($appOrigins.Count -eq 0) { throw "APP_ORIGINS must contain at least one exact application origin." }
foreach ($origin in $appOrigins) {
  $originUri = $null
  if (![Uri]::TryCreate($origin, [UriKind]::Absolute, [ref]$originUri) -or $originUri.Scheme -notin @("http", "https", "tauri") -or
      [string]::IsNullOrWhiteSpace($originUri.Host) -or $originUri.UserInfo -or $originUri.Query -or $originUri.Fragment -or
      ($originUri.AbsolutePath -ne "/" -and $originUri.AbsolutePath -ne "")) {
    throw "APP_ORIGINS contains a malformed or unsupported application origin."
  }
}
$trustedProxyValue = [string]$values["TRUSTED_PROXY_CIDRS"]
if ([string]::IsNullOrWhiteSpace($trustedProxyValue)) { $trustedProxyValue = "172.16.0.0/12" }
$trustedProxyCidrs = @(($trustedProxyValue -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }))
if ($trustedProxyCidrs.Count -eq 0) { throw "TRUSTED_PROXY_CIDRS must identify at least one exact proxy CIDR." }

function Test-CidrContainedWithin {
  param(
    [byte[]]$AddressBytes,
    [int]$PrefixLength,
    [byte[]]$ParentAddressBytes,
    [int]$ParentPrefixLength
  )

  if ($AddressBytes.Length -ne $ParentAddressBytes.Length -or $PrefixLength -lt $ParentPrefixLength) {
    return $false
  }

  $wholeBytes = [int][Math]::Floor($ParentPrefixLength / 8)
  for ($index = 0; $index -lt $wholeBytes; $index++) {
    if ($AddressBytes[$index] -ne $ParentAddressBytes[$index]) { return $false }
  }

  $remainingBits = $ParentPrefixLength % 8
  if ($remainingBits -eq 0) { return $true }

  $mask = [byte]((255 -shl (8 - $remainingBits)) -band 255)
  return (($AddressBytes[$wholeBytes] -band $mask) -eq ($ParentAddressBytes[$wholeBytes] -band $mask))
}

$privateProxyNetworks = @(
  [pscustomobject]@{ Address = [Net.IPAddress]::Parse("10.0.0.0"); PrefixLength = 8 },
  [pscustomobject]@{ Address = [Net.IPAddress]::Parse("172.16.0.0"); PrefixLength = 12 },
  [pscustomobject]@{ Address = [Net.IPAddress]::Parse("192.168.0.0"); PrefixLength = 16 },
  [pscustomobject]@{ Address = [Net.IPAddress]::Parse("fc00::"); PrefixLength = 7 }
)

foreach ($cidr in $trustedProxyCidrs) {
  $parts = $cidr.Split('/', 2)
  $address = $null
  $prefixLength = 0
  if ($parts.Count -ne 2 -or ![Net.IPAddress]::TryParse($parts[0], [ref]$address) -or
      ![int]::TryParse($parts[1], [ref]$prefixLength) -or
      $prefixLength -lt 1 -or $prefixLength -gt ($address.GetAddressBytes().Length * 8)) {
    throw "TRUSTED_PROXY_CIDRS contains an invalid or unrestricted CIDR range."
  }

  $addressBytes = $address.GetAddressBytes()
  $containedByPrivateProxyNetwork = $false
  foreach ($privateProxyNetwork in $privateProxyNetworks) {
    $parentAddressBytes = $privateProxyNetwork.Address.GetAddressBytes()
    if (Test-CidrContainedWithin -AddressBytes $addressBytes -PrefixLength $prefixLength `
        -ParentAddressBytes $parentAddressBytes -ParentPrefixLength $privateProxyNetwork.PrefixLength) {
      $containedByPrivateProxyNetwork = $true
      break
    }
  }
  if (!$containedByPrivateProxyNetwork) {
    throw "TRUSTED_PROXY_CIDRS must be contained within RFC1918 IPv4 or IPv6 unique-local networks."
  }
}

function Get-Setting($Name, $Default) {
  if ([string]::IsNullOrWhiteSpace($values[$Name])) { return $Default }
  return $values[$Name]
}

function ConvertTo-IPv4Number([string]$Address, [string]$Setting) {
  $parsed = $null
  if ($Address -notmatch '^\d{1,3}(?:\.\d{1,3}){3}$' -or
      ![Net.IPAddress]::TryParse($Address, [ref]$parsed) -or $parsed.ToString() -ne $Address) {
    throw "$Setting must be a canonical dotted IPv4 address."
  }
  $octets = $parsed.GetAddressBytes()
  return [uint64]$octets[0] * 16777216 + [uint64]$octets[1] * 65536 + [uint64]$octets[2] * 256 + $octets[3]
}

function Test-PrivateIPv4([uint64]$Address) {
  return ($Address -ge 167772160 -and $Address -le 184549375) -or
         ($Address -ge 2886729728 -and $Address -le 2887778303) -or
         ($Address -ge 3232235520 -and $Address -le 3232301055)
}

$external = [string]$values["TURN_EXTERNAL_IP"]
$externalNum = ConvertTo-IPv4Number $external "TURN_EXTERNAL_IP"
if ((Test-PrivateIPv4 $externalNum) -or $external -match '^(?:0\.|127\.|169\.254\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)' -or
    ($externalNum -ge 1681915904 -and $externalNum -le 1686110207) -or $externalNum -ge 3758096384) {
  throw "TURN_EXTERNAL_IP must be the public IPv4/EIP, not a private or special-purpose address."
}

$relay = Get-Setting "TURN_RELAY_IP" "172.30.218.2"
$relayNum = ConvertTo-IPv4Number $relay "TURN_RELAY_IP"
$subnet = Get-Setting "TURN_RELAY_SUBNET" "172.30.218.0/28"
if ($subnet -notmatch '^(?<network>[^/]+)/(?<prefix>\d{1,2})$') {
  throw "TURN_RELAY_SUBNET must be a private IPv4 CIDR."
}
$network = ConvertTo-IPv4Number $Matches.network "TURN_RELAY_SUBNET"
$prefix = [int]$Matches.prefix
if ($prefix -lt 8 -or $prefix -gt 30) { throw "TURN_RELAY_SUBNET must use a prefix between /8 and /30." }
$size = [uint64]1 -shl (32 - $prefix)
$broadcast = $network + $size - 1
if ($network % $size -ne 0 -or !(Test-PrivateIPv4 $network) -or !(Test-PrivateIPv4 $broadcast)) {
  throw "TURN_RELAY_SUBNET must start at a private IPv4 network boundary."
}
if ($relayNum -le ($network + 1) -or $relayNum -ge $broadcast) {
  throw "TURN_RELAY_IP must be a usable address in TURN_RELAY_SUBNET, after its default gateway."
}

$minimum = 0
$maximum = 0
if (![int]::TryParse((Get-Setting "TURN_MIN_PORT" "49152"), [ref]$minimum) -or
    ![int]::TryParse((Get-Setting "TURN_MAX_PORT" "49200"), [ref]$maximum) -or
    $minimum -lt 49152 -or $maximum -gt 65535 -or $maximum -lt $minimum) {
  throw "TURN_MIN_PORT and TURN_MAX_PORT must describe an ordered UDP relay range within 49152-65535."
}

function Read-VerifiedComposeConfiguration([string]$DockerPath, [string[]]$ComposeArguments) {
  $dockerCommand = Get-Command $DockerPath -ErrorAction Stop | Select-Object -First 1
  $dockerExecutable = if ($dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application) {
    if (![string]::IsNullOrWhiteSpace([string]$dockerCommand.Source)) { [string]$dockerCommand.Source } else { [string]$dockerCommand.Name }
  } else {
    [string]$dockerCommand.Name
  }
  $useBoundedDockerProcess = $dockerCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application -and
    [System.IO.Path]::GetExtension($dockerExecutable).ToLowerInvariant() -notin @(".cmd", ".bat")

  if ($useBoundedDockerProcess) {
    $arguments = @($ComposeArguments) + @("--profile", "maintenance", "config", "--format", "json")
    try {
      $result = Invoke-BoundedDockerStatus $dockerExecutable $arguments ($DockerTimeoutSeconds * 1000)
    } catch {
      throw "Docker Compose configuration query could not be started."
    }
    if ($result.TimedOut) {
      throw "Docker Compose configuration query timed out (compose_config_query_timeout)."
    }
    if ($result.ExitCode -ne 0) {
      throw "Docker Compose validation failed (exit $($result.ExitCode))."
    }
    $rendered = [string]$result.Output
  } else {
    $rendered = @(& $dockerExecutable @ComposeArguments --profile maintenance config --format json 2>$null)
    $composeExitCode = $LASTEXITCODE
    if ($composeExitCode -ne 0) { throw "Docker Compose validation failed (exit $composeExitCode)." }
    $rendered = $rendered -join "`n"
  }

  try {
    $configuration = $rendered | ConvertFrom-Json -ErrorAction Stop
    return ,$configuration
  } catch {
    throw "Could not read rendered Docker Compose configuration."
  }
}

# Inspect the effective config in memory: Compose environment overrides must not
# silently point the advertised EIP/UDP range somewhere other than the verified file.
$composeArguments = @("compose", "--project-directory", (Join-Path $root "deploy"), "--env-file", $EnvFile, "-f", $composeFile)
if ($projectNameSpecified) { $composeArguments += @("--project-name", $ProjectName) }
$compose = Read-VerifiedComposeConfiguration "docker" $composeArguments
Assert-ComposeDatabaseSettings $compose $values
foreach ($serviceProperty in $compose.services.PSObject.Properties) {
  $containerName = $serviceProperty.Value.PSObject.Properties["container_name"]
  if ($containerName -and ![string]::IsNullOrWhiteSpace([string]$containerName.Value)) {
    throw "Compose services must not set container_name; use the Compose project name to isolate deployments."
  }
}
$postgresRoleHookTarget = "/docker-entrypoint-initdb.d/10-remoteassist-roles.sh"
$postgresRoleHookSource = [System.IO.Path]::GetFullPath((Join-Path $root "deploy\postgres\10-remoteassist-roles.sh"))
$postgresRoleHookMounts = @($compose.services.postgres.volumes | Where-Object {
  $_.type -ceq "bind" -and $_.target -ceq $postgresRoleHookTarget -and $_.read_only -eq $true -and
  [System.IO.Path]::GetFullPath([string]$_.source) -ieq $postgresRoleHookSource
})
if ($postgresRoleHookMounts.Count -ne 1) {
  throw "PostgreSQL must have the read-only roles initialization hook mounted from deploy/postgres/10-remoteassist-roles.sh at $postgresRoleHookTarget."
}
$caddyDataMounts = @($compose.services.caddy.volumes | Where-Object { $_.target -ceq "/data" })
$caddyDataMountIsValid = $caddyDataMounts.Count -eq 1
if ($caddyDataMountIsValid) {
  $caddyDataMount = $caddyDataMounts[0]
  $caddyDataSource = $caddyDataMount.PSObject.Properties["source"]
  $caddyDataReadOnly = $caddyDataMount.PSObject.Properties["read_only"]
  $caddyDataMountIsValid = [string]$caddyDataMount.type -cin @("volume", "bind") -and
    $caddyDataSource -and ![string]::IsNullOrWhiteSpace([string]$caddyDataSource.Value) -and
    (!$caddyDataReadOnly -or $caddyDataReadOnly.Value -ne $true)
}
if (!$caddyDataMountIsValid) {
  throw "Caddy must have one writable persistent mount at /data for certificate state."
}
$postgresNetworks = @($compose.services.postgres.networks.PSObject.Properties.Name)
$signalingNetworks = @($compose.services.signaling.networks.PSObject.Properties.Name)
$migrationNetworks = @($compose.services.'signaling-migrate'.networks.PSObject.Properties.Name)
$adminService = $compose.services.'signaling-admin'
$adminNetworks = @($adminService.networks.PSObject.Properties.Name)
$caddyNetworks = @($compose.services.caddy.networks.PSObject.Properties.Name)
$coturnNetworks = @($compose.services.coturn.networks.PSObject.Properties.Name)
if ($compose.networks.database.internal -ne $true -or
    $postgresNetworks.Count -ne 1 -or $postgresNetworks[0] -cne "database" -or
    $signalingNetworks.Count -ne 2 -or
    "database" -cnotin $signalingNetworks -or "default" -cnotin $signalingNetworks -or
    $migrationNetworks.Count -ne 1 -or $migrationNetworks[0] -cne "database" -or
    $null -eq $adminService -or $adminNetworks.Count -ne 1 -or $adminNetworks[0] -cne "database" -or
    $caddyNetworks.Count -ne 1 -or $caddyNetworks[0] -cne "default" -or
    $coturnNetworks.Count -ne 1 -or $coturnNetworks[0] -cne "turn" -or
    $compose.networks.default.internal -eq $true -or
    $compose.networks.turn.internal -eq $true) {
  throw "Compose must isolate PostgreSQL on the internal database network and keep Caddy and Coturn on their separate public-facing networks."
}
$caddyHealthcheck = @($compose.services.caddy.healthcheck.test)
$expectedCaddyHealthcheck = @("CMD", "caddy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile")
if (($caddyHealthcheck -join "|") -cne ($expectedCaddyHealthcheck -join "|")) {
  throw "Caddy health check must validate the mounted Caddyfile."
}
$caddyPorts = @($compose.services.caddy.ports)
$validCaddyPorts = @(
  @{ target = "80"; published = "80"; protocol = "tcp" },
  @{ target = "443"; published = "443"; protocol = "tcp" }
)
$caddyPortsAreValid = $caddyPorts.Count -eq $validCaddyPorts.Count
if ($caddyPortsAreValid) {
  foreach ($expectedPort in $validCaddyPorts) {
    $matchingPorts = @($caddyPorts | Where-Object {
      [string]$_.target -ceq $expectedPort.target -and
      [string]$_.published -ceq $expectedPort.published -and
      [string]$_.protocol -ceq $expectedPort.protocol
    })
    if ($matchingPorts.Count -ne 1) {
      $caddyPortsAreValid = $false
      break
    }
  }
}
if (!$caddyPortsAreValid) {
  throw "Caddy must publish only TCP ports 80 and 443 with matching host and container port numbers."
}
$turn = $compose.services.coturn
$coturnHealthcheck = @($turn.healthcheck.test)
$expectedCoturnHealthcheck = @("CMD", "turnutils_stunclient", "-p", "3478", $relay)
if (($coturnHealthcheck -join "|") -cne ($expectedCoturnHealthcheck -join "|")) {
  throw "Coturn health check must probe the configured UDP listener address on port 3478."
}
$expectedArgs = @(
  "--use-auth-secret", "--static-auth-secret=$($values["TURN_SECRET"])",
  "--listening-ip=$relay", "--relay-ip=$relay", "--external-ip=$external/$relay", "--listening-port=3478",
  "--min-port=$minimum", "--max-port=$maximum"
)
foreach ($arg in $expectedArgs) {
  if ($arg -cnotin $turn.command) { throw "Coturn arguments do not match the verified deployment settings. Check Compose overrides." }
}
$expectedSignalingSettings = @{
  "JWT_SECRET" = [string]$values["JWT_SECRET"]
  "REFRESH_TOKEN_SECRET" = [string]$values["REFRESH_TOKEN_SECRET"]
  "PUBLIC_BASE_URL" = [string]$values["PUBLIC_BASE_URL"]
  "TRUSTED_PROXY_CIDRS" = [string](Get-Setting "TRUSTED_PROXY_CIDRS" "172.16.0.0/12")
  "APP_ORIGINS" = [string](Get-Setting "APP_ORIGINS" "http://tauri.localhost,https://tauri.localhost,tauri://localhost")
  "STUN_URLS" = [string](Get-Setting "STUN_URLS" "")
  "TURN_URLS" = [string]$values["TURN_URLS"]
  "TURN_SECRET" = [string]$values["TURN_SECRET"]
  "TURN_CREDENTIAL_TTL" = [string](Get-Setting "TURN_CREDENTIAL_TTL" "10m")
  "SESSION_CODE_TTL" = [string](Get-Setting "SESSION_CODE_TTL" "5m")
  "SESSION_ACTIVE_TTL" = [string](Get-Setting "SESSION_ACTIVE_TTL" "8h")
  "WS_MAX_MESSAGE_BYTES" = [string](Get-Setting "WS_MAX_MESSAGE_BYTES" "65536")
  "RATE_LIMIT_PER_MINUTE" = [string](Get-Setting "RATE_LIMIT_PER_MINUTE" "120")
  "LOGIN_FAIL_LIMIT_PER_MINUTE" = [string](Get-Setting "LOGIN_FAIL_LIMIT_PER_MINUTE" "10")
  "LOG_LEVEL" = [string](Get-Setting "LOG_LEVEL" "info")
}
foreach ($name in $expectedSignalingSettings.Keys) {
  $property = $compose.services.signaling.environment.PSObject.Properties[$name]
  $actual = if ($property) { [string]$property.Value } else { "" }
  if ($actual -cne $expectedSignalingSettings[$name]) {
    throw "Effective signaling setting '$name' differs from the deployment env file. Check Compose overrides."
  }
}
$signalingEnvironment = $compose.services.signaling.environment
foreach ($name in @("POSTGRES_PASSWORD", "MIGRATION_DB_PASSWORD", "MIGRATION_DATABASE_URL", "SIGNALING_DB_PASSWORD", "MIGRATION_DB_USER")) {
  if ($signalingEnvironment.PSObject.Properties[$name]) {
    throw "The signaling service must not receive bootstrap or migration credentials."
  }
}
$migrationService = $compose.services.'signaling-migrate'
foreach ($name in @("POSTGRES_PASSWORD", "DATABASE_URL", "SIGNALING_DB_PASSWORD", "MIGRATION_DB_PASSWORD")) {
  if ($migrationService.environment.PSObject.Properties[$name]) {
    throw "The one-shot migration service must not receive bootstrap or runtime connection credentials."
  }
}
if ($migrationService.PSObject.Properties["ports"] -and $migrationService.ports) {
  throw "The one-shot migration service must not publish host ports."
}
$adminEnvironment = $adminService.environment
if (!$adminEnvironment.PSObject.Properties["ADMIN_DATABASE_URL"] -or
    $adminService.entrypoint -notcontains "/provision-admin" -or
    "maintenance" -notin @($adminService.profiles)) {
  throw "The signaling-admin maintenance service must expose only the explicit provisioning entry point and maintenance profile."
}
foreach ($name in @("DATABASE_URL", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "MIGRATION_DATABASE_URL", "SIGNALING_DB_PASSWORD")) {
  if ($adminEnvironment.PSObject.Properties[$name]) {
    throw "The signaling-admin service must not receive runtime or migration credential '$name'."
  }
}
if ($adminService.PSObject.Properties["ports"] -and $adminService.ports) {
  throw "The signaling-admin maintenance service must not publish host ports."
}
foreach ($serviceName in @("postgres", "signaling", "signaling-admin")) {
  $service = $compose.services.PSObject.Properties[$serviceName].Value
  if ($service.PSObject.Properties["ports"] -and $service.ports) {
    throw "$serviceName must not publish host ports."
  }
}
if ([string]$compose.services.caddy.environment.PUBLIC_DOMAIN -cne [string]$values["PUBLIC_DOMAIN"]) {
  throw "Effective Caddy HTTPS domain differs from the deployment env file. Check Compose overrides."
}
if ($turn.networks.turn.ipv4_address -ne $relay -or $compose.networks.turn.ipam.config[0].subnet -ne $subnet) {
  throw "Effective TURN settings differ from the env file. Check Compose overrides."
}
$udpPorts = @{}
$hasTCP = $false
foreach ($port in $turn.ports) {
  if ([string]$port.target -ne [string]$port.published) { throw "TURN ports must preserve the same public and container port numbers." }
  if ($port.protocol -eq "udp") { $udpPorts[[int]$port.target] = $true }
  if ($port.protocol -eq "tcp" -and $port.target -eq 3478) { $hasTCP = $true }
}
if (!$hasTCP -or !$udpPorts.ContainsKey(3478)) { throw "Coturn must publish UDP and TCP port 3478." }
for ($port = $minimum; $port -le $maximum; $port++) {
  if (!$udpPorts.ContainsKey($port)) { throw "The effective published UDP relay range is incomplete." }
}
Write-Host "Deployment configuration is valid: $EnvFile"
