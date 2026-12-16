function Read-DeploymentSettings([string]$Path) {
  $settings = @{}
  foreach ($line in Get-Content -LiteralPath $Path) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
      $settings[$Matches[1]] = $Matches[2].Trim().Trim('"')
    }
  }
  return $settings
}

function Read-ComposeConfiguration([string]$DockerPath, [string[]]$ComposeArguments) {
  # Keep credential-bearing rendered output in memory, including on native or
  # JSON errors. Use the caller's exact project/env/file selection for validation.
  $PSNativeCommandUseErrorActionPreference = $false
  $rendered = & $DockerPath @ComposeArguments --profile maintenance config --format json 2>$null
  $composeExitCode = $LASTEXITCODE
  if ($composeExitCode -ne 0) { throw "Docker Compose validation failed (exit $composeExitCode)." }
  try {
    $configuration = ($rendered -join "`n") | ConvertFrom-Json -NoEnumerate -ErrorAction Stop
    return ,$configuration
  } catch {
    throw "Could not read rendered Docker Compose configuration."
  }
}

function Get-ComposeExactProperty([object]$Value, [string]$Name) {
  if ($null -eq $Value -or $Value.GetType() -ne [System.Management.Automation.PSCustomObject]) { return $null }
  # PowerShell member access and the Properties indexer ignore case, unlike
  # Compose service names and Linux environment variable names.
  foreach ($property in $Value.PSObject.Properties) {
    if ([string]::Equals([string]$property.Name, $Name, [System.StringComparison]::Ordinal)) { return $property }
  }
  return $null
}

function Get-ComposeDatabaseEnvironment([object]$Compose, [string]$ServiceName, [string[]]$Names, [switch]$AllowMissing) {
  $services = Get-ComposeExactProperty $Compose "services"
  if (!$services -or $null -eq $services.Value -or $services.Value.GetType() -ne [System.Management.Automation.PSCustomObject]) {
    throw "Rendered Docker Compose configuration must contain database service environments."
  }
  $service = Get-ComposeExactProperty $services.Value $ServiceName
  $environment = if ($service) { Get-ComposeExactProperty $service.Value "environment" } else { $null }
  if (!$environment -or $null -eq $environment.Value -or $environment.Value.GetType() -ne [System.Management.Automation.PSCustomObject]) {
    throw "Rendered Docker Compose configuration must contain database service environments."
  }

  $values = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::Ordinal)
  foreach ($name in $Names) {
    $property = Get-ComposeExactProperty $environment.Value $name
    if (!$property -or $property.Value -isnot [string]) {
      if ($AllowMissing) {
        $values.Add($name, $null)
        continue
      }
      throw "Rendered Docker Compose configuration must contain database service environments."
    }
    $values.Add($name, [string]$property.Value)
  }
  return ,$values
}

function Assert-ComposeDatabaseSettings([object]$Compose, [hashtable]$Settings) {
  $serviceSettings = @(
    @{ Service = "postgres"; Names = @("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD") },
    @{ Service = "signaling"; Names = @("DATABASE_URL") },
    @{ Service = "signaling-migrate"; Names = @("MIGRATION_DATABASE_URL", "SIGNALING_DB_USER") }
  )
  foreach ($check in $serviceSettings) {
    $values = Get-ComposeDatabaseEnvironment $Compose $check.Service $check.Names -AllowMissing
    foreach ($name in $check.Names) {
      if (![string]::Equals($values[$name], [string]$Settings[$name], [System.StringComparison]::Ordinal)) {
        if ($check.Service -eq "postgres") {
          throw "Effective PostgreSQL initialization settings differ from the deployment env file. Check Compose overrides."
        }
        $label = if ($check.Service -eq "signaling") { "signaling" } else { "migration" }
        throw "Effective $label setting '$name' differs from the deployment env file. Check Compose overrides."
      }
    }
  }
}

