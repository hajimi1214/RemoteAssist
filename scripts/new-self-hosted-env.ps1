[CmdletBinding()]
param(
  [string]$TemplateFile = "",
  [string]$OutputFile = "",
  [string]$PublicDomain,
  [string]$TurnExternalIp
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$publicDomainSpecified = $PSBoundParameters.ContainsKey("PublicDomain")
$turnExternalIpSpecified = $PSBoundParameters.ContainsKey("TurnExternalIp")
if ($publicDomainSpecified -ne $turnExternalIpSpecified) {
  throw "PublicDomain and TurnExternalIp must be supplied together."
}
if ($publicDomainSpecified) {
  if ([string]::IsNullOrWhiteSpace($PublicDomain) -or $PublicDomain -match '[\x00-\x1F\x7F]') {
    throw "PublicDomain must be a DNS host name without a scheme, port, path, or credentials."
  }
  $PublicDomain = $PublicDomain.Trim().TrimEnd('.').ToLowerInvariant()
  $domainAddress = $null
  if ($PublicDomain -cnotmatch '\A(?=.{1,253}\z)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\z' -or
      [Uri]::CheckHostName($PublicDomain) -ne [UriHostNameType]::Dns -or
      [Net.IPAddress]::TryParse($PublicDomain, [ref]$domainAddress) -or
      $PublicDomain -ceq "localhost" -or $PublicDomain.EndsWith(".localhost")) {
    throw "PublicDomain must be a DNS host name without a scheme, port, path, or credentials."
  }
  $externalAddress = $null
  if ($TurnExternalIp -cnotmatch '\A[0-9]{1,3}(?:\.[0-9]{1,3}){3}\z' -or
      ![Net.IPAddress]::TryParse($TurnExternalIp, [ref]$externalAddress) -or
      $externalAddress.ToString() -cne $TurnExternalIp) {
    throw "TurnExternalIp must be a canonical dotted public IPv4 address."
  }
  $externalBytes = $externalAddress.GetAddressBytes()
  $externalNumber = [uint64]$externalBytes[0] * 16777216 + [uint64]$externalBytes[1] * 65536 + [uint64]$externalBytes[2] * 256 + $externalBytes[3]
  # Match the deployment verifier's private and special-purpose address exclusions.
  if (($externalNumber -ge 167772160 -and $externalNumber -le 184549375) -or
      ($externalNumber -ge 2886729728 -and $externalNumber -le 2887778303) -or
      ($externalNumber -ge 3232235520 -and $externalNumber -le 3232301055) -or
      $TurnExternalIp -match '^(?:0\.|127\.|169\.254\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)' -or
      ($externalNumber -ge 1681915904 -and $externalNumber -le 1686110207) -or $externalNumber -ge 3758096384) {
    throw "TurnExternalIp must be a public IPv4 address, not a private or special-purpose address."
  }
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) { $Path = Join-Path $root $DefaultRelativePath }
  elseif (![System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $root $Path }
  return [System.IO.Path]::GetFullPath($Path)
}

function Get-EnvironmentKey([string]$Content, [string]$Name) {
  $pattern = "(?m)^(?<prefix>[ \t]*$([regex]::Escape($Name))[ \t]*=[ \t]*)(?<value>[^\r\n]*?)(?<trailing>[ \t]*)(?<newline>\r?)$"
  $matches = [regex]::Matches($Content, $pattern)
  if ($matches.Count -ne 1) { throw "Template must contain exactly one $Name entry." }
  $value = $matches[0].Groups["value"].Value.Trim()
  if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) {
    return $value.Substring(1, $value.Length - 2)
  }
  return $value
}

function Set-EnvironmentKey([string]$Content, [string]$Name, [string]$Value) {
  $pattern = "(?m)^(?<prefix>[ \t]*$([regex]::Escape($Name))[ \t]*=[ \t]*)(?<value>[^\r\n]*?)(?<trailing>[ \t]*)(?<newline>\r?)$"
  $match = [regex]::Match($Content, $pattern)
  if (!$match.Success) { throw "Template is missing $Name." }
  $oldValue = $match.Groups["value"].Value.Trim()
  $replacement = if ($oldValue.Length -ge 2 -and $oldValue.StartsWith('"') -and $oldValue.EndsWith('"')) { '"' + $Value + '"' } else { $Value }
  $start = $match.Groups["value"].Index
  $length = $match.Groups["value"].Length
  return $Content.Substring(0, $start) + $replacement + $Content.Substring($start + $length)
}

