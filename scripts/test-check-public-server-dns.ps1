param([switch]$TtlOnly, [switch]$DnsServerOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "check-public-server-dns.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The public DNS preflight entry point is missing: $sourceScript"
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-public-dns-test-" + [Guid]::NewGuid().ToString("N"))
$workerPath = Join-Path $fixtureRoot "invoke-public-dns.ps1"
$logPath = Join-Path $fixtureRoot "queries.jsonl"
$environmentNames = @(
  "REMOTEASSIST_PUBLIC_DNS_FIXTURE_LOG",
  "REMOTEASSIST_PUBLIC_DNS_FIXTURE_RECORDS",
  "REMOTEASSIST_PUBLIC_DNS_FIXTURE_FAILURE",
  "REMOTEASSIST_PUBLIC_DNS_FIXTURE_CASE",
  "REMOTEASSIST_PUBLIC_DNS_FIXTURE_HIDE_COMMAND"
)
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$script:passCount = 0

function Assert-PublicDnsFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Read-PublicDnsQueries([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  return @([System.IO.File]::ReadAllLines($Path) | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
    ConvertFrom-Json -InputObject $_ -ErrorAction Stop
  })
}

function Assert-PublicDnsJson([object]$Result, [int]$ExitCode, [string]$Status, [string]$ErrorCode = $null) {
  Assert-PublicDnsFixture (!$Result.TimedOut) "The isolated DNS fixture exceeded its 15-second process bound."
  Assert-PublicDnsFixture ($Result.ExitCode -eq $ExitCode) "Expected exit $ExitCode, got $($Result.ExitCode). stderr=$($Result.Stderr)"
  Assert-PublicDnsFixture ([string]::IsNullOrWhiteSpace($Result.Stderr)) "JSON mode wrote unexpected stderr: $($Result.Stderr)"
  $text = ([string]$Result.Stdout).Trim()
  Assert-PublicDnsFixture (![string]::IsNullOrWhiteSpace($text) -and $text -notmatch '[\r\n]') "JSON mode must emit exactly one JSON line. stdout=$($Result.Stdout)"
  try { $document = ConvertFrom-Json -InputObject $text -ErrorAction Stop } catch { throw "JSON mode did not emit one parseable document: $text" }
  Assert-PublicDnsFixture ($document.status -ceq $Status) "Expected status '$Status', got '$($document.status)'."
  Assert-PublicDnsFixture ($document.healthy -eq ($Status -eq "OK")) "The healthy flag did not match status '$Status'."
  Assert-PublicDnsFixture ($document.dnsSnapshotOnly -eq $true -and $document.remoteReachabilityVerified -eq $false) "The JSON result misstated the limited DNS-only verification scope."
  if ($ErrorCode) {
    Assert-PublicDnsFixture ($document.error -ceq $ErrorCode) "Expected fixed error '$ErrorCode', got '$($document.error)'."
  }
  Assert-PublicDnsFixture (!$text.Contains("synthetic-synthetic resolver exception") -and !$Result.Stderr.Contains("synthetic-synthetic resolver exception")) "JSON output leaked a raw resolver exception."
  return $document
}

function Invoke-PublicDnsFixture(
  [string]$CaseName,
  [string]$Domain = "assist.example.test",
  [string[]]$ExpectedAddress = @(),
  [string]$DnsServer = "",
  [switch]$Json,
  [string]$Scenario = "records",
  [object[]]$Records = @()
) {
  [System.IO.File]::WriteAllText($logPath, "", [System.Text.UTF8Encoding]::new($false))
  $recordsJson = ConvertTo-Json -InputObject @($Records) -Compress -Depth 4
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_LOG", $logPath, "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_RECORDS", [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($recordsJson)), "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_FAILURE", $(if ($Scenario -ceq "failure") { "true" } else { "false" }), "Process")
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_HIDE_COMMAND", $(if ($Scenario -ceq "command-missing") { "true" } else { "false" }), "Process")

  $case = [ordered]@{
    domain = $Domain
    expectedAddress = @($ExpectedAddress)
    dnsServer = $DnsServer
    json = [bool]$Json
  }
  $caseBase64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $case -Compress -Depth 4)))
  [Environment]::SetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_CASE", $caseBase64, "Process")
  $sourceText = [System.IO.File]::ReadAllText($sourceScript)
  $bodyMarker = '$ErrorActionPreference = "Stop"'
  $bodyOffset = $sourceText.IndexOf($bodyMarker, [StringComparison]::Ordinal)
  Assert-PublicDnsFixture ($bodyOffset -ge 0) "The public DNS entry point no longer has its expected body marker."
  $mockPreamble = @'
