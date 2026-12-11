[CmdletBinding()]
param(
  [string]$Domain = "",
  [string[]]$ExpectedAddress = @(),
  [string]$DnsServer = "",
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$script:publicDnsFailureCode = "dns_lookup_failed"
$script:publicDnsMinimumTtlSeconds = $null
$dnsServerSpecified = $PSBoundParameters.ContainsKey("DnsServer")
$script:publicDnsServer = if ($dnsServerSpecified) { $null } else { "system_default" }

function Stop-PublicDnsCheck([string]$Code, [string]$Message) {
  $script:publicDnsFailureCode = $Code
  throw $Message
}

function ConvertTo-PublicDnsName([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -cne $Value.Trim()) {
    Stop-PublicDnsCheck "invalid_domain" "Domain must be a fully qualified DNS name."
  }

  $name = $Value
  if ($name.EndsWith(".")) { $name = $name.Substring(0, $name.Length - 1) }
  if ([string]::IsNullOrWhiteSpace($name) -or $name.EndsWith(".")) {
    Stop-PublicDnsCheck "invalid_domain" "Domain must be a fully qualified DNS name."
  }

  $ipAddress = $null
  if ([System.Net.IPAddress]::TryParse($name, [ref]$ipAddress)) {
    Stop-PublicDnsCheck "invalid_domain" "Domain must be a DNS name, not an IP address."
  }

  try {
    $asciiName = ([System.Globalization.IdnMapping]::new()).GetAscii($name).ToLowerInvariant()
  } catch {
    Stop-PublicDnsCheck "invalid_domain" "Domain contains an invalid DNS label."
  }

  $labels = @($asciiName.Split('.'))
  if ($asciiName.Length -gt 253 -or $labels.Count -lt 2 -or
      @($labels | Where-Object { $_ -notmatch '\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z' }).Count -gt 0) {
    Stop-PublicDnsCheck "invalid_domain" "Domain must be a fully qualified DNS name with valid labels."
  }

  return $asciiName
}

function ConvertTo-PublicIpAddress([string]$Value) {
  $address = $null
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -cne $Value.Trim() -or
      ![System.Net.IPAddress]::TryParse($Value, [ref]$address) -or
      $address.AddressFamily -notin @(
        [System.Net.Sockets.AddressFamily]::InterNetwork,
        [System.Net.Sockets.AddressFamily]::InterNetworkV6
      )) {
    Stop-PublicDnsCheck "invalid_expected_address" "ExpectedAddress entries must be IPv4 or IPv6 addresses."
  }
  return $address.ToString().ToLowerInvariant()
}

function ConvertTo-PublicDnsServer([string]$Value) {
  $address = $null
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -cne $Value.Trim() -or $Value.Contains("%") -or
      ![System.Net.IPAddress]::TryParse($Value, [ref]$address) -or
      $address.AddressFamily -notin @(
        [System.Net.Sockets.AddressFamily]::InterNetwork,
        [System.Net.Sockets.AddressFamily]::InterNetworkV6
      )) {
    Stop-PublicDnsCheck "invalid_dns_server" "DnsServer must be an unscoped IPv4 or IPv6 address."
  }
  return $address.ToString().ToLowerInvariant()
}

function Write-PublicDnsError([string]$Code, [string]$Message, [string]$NormalizedDomain, [string[]]$NormalizedExpected, [object]$MinimumTtlSeconds = $null) {
  if ($Json) {
    $domainValue = if ([string]::IsNullOrEmpty($NormalizedDomain)) { $null } else { $NormalizedDomain }
    [ordered]@{
      status = "ERROR"
      healthy = $false
      domain = $domainValue
      dnsServer = $script:publicDnsServer
      addresses = @()
      minimumTtlSeconds = $MinimumTtlSeconds
      expectedAddresses = if ($NormalizedExpected.Count -gt 0) { @($NormalizedExpected) } else { $null }
      matchesExpected = $null
      dnsSnapshotOnly = $true
      remoteReachabilityVerified = $false
      error = $Code
    } | ConvertTo-Json -Depth 4 -Compress | Write-Output
    exit 1
  }
  $resolverValue = if ([string]::IsNullOrWhiteSpace([string]$script:publicDnsServer)) { "invalid" } else { $script:publicDnsServer }
  throw "Public DNS preflight failed ($Code): DNS resolver=$resolverValue; $Message"
}