function New-RandomSecret([System.Security.Cryptography.RandomNumberGenerator]$Generator) {
  $bytes = New-Object byte[] 32
  $Generator.GetBytes($bytes)
  return [System.BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant()
}

function New-DatabaseUrl([string]$Url, [string]$ExpectedUser, [string]$Database, [string]$Password, [string]$Setting) {
  $pattern = '^(?<scheme>(?i:postgres(?:ql)?://))(?<user>[^:/@?#]+):[^@/?#]*@(?<authority>[^/?#]+)(?<path>/[^?#]+)(?<query>\?[^#]*)?$'
  $match = [regex]::Match($Url, $pattern)
  if (!$match.Success) { throw "$Setting must be an absolute PostgreSQL URL with role credentials and a database path." }
  if ([Uri]::UnescapeDataString($match.Groups["user"].Value) -cne $ExpectedUser) {
    throw "$Setting URL role does not match its configured database role."
  }
  if ($match.Groups["authority"].Value -notmatch '^(?<host>[A-Za-z0-9.-]+)(?::(?<port>[0-9]+))?$' -or
      $Matches["host"] -cne "postgres" -or ($Matches["port"] -and [int]$Matches["port"] -ne 5432)) {
    throw "$Setting must target the Compose PostgreSQL service."
  }
  if ([Uri]::UnescapeDataString($match.Groups["path"].Value.TrimStart('/')) -cne $Database) {
    throw "$Setting must target POSTGRES_DB."
  }

  $updated = $match.Groups["scheme"].Value + $match.Groups["user"].Value + ":" + $Password + "@" +
    $match.Groups["authority"].Value + $match.Groups["path"].Value + $match.Groups["query"].Value
  $uri = $null
  if (![Uri]::TryCreate($updated, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @("postgres", "postgresql") -or
      $uri.Host -cne "postgres" -or ($uri.Port -ne -1 -and $uri.Port -ne 5432)) {
    throw "$Setting could not be updated as a valid PostgreSQL URL."
  }
  return $updated
}

function New-EnvironmentFileStream([string]$Path, [bool]$UseWindowsFileSemantics) {
  if ($UseWindowsFileSemantics) {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $userSid = $identity.User
    if ($null -eq $userSid) { throw "Could not identify the current Windows user." }
    $icaclsPath = Join-Path $env:SystemRoot "System32\icacls.exe"
    if (!(Test-Path -LiteralPath $icaclsPath -PathType Leaf)) { throw "Could not locate the Windows ACL utility." }
    $stream = $null
    $created = $false
    try {
      # Create an empty file first; never write secrets before removing inherited access.
      $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $created = $true
      $stream.Dispose()
      $stream = $null

      $actualOwnerSid = (Get-Acl -LiteralPath $Path -ErrorAction Stop).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
      if ($actualOwnerSid -cne $userSid.Value) {
        $null = & $icaclsPath $Path "/setowner" "*$($userSid.Value)" "/q" 2>$null
        if ($LASTEXITCODE -ne 0) { throw "The environment file owner could not be restricted to the current user." }
      }
      $null = & $icaclsPath $Path "/inheritance:r" "/grant:r" "*$($userSid.Value):(R,W)" 2>$null
      if ($LASTEXITCODE -ne 0) { throw "The environment file ACL could not be restricted." }

      $actualSecurity = Get-Acl -LiteralPath $Path -ErrorAction Stop
      $rules = @($actualSecurity.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
      $aclIsPrivate = $actualSecurity.AreAccessRulesProtected -and
        $actualSecurity.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ceq $userSid.Value -and
        $rules.Count -eq 1 -and
        $rules[0].IdentityReference.Value -ceq $userSid.Value -and
        !$rules[0].IsInherited -and
        $rules[0].AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
        (($rules[0].FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::Read) -eq [System.Security.AccessControl.FileSystemRights]::Read) -and
        (($rules[0].FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::Write) -eq [System.Security.AccessControl.FileSystemRights]::Write)
      if (!$aclIsPrivate) { throw "The created environment file did not receive the expected user-only access rules." }

      return [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    } catch {
      if ($stream) {
        $stream.Dispose()
        $stream = $null
      }
      if ($created) { try { [System.IO.File]::Delete($Path) } catch {} }
      throw
    }
  }

  $optionsType = [type]::GetType("System.IO.FileStreamOptions, System.Private.CoreLib", $false)
  $unixModeType = [type]::GetType("System.IO.UnixFileMode, System.Private.CoreLib", $false)
  if (!$optionsType -or !$unixModeType) {
    throw "This Unix PowerShell/.NET runtime cannot create a private environment file. Install a runtime that supports Unix file creation modes and retry."
  }

  try {
    $options = [Activator]::CreateInstance($optionsType)
    $options.Mode = [System.IO.FileMode]::CreateNew
    $options.Access = [System.IO.FileAccess]::Write
    $options.Share = [System.IO.FileShare]::None
    # Set owner-only access in the create call so no secret is ever written under a broader mode.
    $options.UnixCreateMode = [System.Enum]::Parse($unixModeType, "UserRead, UserWrite")
  } catch {
    throw "This Unix PowerShell/.NET runtime could not create a private environment file. Install a runtime that supports Unix file creation modes and retry."
  }
  return [System.IO.File]::Open($Path, $options)
}

$templatePath = Resolve-RepoPath $TemplateFile "deploy\.env.example"
$outputPath = Resolve-RepoPath $OutputFile "deploy\.env"
$useWindowsFileSemantics = [System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT
if (!(Test-Path -LiteralPath $templatePath -PathType Leaf)) { throw "Environment template file was not found." }
if (Test-Path -LiteralPath $outputPath) { throw "Output file already exists; refusing to overwrite." }

try {
  $content = [System.IO.File]::ReadAllText($templatePath)
} catch {
  throw "Environment template could not be read."
}

$requiredKeys = @(
  "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD",
  "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "MIGRATION_DATABASE_URL",
  "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD", "DATABASE_URL",
  "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET"
)
$values = @{}
foreach ($key in $requiredKeys) { $values[$key] = Get-EnvironmentKey $content $key }
if ($publicDomainSpecified) {
  $publicSettings = @{
    PUBLIC_DOMAIN = $PublicDomain
    PUBLIC_BASE_URL = "https://$PublicDomain"
    TURN_REALM = $PublicDomain
    TURN_EXTERNAL_IP = $TurnExternalIp
    TURN_URLS = "turn:${PublicDomain}:3478?transport=udp,turn:${PublicDomain}:3478?transport=tcp"
  }
  foreach ($key in $publicSettings.Keys) {
    $null = Get-EnvironmentKey $content $key
    $content = Set-EnvironmentKey $content $key $publicSettings[$key]
  }
}

$secrets = @{}
$used = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
$generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
  foreach ($key in @("POSTGRES_PASSWORD", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_PASSWORD", "JWT_SECRET", "REFRESH_TOKEN_SECRET", "TURN_SECRET")) {
    do { $secret = New-RandomSecret $generator } while (!$used.Add($secret))
    $secrets[$key] = $secret
  }
} finally {
  $generator.Dispose()
}

$databaseUrl = New-DatabaseUrl $values["DATABASE_URL"] $values["SIGNALING_DB_USER"] $values["POSTGRES_DB"] $secrets["SIGNALING_DB_PASSWORD"] "DATABASE_URL"
$migrationUrl = New-DatabaseUrl $values["MIGRATION_DATABASE_URL"] $values["MIGRATION_DB_USER"] $values["POSTGRES_DB"] $secrets["MIGRATION_DB_PASSWORD"] "MIGRATION_DATABASE_URL"

foreach ($key in $secrets.Keys) { $content = Set-EnvironmentKey $content $key $secrets[$key] }
$content = Set-EnvironmentKey $content "DATABASE_URL" $databaseUrl
$content = Set-EnvironmentKey $content "MIGRATION_DATABASE_URL" $migrationUrl

$stream = $null
$created = $false
try {
  $stream = New-EnvironmentFileStream $outputPath $useWindowsFileSemantics
  $created = $true
  $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($content)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
} catch {
  if ($stream) { $stream.Dispose(); $stream = $null }
  if ($created) { try { [System.IO.File]::Delete($outputPath) } catch {} }
  if (!$created -and (Test-Path -LiteralPath $outputPath)) { throw "Output file already exists; refusing to overwrite." }
  if (!$useWindowsFileSemantics -and $_.Exception.Message -like "This Unix PowerShell/.NET runtime could not create a private environment file.*") {
    throw $_.Exception.Message
  }
  throw "Environment file could not be created. Check the output path and permissions."
} finally {
  if ($stream) { $stream.Dispose() }
}

Write-Output "Created environment file: $outputPath"