$fixtureCaseBase64 = [Environment]::GetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_CASE", "Process")
$case = ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($fixtureCaseBase64))) -ErrorAction Stop
$Domain = [string]$case.domain
$ExpectedAddress = @($case.expectedAddress | ForEach-Object { [string]$_ })
$DnsServer = [string]$case.dnsServer
$Json = [bool]$case.json
if ([Environment]::GetEnvironmentVariable("REMOTEASSIST_PUBLIC_DNS_FIXTURE_HIDE_COMMAND", "Process") -ceq "true") {
  function global:Get-Command {
    param([string]$Name, [string]$ErrorAction)
    if ($Name -ceq "Resolve-DnsName") { return $null }
    throw "Unexpected Get-Command in the public DNS fixture."
  }
}
function global:Resolve-DnsName {
  [CmdletBinding()]
  param([string]$Name, [string]$Type, [string]$Server)
  $serverSpecified = $PSBoundParameters.ContainsKey("Server")
  $serverValue = if ($serverSpecified) { $Server } else { $null }
  $query = [ordered]@{ name = $Name; type = $Type; serverSpecified = $serverSpecified; server = $serverValue }
  [System.IO.File]::AppendAllText(
    $env:REMOTEASSIST_PUBLIC_DNS_FIXTURE_LOG,
    (ConvertTo-Json -InputObject $query -Compress -Depth 3) + [Environment]::NewLine,
    [System.Text.UTF8Encoding]::new($false)
  )
  if ($env:REMOTEASSIST_PUBLIC_DNS_FIXTURE_FAILURE -ceq "true") {
    throw "synthetic-synthetic resolver exception"
  }
  $recordBytes = [Convert]::FromBase64String($env:REMOTEASSIST_PUBLIC_DNS_FIXTURE_RECORDS)
  $records = ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString($recordBytes)) -ErrorAction Stop
  foreach ($record in @($records)) { Write-Output $record }
}
'@
  $workerSource = $sourceText.Substring(0, $bodyOffset) + $mockPreamble + "`r`n" + $sourceText.Substring($bodyOffset)
  [System.IO.File]::WriteAllText($workerPath, $workerSource, [System.Text.UTF8Encoding]::new($false))

  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $shellPath
  $workerArguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$workerPath`""
  if (![string]::IsNullOrWhiteSpace($DnsServer)) { $workerArguments += " -DnsServer `"$DnsServer`"" }
  $startInfo.Arguments = $workerArguments
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start isolated DNS fixture case '$CaseName'." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) { try { $process.Kill() } catch { } }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      Stdout = $stdout
      Stderr = $stderr
      Queries = @(Read-PublicDnsQueries $logPath)
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-PublicDnsQuery([object]$Result, [string]$CaseName, [string]$ExpectedServer = $null) {
  Assert-PublicDnsFixture ($Result.Queries.Count -eq 1) "$CaseName must issue exactly one mocked DNS query."
  Assert-PublicDnsFixture ($Result.Queries[0].name -ceq "assist.example.test." -and $Result.Queries[0].type -ceq "A_AAAA") "$CaseName did not issue the normalized absolute A/AAAA query."
  $serverExpected = ![string]::IsNullOrWhiteSpace($ExpectedServer)
  Assert-PublicDnsFixture ([bool]$Result.Queries[0].serverSpecified -eq $serverExpected) "$CaseName used the wrong explicit-server setting."
  if ($serverExpected) {
    Assert-PublicDnsFixture ($Result.Queries[0].server -ceq $ExpectedServer) "$CaseName did not forward the normalized DNS server '$ExpectedServer'."
  } elseif ($null -ne $Result.Queries[0].server) {
    Assert-PublicDnsFixture ($false) "$CaseName unexpectedly forwarded a DNS server."
  }
}