$normalizedDomain = $null
$normalizedExpected = @()
try {
  $script:publicDnsFailureCode = "invalid_domain"
  $normalizedDomain = ConvertTo-PublicDnsName $Domain

  $script:publicDnsFailureCode = "invalid_expected_address"
  foreach ($expectedAddress in $ExpectedAddress) {
    $normalizedExpected += ConvertTo-PublicIpAddress ([string]$expectedAddress)
  }
  $normalizedExpected = @($normalizedExpected | Sort-Object -Unique)

  if ($dnsServerSpecified) {
    $script:publicDnsFailureCode = "invalid_dns_server"
    $script:publicDnsServer = ConvertTo-PublicDnsServer $DnsServer
  }

  $script:publicDnsFailureCode = "dns_command_not_found"
  if (!(Get-Command Resolve-DnsName -ErrorAction SilentlyContinue)) {
    Stop-PublicDnsCheck "dns_command_not_found" "Resolve-DnsName is unavailable on this system."
  }

  $script:publicDnsFailureCode = "dns_lookup_failed"
  $dnsRecords = @()
  try {
    # A trailing dot prevents local DNS search suffixes from changing the queried name.
    $queryArguments = @{ Name = "$normalizedDomain."; Type = "A_AAAA"; ErrorAction = "Stop" }
    if ($dnsServerSpecified) { $queryArguments.Server = $script:publicDnsServer }
    $dnsRecords = @(Resolve-DnsName @queryArguments)
  } catch {
    Stop-PublicDnsCheck "dns_lookup_failed" "The DNS query for the requested domain failed."
  }

  $resolvedAddresses = @()
  $dnsTtlValues = @()
  $dnsTtlMetadataComplete = $true
  foreach ($record in $dnsRecords) {
    $recordType = [string]$record.Type
    if ($recordType -cnotin @("A", "AAAA")) { continue }
    $ttlProperty = $record.PSObject.Properties["TTL"]
    $recordTtl = [long]0
    if (!$ttlProperty -or $null -eq $ttlProperty.Value -or
        ![long]::TryParse([string]$ttlProperty.Value, [System.Globalization.NumberStyles]::Integer,
          [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recordTtl) -or
        $recordTtl -lt 0 -or $recordTtl -gt [uint32]::MaxValue) {
      $dnsTtlMetadataComplete = $false
    } else {
      $dnsTtlValues += $recordTtl
    }
    $ipProperty = $record.PSObject.Properties["IPAddress"]
    if (!$ipProperty) { continue }
    $address = $null
    if (![System.Net.IPAddress]::TryParse([string]$ipProperty.Value, [ref]$address)) { continue }
    if (($recordType -ceq "A" -and $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) -or
        ($recordType -ceq "AAAA" -and $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetworkV6)) {
      continue
    }
    $resolvedAddresses += $address.ToString().ToLowerInvariant()
  }
  $resolvedAddresses = @($resolvedAddresses | Sort-Object -Unique)
  if ($dnsTtlMetadataComplete -and $dnsTtlValues.Count -gt 0) {
    $script:publicDnsMinimumTtlSeconds = [long](($dnsTtlValues | Measure-Object -Minimum).Minimum)
  }
  if (!$resolvedAddresses.Count) {
    Stop-PublicDnsCheck "no_a_aaaa_records" "The domain returned no A or AAAA addresses."
  }

  $matchesExpected = $null
  if ($ExpectedAddress.Count -gt 0) {
    $matchesExpected = $resolvedAddresses.Count -eq $normalizedExpected.Count
    if ($matchesExpected) {
      $resolvedSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
      foreach ($address in $resolvedAddresses) { $null = $resolvedSet.Add($address) }
      foreach ($address in $normalizedExpected) {
        if (!$resolvedSet.Contains($address)) { $matchesExpected = $false; break }
      }
    }
  }

  $status = if ($matchesExpected -eq $false) { "MISMATCH" } else { "OK" }
  $errorCode = if ($status -eq "MISMATCH") { "address_mismatch" } else { $null }
  if ($Json) {
    [ordered]@{
      status = $status
      healthy = ($status -eq "OK")
      domain = $normalizedDomain
      dnsServer = $script:publicDnsServer
      addresses = @($resolvedAddresses)
      minimumTtlSeconds = $script:publicDnsMinimumTtlSeconds
      expectedAddresses = if ($ExpectedAddress.Count -gt 0) { @($normalizedExpected) } else { $null }
      matchesExpected = $matchesExpected
      dnsSnapshotOnly = $true
      remoteReachabilityVerified = $false
      error = $errorCode
    } | ConvertTo-Json -Depth 4 -Compress | Write-Output
  } else {
    Write-Output "Public server DNS preflight (read-only snapshot)"
    Write-Output "Domain: $normalizedDomain"
    Write-Output ("DNS resolver: {0}" -f $script:publicDnsServer)
    Write-Output ("A/AAAA addresses: {0}" -f ($resolvedAddresses -join ", "))
    $minimumTtlText = if ($null -ne $script:publicDnsMinimumTtlSeconds) { "$($script:publicDnsMinimumTtlSeconds) seconds" } else { "unknown" }
    Write-Output ("Minimum resolver TTL: {0}" -f $minimumTtlText)
    if ($ExpectedAddress.Count -gt 0) {
      Write-Output ("Expected addresses: {0}" -f ($normalizedExpected -join ", "))
      if ($matchesExpected) {
        Write-Output "Expected address set: MATCH"
      } else {
        Write-Output "Expected address set: MISMATCH"
      }
    }
    Write-Output "This checks only the DNS response; it does not verify external reachability, TCP, TLS, or ACME issuance."
  }

  if ($status -eq "MISMATCH") {
    if ($Json) { exit 1 }
    throw "Public DNS preflight failed (address_mismatch): resolved addresses do not match the expected set."
  }
} catch {
  $failureCode = $script:publicDnsFailureCode
  if ($_.Exception.Message -match '\((invalid_domain|invalid_expected_address|invalid_dns_server|dns_command_not_found|dns_lookup_failed|no_a_aaaa_records|address_mismatch)\)') {
    $failureCode = $Matches[1]
  }
  $failureMessage = switch ($failureCode) {
    "invalid_domain" { "Domain must be a fully qualified DNS name with valid labels." }
    "invalid_expected_address" { "ExpectedAddress entries must be IPv4 or IPv6 addresses." }
    "invalid_dns_server" { "DnsServer must be an unscoped IPv4 or IPv6 address." }
    "dns_command_not_found" { "Resolve-DnsName is unavailable on this system." }
    "dns_lookup_failed" { "The DNS query for the requested domain failed." }
    "no_a_aaaa_records" { "The domain returned no A or AAAA addresses." }
    "address_mismatch" { "Resolved addresses do not match the expected set." }
    default { "The DNS preflight could not be completed." }
  }
  Write-PublicDnsError $failureCode $failureMessage $normalizedDomain $normalizedExpected $script:publicDnsMinimumTtlSeconds
}
