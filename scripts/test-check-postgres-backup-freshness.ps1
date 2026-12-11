[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "check-postgres-backup-freshness.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "PostgreSQL backup freshness checker is missing."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-backup-freshness-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureDirectories = @{}
$passCount = 0
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue

function Assert-FreshnessFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function New-FreshnessDirectory([string]$Name) {
  $path = Join-Path $fixtureRoot $Name
  New-Item -ItemType Directory -Path $path -Force | Out-Null
  $fixtureDirectories[$Name] = $path
  return $path
}

function Add-FreshnessArchive([string]$Directory, [DateTime]$TimestampUtc, [string]$Label, [switch]$ChecksumMismatch) {
  $timestamp = [DateTime]::SpecifyKind($TimestampUtc, [DateTimeKind]::Utc)
  $timestampText = $timestamp.ToString("yyyyMMddTHHmmssfffZ", [Globalization.CultureInfo]::InvariantCulture)
  $name = "remoteassist-backup-$timestampText-$([Guid]::NewGuid().ToString('N')).dump"
  $path = Join-Path $Directory $name
  $bytes = [System.Text.Encoding]::ASCII.GetBytes("PGDMP synthetic freshness archive $Label")
  [System.IO.File]::WriteAllBytes($path, $bytes)
  $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ChecksumMismatch) { $hash = "0" * 64 }
  [System.IO.File]::WriteAllText("$path.sha256", "$hash`n", [System.Text.Encoding]::ASCII)
  return [pscustomobject]@{ Path = $path; Name = $name; Timestamp = $timestamp; TimestampText = $timestamp.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture) }
}

function Get-FreshnessDirectorySnapshot([string]$Directory) {
  $records = @()
  foreach ($entry in @(Get-ChildItem -LiteralPath $Directory -Force)) {
    $attributes = [System.IO.File]::GetAttributes($entry.FullName)
    $length = ""
    $hash = ""
    if (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0 -and
        ($attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
      $length = [string]$entry.Length
      $hash = (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash
    }
    $records += "{0}|{1}|{2}|{3}" -f $entry.Name, $attributes, $length, $hash
  }
  return @($records | Sort-Object)
}

function Invoke-FreshnessChecker([string]$Directory, [int]$MaxAgeHours) {
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $shellPath
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $arguments = @(
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", $sourceScript, "-BackupDirectory", $Directory, "-MaxAgeHours", [string]$MaxAgeHours
  )
  if ($startInfo.PSObject.Properties["ArgumentList"]) {
    foreach ($argument in $arguments) { $startInfo.ArgumentList.Add([string]$argument) }
  } else {
    $startInfo.Arguments = [string]::Join(" ", [string[]]@($arguments | ForEach-Object {
      '"' + ([string]$_).Replace('"', '\"') + '"'
    }))
  }

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the freshness checker fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) { try { $process.Kill() } catch { } }
    return [pscustomobject]@{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      Stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
      Stderr = $stderrTask.GetAwaiter().GetResult().Trim()
    }
  } finally {
    $process.Dispose()
  }
}

function Read-FreshnessJson($Result, [string]$CaseName) {
  Assert-FreshnessFixture (!$Result.TimedOut) "${CaseName}: checker exceeded its 15-second bound."
  Assert-FreshnessFixture ([string]::IsNullOrEmpty($Result.Stderr)) "${CaseName}: unexpected stderr: $($Result.Stderr)"
  try {
    $document = ConvertFrom-Json -InputObject $Result.Stdout -ErrorAction Stop
  } catch {
    throw "${CaseName}: checker did not emit one valid JSON document: $($Result.Stdout)"
  }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  Assert-FreshnessFixture (($properties -join ",") -ceq "backupAgeHours,error,healthy,lastBackupUtc,maxAgeHours,status,validBackupCount") "${CaseName}: unexpected JSON fields."
  return $document
}