function Get-ComposeServiceContainerIds([string]$DockerPath, [string[]]$ComposeArguments, [string]$ServiceName) {
  if ($ServiceName -cnotin @("postgres", "signaling")) { throw "Unsupported Compose database service." }
  $PSNativeCommandUseErrorActionPreference = $false
  $output = & $DockerPath @ComposeArguments ps --all --quiet $ServiceName 2>$null
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "Could not list Compose $ServiceName service containers (exit $exitCode)." }

  $ids = [System.Collections.Generic.List[string]]::new()
  $seenIds = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  foreach ($line in @($output)) {
    $id = ([string]$line).Trim()
    if ([string]::IsNullOrWhiteSpace($id)) { continue }
    if ($id -cnotmatch '\A[0-9a-fA-F]{64}\z' -or !$seenIds.Add($id)) {
      throw "Could not identify the Compose $ServiceName service container safely."
    }
    $ids.Add($id)
  }
  return $ids.ToArray()
}

function Get-DockerContainerStatus([string]$DockerPath, [string]$ContainerId, [string]$ServiceName) {
  $PSNativeCommandUseErrorActionPreference = $false
  $output = & $DockerPath inspect --type container --format '{{.State.Status}}' $ContainerId 2>$null
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "Could not inspect Compose $ServiceName container state." }
  $status = (@($output) -join "`n").Trim()
  if ($status -cnotin @("running", "exited", "dead")) {
    throw "Compose $ServiceName container is in a state that cannot be verified safely."
  }
  return $status
}

function Get-DockerContainerEnvironment([string]$DockerPath, [string]$ContainerId, [string]$ServiceName) {
  $PSNativeCommandUseErrorActionPreference = $false
  $output = & $DockerPath inspect --type container --format '{{json .Config.Env}}' $ContainerId 2>$null
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) { throw "Could not inspect Compose $ServiceName container configuration." }

  try {
    $json = (@($output) -join "`n").Trim()
    $entries = $json | ConvertFrom-Json -NoEnumerate -ErrorAction Stop
    if ($null -eq $entries -or $entries -isnot [System.Array]) { throw "Invalid environment structure." }
    $environment = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::Ordinal)
    foreach ($entry in $entries) {
      if ($entry -isnot [string]) { throw "Invalid environment entry." }
      $separator = $entry.IndexOf('=')
      if ($separator -le 0) { throw "Invalid environment entry." }
      $name = $entry.Substring(0, $separator)
      if ($environment.ContainsKey($name)) { throw "Duplicate environment entry." }
      $environment.Add($name, $entry.Substring($separator + 1))
    }
    return ,$environment
  } catch {
    throw "Could not read Compose $ServiceName container configuration safely."
  }
}

function Get-ComposeServiceContainerSnapshots([string]$DockerPath, [string[]]$ComposeArguments, [string]$ServiceName) {
  $snapshots = [System.Collections.Generic.List[object]]::new()
  foreach ($containerId in @(Get-ComposeServiceContainerIds $DockerPath $ComposeArguments $ServiceName)) {
    $status = Get-DockerContainerStatus $DockerPath $containerId $ServiceName
    $snapshots.Add([pscustomobject]@{ ContainerId = $containerId; Status = $status })
  }
  return $snapshots.ToArray()
}

function Assert-ContainerDatabaseEnvironment([string]$DockerPath, [string]$ContainerId, [string]$ServiceName, [System.Collections.Generic.Dictionary[string,string]]$Expected) {
  $actual = Get-DockerContainerEnvironment $DockerPath $ContainerId $ServiceName
  foreach ($name in $Expected.Keys) {
    if (!$actual.ContainsKey($name) -or ![string]::Equals($actual[$name], $Expected[$name], [System.StringComparison]::Ordinal)) {
      throw "Running Compose $ServiceName container database settings differ from the current Compose configuration."
    }
  }
}