function Assert-PublicDnsPass([string]$Message) {
  $script:passCount++
  Write-Host "PASS $Message"
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  $records = @(
    [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.10" },
    [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:0db8:0000:0000:0000:0000:0000:0001" },
    [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:db8::1" },
    [pscustomobject]@{ Type = "CNAME"; IPAddress = $null }
  )

  if ($TtlOnly) {
    $ttlRecords = @(
      [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.10"; TTL = 120 },
      [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.11"; TTL = 30 },
      [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:db8::1"; TTL = 60 },
      [pscustomobject]@{ Type = "CNAME"; IPAddress = $null; TTL = 1 }
    )
    $expectedTtlAddresses = @("203.0.113.10", "203.0.113.11", "2001:db8::1")

    $minimumJson = Invoke-PublicDnsFixture -CaseName "minimum A/AAAA TTL" -ExpectedAddress $expectedTtlAddresses -Json -Records $ttlRecords
    $minimumDocument = Assert-PublicDnsJson $minimumJson 0 "OK"
    Assert-PublicDnsQuery $minimumJson "Minimum A/AAAA TTL"
    $minimumTtlProperty = $minimumDocument.PSObject.Properties["minimumTtlSeconds"]
    Assert-PublicDnsFixture ($null -ne $minimumTtlProperty -and $minimumTtlProperty.Value -eq 30) "JSON did not report the minimum valid A/AAAA TTL in seconds."
    Assert-PublicDnsFixture ($minimumDocument.matchesExpected -eq $true) "Adding TTL reporting changed the canonical A/AAAA address match."
    Assert-PublicDnsPass "JSON reports the minimum valid TTL across A and AAAA records from one query"

    $minimumText = Invoke-PublicDnsFixture -CaseName "human-readable minimum TTL" -ExpectedAddress $expectedTtlAddresses -Records $ttlRecords
    Assert-PublicDnsFixture ($minimumText.ExitCode -eq 0 -and !$minimumText.TimedOut) "Human-readable TTL output failed. stdout=$($minimumText.Stdout); stderr=$($minimumText.Stderr)"
    Assert-PublicDnsQuery $minimumText "Human-readable minimum TTL"
    Assert-PublicDnsFixture ($minimumText.Stdout -match '(?im)^.*ttl.*30.*$') "Human-readable output omitted the minimum 30-second TTL. stdout=$($minimumText.Stdout)"
    Assert-PublicDnsFixture ($minimumText.Stdout -notmatch '\{' -and $minimumText.Stdout -notmatch '(?i)remoteReachabilityVerified') "Human-readable TTL output unexpectedly emitted JSON."
    Assert-PublicDnsPass "text output includes the same minimum TTL without changing the match"

    $zeroTtlRecords = @(
      [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.10"; TTL = 0 },
      [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:db8::1"; TTL = 45 }
    )
    $zeroTtl = Invoke-PublicDnsFixture -CaseName "zero TTL" -ExpectedAddress @("203.0.113.10", "2001:db8::1") -Json -Records $zeroTtlRecords
    $zeroTtlDocument = Assert-PublicDnsJson $zeroTtl 0 "OK"
    Assert-PublicDnsQuery $zeroTtl "Zero TTL"
    $zeroTtlProperty = $zeroTtlDocument.PSObject.Properties["minimumTtlSeconds"]
    Assert-PublicDnsFixture ($null -ne $zeroTtlProperty -and $zeroTtlProperty.Value -eq 0) "A valid zero-second TTL was not preserved."
    Assert-PublicDnsPass "a valid zero-second TTL is reported rather than treated as missing"

    $missingTtlRecords = @(
      [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.10"; TTL = 300 },
      [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:db8::1" }
    )
    $missingTtlJson = Invoke-PublicDnsFixture -CaseName "missing TTL" -ExpectedAddress @("203.0.113.10", "2001:db8::1") -Json -Records $missingTtlRecords
    $missingTtlDocument = Assert-PublicDnsJson $missingTtlJson 0 "OK"
    Assert-PublicDnsQuery $missingTtlJson "Missing TTL"
    $missingTtlProperty = $missingTtlDocument.PSObject.Properties["minimumTtlSeconds"]
    Assert-PublicDnsFixture ($null -ne $missingTtlProperty -and $null -eq $missingTtlProperty.Value -and $missingTtlDocument.matchesExpected -eq $true) "A missing TTL did not become unknown while preserving address status."
    Assert-PublicDnsPass "a missing record TTL is unknown without changing successful address verification"

    foreach ($invalidTtl in @(-1, "not-a-ttl", 1.5)) {
      $invalidTtlRecords = @(
        [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.10"; TTL = 90 },
        [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:db8::1"; TTL = $invalidTtl }
      )
      $invalidTtlJson = Invoke-PublicDnsFixture -CaseName "invalid TTL $invalidTtl" -ExpectedAddress @("203.0.113.11") -Json -Records $invalidTtlRecords
      $invalidTtlDocument = Assert-PublicDnsJson $invalidTtlJson 1 "MISMATCH" "address_mismatch"
      Assert-PublicDnsQuery $invalidTtlJson "Invalid TTL $invalidTtl"
      $invalidTtlProperty = $invalidTtlDocument.PSObject.Properties["minimumTtlSeconds"]
      Assert-PublicDnsFixture ($null -ne $invalidTtlProperty -and $null -eq $invalidTtlProperty.Value -and $invalidTtlDocument.matchesExpected -eq $false) "Invalid TTL '$invalidTtl' changed address status or was not reported as unknown."
    }
    Assert-PublicDnsPass "negative, nonnumeric, and fractional TTL values are unknown without changing mismatch status"

    Write-Host "PASS total: $script:passCount public DNS TTL checks"
    return
  }

  if ($DnsServerOnly) {
    $expectedAddress = @("203.0.113.10", "2001:db8::1")
    $dnsServerRecords = @(
      [pscustomobject]@{ Type = "A"; IPAddress = "203.0.113.10"; TTL = 120 },
      [pscustomobject]@{ Type = "AAAA"; IPAddress = "2001:db8::1"; TTL = 60 }
    )

    $defaultJson = Invoke-PublicDnsFixture -CaseName "default resolver" -ExpectedAddress $expectedAddress -Json -Records $dnsServerRecords
    $defaultDocument = Assert-PublicDnsJson $defaultJson 0 "OK"
    Assert-PublicDnsQuery $defaultJson "Default resolver"
    Assert-PublicDnsFixture ($defaultDocument.dnsServer -ceq "system_default") "Default JSON did not identify the system resolver without reading local DNS configuration."
    Assert-PublicDnsPass "default resolver remains unchanged and is identified as system_default"

    $ipv4Json = Invoke-PublicDnsFixture -CaseName "explicit IPv4 resolver" -ExpectedAddress $expectedAddress -DnsServer "8.8.8.8" -Json -Records $dnsServerRecords
    $ipv4Document = Assert-PublicDnsJson $ipv4Json 0 "OK"
    Assert-PublicDnsQuery $ipv4Json "Explicit IPv4 resolver" "8.8.8.8"
    Assert-PublicDnsFixture ($ipv4Document.dnsServer -ceq "8.8.8.8" -and $ipv4Document.matchesExpected -eq $true) "IPv4 resolver was not reported or matching address behavior changed."
    Assert-PublicDnsPass "explicit IPv4 resolver reaches the existing single query and matches"

    $ipv6Input = "2001:4860:4860:0000:0000:0000:0000:8888"
    $ipv6Canonical = "2001:4860:4860::8888"
    $ipv6Text = Invoke-PublicDnsFixture -CaseName "explicit IPv6 resolver text" -ExpectedAddress $expectedAddress -DnsServer $ipv6Input -Records $dnsServerRecords
    Assert-PublicDnsFixture ($ipv6Text.ExitCode -eq 0 -and !$ipv6Text.TimedOut) "Explicit IPv6 text query failed. stdout=$($ipv6Text.Stdout); stderr=$($ipv6Text.Stderr)"
    Assert-PublicDnsQuery $ipv6Text "Explicit IPv6 resolver" $ipv6Canonical
    Assert-PublicDnsFixture ($ipv6Text.Stdout.Contains("DNS resolver: $ipv6Canonical") -and $ipv6Text.Stdout -notmatch '\{' -and $ipv6Text.Stdout -notmatch '(?i)resolver configuration') "Text did not report the normalized IPv6 resolver or exposed local configuration. stdout=$($ipv6Text.Stdout)"
    Assert-PublicDnsPass "explicit IPv6 resolver is canonicalized in text and forwarded once"

    $mismatch = Invoke-PublicDnsFixture -CaseName "selected resolver address mismatch" -ExpectedAddress @("203.0.113.99") -DnsServer "1.1.1.1" -Json -Records $dnsServerRecords
    $mismatchDocument = Assert-PublicDnsJson $mismatch 1 "MISMATCH" "address_mismatch"
    Assert-PublicDnsQuery $mismatch "Selected resolver mismatch" "1.1.1.1"
    Assert-PublicDnsFixture ($mismatchDocument.dnsServer -ceq "1.1.1.1" -and $mismatchDocument.matchesExpected -eq $false) "Specifying a resolver changed the existing mismatch behavior."
    Assert-PublicDnsPass "explicit resolver preserves address mismatch and nonzero exit behavior"

    $lookupFailure = Invoke-PublicDnsFixture -CaseName "selected resolver failure" -DnsServer "9.9.9.9" -Json -Scenario "failure" -Records $dnsServerRecords
    $failureDocument = Assert-PublicDnsJson $lookupFailure 1 "ERROR" "dns_lookup_failed"
    Assert-PublicDnsQuery $lookupFailure "Selected resolver failure" "9.9.9.9"
    Assert-PublicDnsFixture ($failureDocument.dnsServer -ceq "9.9.9.9") "Resolver failure omitted the normalized selected resolver."
    Assert-PublicDnsFixture (!$lookupFailure.Stdout.Contains("synthetic-synthetic resolver exception") -and !$lookupFailure.Stderr.Contains("synthetic-synthetic resolver exception")) "Selected resolver failure leaked the raw exception."
    Assert-PublicDnsPass "selected resolver failure keeps its fixed category and sanitized output"

    $invalidServer = Invoke-PublicDnsFixture -CaseName "hostname rejected as resolver" -DnsServer "resolver.example.test" -Json -Records $dnsServerRecords
    $invalidServerDocument = Assert-PublicDnsJson $invalidServer 1 "ERROR" "invalid_dns_server"
    Assert-PublicDnsFixture ($invalidServer.Queries.Count -eq 0 -and $null -eq $invalidServerDocument.dnsServer) "A hostname resolver was queried or reported instead of rejecting the invalid server before lookup."
    Assert-PublicDnsPass "invalid resolver hostnames are rejected before DNS query"

    Write-Host "PASS total: $script:passCount public DNS server selection checks"
    return
  }

  $matching = Invoke-PublicDnsFixture -CaseName "canonical A/AAAA match" -Domain "ASSIST.Example.test." -ExpectedAddress @("203.0.113.10", "2001:db8::1", "2001:0db8:0:0:0:0:0:1") -Json -Records $records
  $matchingDocument = Assert-PublicDnsJson $matching 0 "OK"
  Assert-PublicDnsQuery $matching "Canonical A/AAAA match"
  Assert-PublicDnsFixture ($matchingDocument.domain -ceq "assist.example.test" -and $matchingDocument.matchesExpected -eq $true) "The domain or canonical expected-set match was reported incorrectly."
  $matchingAddresses = @($matchingDocument.addresses | ForEach-Object { [string]$_ } | Sort-Object -Unique)
  Assert-PublicDnsFixture (($matchingAddresses -join ",") -ceq "2001:db8::1,203.0.113.10") "A/AAAA addresses were not normalized and deduplicated. Addresses=$($matchingDocument.addresses -join ',')"
  $matchingExpected = @($matchingDocument.expectedAddresses | ForEach-Object { [string]$_ } | Sort-Object -Unique)
  Assert-PublicDnsFixture (($matchingExpected -join ",") -ceq "2001:db8::1,203.0.113.10") "Expected addresses were not normalized and deduplicated."
  Assert-PublicDnsPass "JSON success canonicalizes, deduplicates, and matches A+AAAA address sets"

  $mismatch = Invoke-PublicDnsFixture -CaseName "address-set mismatch" -ExpectedAddress @("203.0.113.11") -Json -Records $records
  $mismatchDocument = Assert-PublicDnsJson $mismatch 1 "MISMATCH" "address_mismatch"
  Assert-PublicDnsQuery $mismatch "Address-set mismatch"
  Assert-PublicDnsFixture ($mismatchDocument.matchesExpected -eq $false -and @($mismatchDocument.addresses).Count -eq 2) "Address-set mismatch omitted the observed answer set."
  Assert-PublicDnsPass "JSON address-set mismatch returns address_mismatch and a nonzero exit"

  $noRecords = Invoke-PublicDnsFixture -CaseName "empty DNS response" -Json -Records @()
  $noRecordsDocument = Assert-PublicDnsJson $noRecords 1 "ERROR" "no_a_aaaa_records"
  Assert-PublicDnsQuery $noRecords "Empty DNS response"
  Assert-PublicDnsFixture (@($noRecordsDocument.addresses).Count -eq 0) "An empty DNS response reported address records."
  Assert-PublicDnsFixture ($null -eq $noRecordsDocument.expectedAddresses) "An error result without -ExpectedAddress must report expectedAddresses=null."
  Assert-PublicDnsPass "empty A/AAAA response has a fixed error category"

  $missingCommand = Invoke-PublicDnsFixture -CaseName "resolver command unavailable" -Json -Scenario "command-missing" -Records $records
  $missingCommandDocument = Assert-PublicDnsJson $missingCommand 1 "ERROR" "dns_command_not_found"
  Assert-PublicDnsFixture ($missingCommand.Queries.Count -eq 0 -and $null -eq $missingCommandDocument.expectedAddresses) "An unavailable resolver command should fail before querying and report no expected address set."
  Assert-PublicDnsPass "missing Resolve-DnsName is classified before any resolver call"

  $lookupFailure = Invoke-PublicDnsFixture -CaseName "resolver failure" -Json -Scenario "failure" -Records $records
  $lookupFailureDocument = Assert-PublicDnsJson $lookupFailure 1 "ERROR" "dns_lookup_failed"
  Assert-PublicDnsQuery $lookupFailure "Resolver failure"
  Assert-PublicDnsFixture (!$lookupFailure.Stdout.Contains("synthetic resolver exception") -and !$lookupFailure.Stderr.Contains("synthetic resolver exception")) "A resolver error exposed its raw exception text."
  Assert-PublicDnsPass "resolver failure is classified without exposing raw exception details"

  $invalidDomain = Invoke-PublicDnsFixture -CaseName "invalid domain" -Domain "not-a-domain" -Json -Records $records
  $invalidDomainDocument = Assert-PublicDnsJson $invalidDomain 1 "ERROR" "invalid_domain"
  Assert-PublicDnsFixture ($invalidDomain.Queries.Count -eq 0 -and $null -eq $invalidDomainDocument.domain) "An invalid domain reached the resolver or produced a normalized domain."
  Assert-PublicDnsPass "invalid DNS domain is rejected before resolver invocation"

  $invalidExpected = Invoke-PublicDnsFixture -CaseName "invalid expected address" -ExpectedAddress @("not-an-ip") -Json -Records $records
  $invalidExpectedDocument = Assert-PublicDnsJson $invalidExpected 1 "ERROR" "invalid_expected_address"
  Assert-PublicDnsFixture ($invalidExpected.Queries.Count -eq 0 -and $null -eq $invalidExpectedDocument.expectedAddresses) "An invalid expected IP reached the resolver or was retained in JSON. QueryCount=$($invalidExpected.Queries.Count); domain='$($invalidExpectedDocument.domain)'; expectedAddresses='$($invalidExpectedDocument.expectedAddresses)'"
  Assert-PublicDnsPass "invalid expected IP is rejected before resolver invocation"

  $textSuccess = Invoke-PublicDnsFixture -CaseName "human-readable success" -Records $records -ExpectedAddress @("203.0.113.10", "2001:db8::1")
  Assert-PublicDnsFixture ($textSuccess.ExitCode -eq 0 -and !$textSuccess.TimedOut) "Human-readable DNS success failed. stdout=$($textSuccess.Stdout); stderr=$($textSuccess.Stderr)"
  Assert-PublicDnsQuery $textSuccess "Human-readable success"
  Assert-PublicDnsFixture ($textSuccess.Stdout -match "Public server DNS preflight" -and $textSuccess.Stdout -match "A/AAAA addresses" -and $textSuccess.Stdout -match "Expected address set: MATCH" -and $textSuccess.Stdout -match "does not verify external reachability, TCP, TLS, or ACME issuance") "Human-readable output omitted the address result or DNS-only limitation. stdout=$($textSuccess.Stdout)"
  Assert-PublicDnsFixture ($textSuccess.Stdout -notmatch '\{' -and !$textSuccess.Stdout.Contains("synthetic-")) "Human-readable mode leaked JSON or fixture secrets."
  Assert-PublicDnsPass "default human-readable mode reports the match and DNS-only scope"

  Write-Host "PASS total: $script:passCount public DNS synthetic checks"
} finally {
  foreach ($name in $environmentNames) {
    if ($null -eq $previousEnvironment[$name]) {
      [Environment]::SetEnvironmentVariable($name, $null, "Process")
    } else {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
  }
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if ($resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path -Leaf $resolvedFixtureRoot) -match '^remoteassist-public-dns-test-[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