function Convert-FreshnessTimestamp([object]$Value) {
  if ($Value -is [DateTime]) {
    return $Value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
  }
  return [string]$Value
}

function Assert-FreshnessResult($Result, [string]$CaseName, [string]$ExpectedStatus, [bool]$ExpectedHealthy, [string]$ExpectedError, [int]$ExpectedValidCount) {
  $document = Read-FreshnessJson $Result $CaseName
  $expectedExit = if ($ExpectedHealthy) { 0 } else { 1 }
  Assert-FreshnessFixture ($Result.ExitCode -eq $expectedExit) "${CaseName}: expected exit $expectedExit, got $($Result.ExitCode), output=$($Result.Stdout)"
  $errorMatches = if ([string]::IsNullOrEmpty($ExpectedError)) { $null -eq $document.error } else { $document.error -ceq $ExpectedError }
  Assert-FreshnessFixture ($document.status -ceq $ExpectedStatus -and $document.healthy -eq $ExpectedHealthy -and
    $document.maxAgeHours -eq 24 -and $errorMatches -and
    $document.validBackupCount -eq $ExpectedValidCount) "${CaseName}: fixed status fields mismatch: $($Result.Stdout)"
  return $document
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  $sourceText = [System.IO.File]::ReadAllText($sourceScript)
  Assert-FreshnessFixture ($sourceText -notmatch '(?i)\b(docker|docker-compose|psql|pg_dump|pg_restore)\b') "Freshness checker contains a Docker or database command."
  Assert-FreshnessFixture ($sourceText -notmatch '(?i)\b(New-Item|Remove-Item|Move-Item|Copy-Item|Set-Content|Add-Content|Out-File)\b') "Freshness checker contains a filesystem mutation command."

  $now = [DateTime]::UtcNow

  $freshDirectory = New-FreshnessDirectory "fresh"
  $freshArchive = Add-FreshnessArchive $freshDirectory $now.AddHours(-1) "fresh"
  $freshBefore = @(Get-FreshnessDirectorySnapshot $freshDirectory)
  $freshResult = Invoke-FreshnessChecker $freshDirectory 24
  $freshDocument = Assert-FreshnessResult $freshResult "recent valid backup" "HEALTHY" $true $null 1
  $freshAfter = @(Get-FreshnessDirectorySnapshot $freshDirectory)
  Assert-FreshnessFixture (($freshBefore -join "`n") -ceq ($freshAfter -join "`n")) "Recent valid backup changed its input directory."
  Assert-FreshnessFixture ((Convert-FreshnessTimestamp $freshDocument.lastBackupUtc) -ceq $freshArchive.TimestampText -and
    $freshDocument.backupAgeHours -ge 0 -and $freshDocument.backupAgeHours -le 24) "Recent valid backup reported an invalid timestamp or age."
  $passCount++
  Write-Host "PASS recent valid backup is HEALTHY with timestamp/age and unchanged inputs"

  $staleDirectory = New-FreshnessDirectory "stale"
  $staleArchive = Add-FreshnessArchive $staleDirectory $now.AddHours(-48) "stale"
  $staleBefore = @(Get-FreshnessDirectorySnapshot $staleDirectory)
  $staleResult = Invoke-FreshnessChecker $staleDirectory 24
  $staleDocument = Assert-FreshnessResult $staleResult "stale valid backup" "STALE" $false "latest_backup_stale" 1
  $staleAfter = @(Get-FreshnessDirectorySnapshot $staleDirectory)
  Assert-FreshnessFixture (($staleBefore -join "`n") -ceq ($staleAfter -join "`n")) "Stale backup changed its input directory."
  Assert-FreshnessFixture ((Convert-FreshnessTimestamp $staleDocument.lastBackupUtc) -ceq $staleArchive.TimestampText -and $staleDocument.backupAgeHours -gt 24) "Stale backup reported an invalid timestamp or age."
  $passCount++
  Write-Host "PASS stale valid backup is STALE with fixed error and unchanged inputs"

  $mismatchDirectory = New-FreshnessDirectory "mismatch"
  $mismatchArchive = Add-FreshnessArchive $mismatchDirectory $now.AddHours(-1) "newer-mismatch" -ChecksumMismatch
  $mismatchBefore = @(Get-FreshnessDirectorySnapshot $mismatchDirectory)
  $mismatchResult = Invoke-FreshnessChecker $mismatchDirectory 24
  $mismatchDocument = Assert-FreshnessResult $mismatchResult "checksum-mismatch-only backup" "ERROR" $false "no_valid_backups" 0
  $mismatchAfter = @(Get-FreshnessDirectorySnapshot $mismatchDirectory)
  Assert-FreshnessFixture (($mismatchBefore -join "`n") -ceq ($mismatchAfter -join "`n")) "Checksum-mismatch backup changed its input directory."
  Assert-FreshnessFixture ($mismatchDocument.lastBackupUtc -eq $null -and $mismatchDocument.backupAgeHours -eq $null) "No-valid-backup result reported a timestamp or age."
  $passCount++
  Write-Host "PASS checksum-mismatch-only directory returns no_valid_backups without modification"

  $mixedDirectory = New-FreshnessDirectory "mixed"
  $oldArchive = Add-FreshnessArchive $mixedDirectory $now.AddHours(-48) "older-valid"
  $newerMismatch = Add-FreshnessArchive $mixedDirectory $now.AddHours(-1) "newer-mismatch" -ChecksumMismatch
  $mixedBefore = @(Get-FreshnessDirectorySnapshot $mixedDirectory)
  $mixedResult = Invoke-FreshnessChecker $mixedDirectory 24
  $mixedDocument = Assert-FreshnessResult $mixedResult "newer mismatch excluded" "STALE" $false "latest_backup_stale" 1
  $mixedAfter = @(Get-FreshnessDirectorySnapshot $mixedDirectory)
  Assert-FreshnessFixture (($mixedBefore -join "`n") -ceq ($mixedAfter -join "`n")) "Mixed backup directory changed its input files."
  $mixedTimestamp = Convert-FreshnessTimestamp $mixedDocument.lastBackupUtc
  Assert-FreshnessFixture ($mixedTimestamp -ceq $oldArchive.TimestampText -and $mixedTimestamp -ne $newerMismatch.TimestampText) "Checksum-mismatched newer backup was counted as latest valid backup."
  $passCount++
  Write-Host "PASS newer checksum mismatch is excluded from latest valid backup selection"

  $futureDirectory = New-FreshnessDirectory "future"
  $futureArchive = Add-FreshnessArchive $futureDirectory $now.AddHours(1) "future"
  $futureBefore = @(Get-FreshnessDirectorySnapshot $futureDirectory)
  $futureResult = Invoke-FreshnessChecker $futureDirectory 24
  $futureDocument = Assert-FreshnessResult $futureResult "future-only backup" "ERROR" $false "future_backup_timestamp" 1
  $futureAfter = @(Get-FreshnessDirectorySnapshot $futureDirectory)
  Assert-FreshnessFixture (($futureBefore -join "`n") -ceq ($futureAfter -join "`n")) "Future backup changed its input directory."
  Assert-FreshnessFixture ($futureDocument.lastBackupUtc -eq $null -and $futureDocument.backupAgeHours -eq $null) "Future-only result reported a usable backup timestamp."
  $passCount++
  Write-Host "PASS future timestamp cannot be treated as a fresh backup"

  Write-Host ("Freshness fixture: {0} focused cases passed." -f $passCount)
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if (!$resolvedFixtureRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or
      !$resolvedFixtureRoot.Contains("remoteassist-backup-freshness-test-")) {
    throw "Refusing to remove a temporary fixture outside the expected TEMP prefix."
  }
  if (Test-Path -LiteralPath $resolvedFixtureRoot) { Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force }
  $global:LASTEXITCODE = $previousLastExitCode
}