function Assert-ComposeRuntimeDatabaseSettings([string]$DockerPath, [string[]]$ComposeArguments, [object]$Compose) {
  $postgresNames = @("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD")
  $postgresExpected = Get-ComposeDatabaseEnvironment $Compose "postgres" $postgresNames
  $signalingExpected = Get-ComposeDatabaseEnvironment $Compose "signaling" @("DATABASE_URL")

  $postgresSnapshots = @(Get-ComposeServiceContainerSnapshots $DockerPath $ComposeArguments "postgres")
  $runningPostgres = @($postgresSnapshots | Where-Object { $_.Status -ceq "running" })
  if ($runningPostgres.Count -ne 1) {
    throw "PostgreSQL maintenance requires exactly one running Compose postgres container."
  }
  Assert-ContainerDatabaseEnvironment $DockerPath $runningPostgres[0].ContainerId "postgres" $postgresExpected

  $signalingSnapshots = @(Get-ComposeServiceContainerSnapshots $DockerPath $ComposeArguments "signaling")
  $runningSignaling = @($signalingSnapshots | Where-Object { $_.Status -ceq "running" })
  if ($runningSignaling.Count -gt 1) {
    throw "PostgreSQL maintenance cannot validate multiple running Compose signaling containers."
  }
  if ($runningSignaling.Count -eq 1) {
    Assert-ContainerDatabaseEnvironment $DockerPath $runningSignaling[0].ContainerId "signaling" $signalingExpected
  }

  return [pscustomobject]@{
    PostgresContainerId = $runningPostgres[0].ContainerId
    SignalingContainerId = if ($runningSignaling.Count -eq 1) { $runningSignaling[0].ContainerId } else { $null }
    HasRunningSignaling = ($runningSignaling.Count -eq 1)
  }
}

function Assert-ComposePostgresUrlOptions([Uri]$DatabaseUri, [string]$Setting) {
  # System.Uri normalizes dot segments, while Go net/url (used by lib/pq)
  # preserves them. Reject paths that would select different databases.
  $urlParts = [regex]::Match($DatabaseUri.OriginalString, '\A(?:postgres|postgresql)://[^/?#]*(?<path>[^?#]*)(?:\?(?<query>[^#]*))?\z')
  $rawPath = $urlParts.Groups["path"].Value
  $decodedPath = if ($urlParts.Success) { [Uri]::UnescapeDataString($rawPath) } else { "" }
  if (!$urlParts.Success -or !$rawPath.StartsWith("/") -or $rawPath.StartsWith("//") -or
      $rawPath -match '%(?![0-9A-Fa-f]{2})' -or
      $decodedPath -match '(^|/)\.{1,2}(/|$)' -or
      $decodedPath -cne [Uri]::UnescapeDataString($DatabaseUri.AbsolutePath)) {
    throw "$Setting must use a canonical PostgreSQL database URL path without fragments or multiple leading slashes."
  }

  # lib/pq also accepts authority, credential and database options in the
  # query. Keep those exclusively in the already-validated URL components.
  $query = $urlParts.Groups["query"].Value
  if ($query.Length -eq 0) { return }
  $supportedOptions = @(
    "sslmode", "sslcert", "sslkey", "sslrootcert", "sslinline", "sslsni", "connect_timeout",
    "application_name", "fallback_application_name"
  )
  $seenOptions = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($entry in $query.Split('&')) {
    $parts = $entry.Split('=', 2)
    if ($parts.Count -ne 2 -or $entry.Contains(';') -or $entry -match '%(?![0-9A-Fa-f]{2})') {
      throw "$Setting query options must be unique supported non-routing settings."
    }
    $name = [Uri]::UnescapeDataString($parts[0].Replace('+', ' '))
    if ($name -cnotin $supportedOptions -or !$seenOptions.Add($name)) {
      throw "$Setting query options must be unique supported non-routing settings."
    }
  }
}

function Get-ComposePostgresTarget([string]$EnvFile) {
  $settings = Read-DeploymentSettings $EnvFile
  $databaseUri = $null
  $databaseUrl = [string]$settings["DATABASE_URL"]
  if (![Uri]::TryCreate($databaseUrl, [UriKind]::Absolute, [ref]$databaseUri) -or $databaseUri.Scheme -notin @("postgres", "postgresql")) {
    throw "DATABASE_URL must be an absolute PostgreSQL connection URL."
  }
  if ($databaseUri.Host -cne "postgres" -or ($databaseUri.Port -ne -1 -and $databaseUri.Port -ne 5432)) {
    throw "DATABASE_URL must target the PostgreSQL service on the private Compose network."
  }
  Assert-ComposePostgresUrlOptions $databaseUri "DATABASE_URL"

  $databaseName = [Uri]::UnescapeDataString($databaseUri.AbsolutePath.TrimStart('/'))
  $postgresDatabase = [string]$settings["POSTGRES_DB"]
  $userInfoParts = $databaseUri.UserInfo.Split(':', 2)
  if ($userInfoParts.Count -ne 2 -or [Uri]::UnescapeDataString($userInfoParts[1]) -cne [string]$settings["SIGNALING_DB_PASSWORD"]) {
    throw "DATABASE_URL credentials must match SIGNALING_DB_USER and SIGNALING_DB_PASSWORD."
  }
  $databaseUser = [Uri]::UnescapeDataString($userInfoParts[0])
  $signalingUser = [string]$settings["SIGNALING_DB_USER"]
  if ($databaseUser -cne $signalingUser) { throw "DATABASE_URL user must match SIGNALING_DB_USER." }
  if ($databaseUser -ceq [string]$settings["POSTGRES_USER"]) {
    throw "DATABASE_URL must not use the PostgreSQL bootstrap administrator role."
  }
  foreach ($identifier in @($databaseName, $databaseUser, $postgresDatabase)) {
    if ([string]::IsNullOrWhiteSpace($identifier) -or [System.Text.Encoding]::UTF8.GetByteCount($identifier) -gt 63 -or $identifier -match '[\x00-\x1F\x7F]') {
      throw "PostgreSQL user and database names must be nonempty identifiers of at most 63 UTF-8 bytes."
    }
  }
  if ($databaseName.Contains('=') -or $postgresDatabase.Contains('=') -or
      $databaseName -match '^(postgres|postgresql)://' -or $postgresDatabase -match '^(postgres|postgresql)://') {
    throw "PostgreSQL database names must not be libpq connection strings."
  }

  $migrationUri = $null
  if (![Uri]::TryCreate([string]$settings["MIGRATION_DATABASE_URL"], [UriKind]::Absolute, [ref]$migrationUri) -or
      $migrationUri.Scheme -notin @("postgres", "postgresql") -or $migrationUri.Host -cne "postgres" -or
      ($migrationUri.Port -ne -1 -and $migrationUri.Port -ne 5432)) {
    throw "MIGRATION_DATABASE_URL must target the Compose PostgreSQL service."
  }
  Assert-ComposePostgresUrlOptions $migrationUri "MIGRATION_DATABASE_URL"
  $migrationUserInfoParts = $migrationUri.UserInfo.Split(':', 2)
  if ($migrationUserInfoParts.Count -ne 2 -or
      [Uri]::UnescapeDataString($migrationUserInfoParts[0]) -cne [string]$settings["MIGRATION_DB_USER"] -or
      [Uri]::UnescapeDataString($migrationUserInfoParts[1]) -cne [string]$settings["MIGRATION_DB_PASSWORD"]) {
    throw "MIGRATION_DATABASE_URL credentials must match MIGRATION_DB_USER and MIGRATION_DB_PASSWORD."
  }
  $migrationDatabaseName = [Uri]::UnescapeDataString($migrationUri.AbsolutePath.TrimStart('/'))
  if ($migrationDatabaseName -cne $databaseName) {
    throw "MIGRATION_DATABASE_URL and DATABASE_URL must target the same PostgreSQL database."
  }

  return [pscustomobject]@{
    DatabaseName = $databaseName
    UserName = $databaseUser
    BootstrapUserName = [string]$settings["POSTGRES_USER"]
    MigrationUserName = [string]$settings["MIGRATION_DB_USER"]
    PostgresDatabase = $postgresDatabase
  }
}

function Test-PostgreSqlCustomArchive([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    if ($stream.Length -lt 5) { return $false }
    $magic = [byte[]]::new(5)
    if ($stream.Read($magic, 0, $magic.Length) -ne $magic.Length) { return $false }
    return [System.Text.Encoding]::ASCII.GetString($magic) -ceq "PGDMP"
  } finally {
    $stream.Dispose()
  }
}
