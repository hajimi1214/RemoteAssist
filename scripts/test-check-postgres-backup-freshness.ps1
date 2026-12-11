[CmdletBinding()]
param(
  [switch]$RejectedCandidatesOnly,
  [switch]$ContentsOnly,
  [switch]$LockOnly
)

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

function Invoke-FreshnessChecker([string]$Directory, [int]$MaxAgeHours, [switch]$CheckArchiveContents, [string]$PathOverride = $null) {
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
  if ($CheckArchiveContents) { $arguments += "-CheckArchiveContents" }
  if ($startInfo.PSObject.Properties["ArgumentList"]) {
    foreach ($argument in $arguments) { $startInfo.ArgumentList.Add([string]$argument) }
  } else {
    $startInfo.Arguments = [string]::Join(" ", [string[]]@($arguments | ForEach-Object {
      '"' + ([string]$_).Replace('"', '\"') + '"'
    }))
  }

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if ($PSBoundParameters.ContainsKey("PathOverride")) { $startInfo.Environment["PATH"] = $PathOverride }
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

function Read-FreshnessJson($Result, [string]$CaseName, [switch]$ExpectContentsField) {
  Assert-FreshnessFixture (!$Result.TimedOut) "${CaseName}: checker exceeded its 15-second bound."
  Assert-FreshnessFixture ([string]::IsNullOrEmpty($Result.Stderr)) "${CaseName}: unexpected stderr: $($Result.Stderr)"
  try {
    $document = ConvertFrom-Json -InputObject $Result.Stdout -ErrorAction Stop
  } catch {
    throw "${CaseName}: checker did not emit one valid JSON document: $($Result.Stdout)"
  }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  $expectedProperties = if ($ExpectContentsField) {
    "backupAgeHours,contentsChecked,error,healthy,lastBackupUtc,maxAgeHours,rejectedBackupCount,status,validBackupCount,warning"
  } else {
    "backupAgeHours,error,healthy,lastBackupUtc,maxAgeHours,rejectedBackupCount,status,validBackupCount,warning"
  }
  Assert-FreshnessFixture (($properties -join ",") -ceq $expectedProperties) "${CaseName}: unexpected JSON fields."
  return $document
}

function Convert-FreshnessTimestamp([object]$Value) {
  if ($Value -is [DateTime]) {
    return $Value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
  }
  return [string]$Value
}

function Assert-FreshnessResult($Result, [string]$CaseName, [string]$ExpectedStatus, [bool]$ExpectedHealthy, [string]$ExpectedError, [int]$ExpectedValidCount, [int]$ExpectedRejectedCount = 0, [switch]$ExpectContentsField) {
  $document = Read-FreshnessJson $Result $CaseName -ExpectContentsField:$ExpectContentsField
  $expectedExit = if ($ExpectedHealthy) { 0 } else { 1 }
  Assert-FreshnessFixture ($Result.ExitCode -eq $expectedExit) "${CaseName}: expected exit $expectedExit, got $($Result.ExitCode), output=$($Result.Stdout)"
  $errorMatches = if ([string]::IsNullOrEmpty($ExpectedError)) { $null -eq $document.error } else { $document.error -ceq $ExpectedError }
  $expectedWarning = if ($ExpectedRejectedCount -gt 0) { "backup_candidates_rejected" } else { $null }
  $warningMatches = if ($null -eq $expectedWarning) { $null -eq $document.warning } else { $document.warning -ceq $expectedWarning }
  Assert-FreshnessFixture ($document.status -ceq $ExpectedStatus -and $document.healthy -eq $ExpectedHealthy -and
    $document.maxAgeHours -eq 24 -and $errorMatches -and $warningMatches -and
    $document.rejectedBackupCount -eq $ExpectedRejectedCount -and
    $document.validBackupCount -eq $ExpectedValidCount) "${CaseName}: fixed status fields mismatch: $($Result.Stdout)"
  return $document
}

function Write-FakePgRestore([string]$Directory, [string]$LogPath, [int]$ExitCode, [switch]$EmitSensitiveOutput) {
  $scriptPath = Join-Path $Directory "pg_restore.cmd"
  $lines = @("@echo off", ('echo %*>"{0}"' -f $LogPath))
  if ($EmitSensitiveOutput) {
    $lines += "echo PRIVATE-PG-RESTORE-STDOUT-MARKER"
    $lines += "echo PRIVATE-PG-RESTORE-STDERR-MARKER 1>&2"
  }
  $lines += "exit /b $ExitCode"
  [System.IO.File]::WriteAllLines($scriptPath, [string[]]$lines, [System.Text.Encoding]::ASCII)
  return $scriptPath
}

function Assert-FreshnessOutputRedacted($Result, [string]$CaseName, [string]$Directory, [string[]]$SensitiveValues) {
  $output = [string]$Result.Stdout
  Assert-FreshnessFixture (!$output.Contains($Directory)) "${CaseName}: output exposed the backup directory."
  foreach ($value in $SensitiveValues) {
    if (![string]::IsNullOrEmpty($value)) {
      Assert-FreshnessFixture (!$output.Contains($value)) "${CaseName}: output exposed a backup filename or content marker."
    }
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  $sourceText = [System.IO.File]::ReadAllText($sourceScript)
  Assert-FreshnessFixture ($sourceText -notmatch '(?i)\b(docker|docker-compose)\b') "Freshness checker contains a Docker command."
  Assert-FreshnessFixture ($sourceText -notmatch '(?i)\b(New-Item|Remove-Item|Move-Item|Copy-Item|Set-Content|Add-Content|Out-File)\b') "Freshness checker contains a filesystem mutation command."

  $now = [DateTime]::UtcNow

  if ($LockOnly) {
    $unlockedDirectory = New-FreshnessDirectory "unlocked-backup"
    $unlockedArchive = Add-FreshnessArchive $unlockedDirectory $now.AddHours(-1) "unlocked-private-marker"
    $unlockedMarkerPath = Join-Path $unlockedDirectory ".$($unlockedArchive.Name).lock"
    $absentMarkerBefore = @(Get-FreshnessDirectorySnapshot $unlockedDirectory)
    $absentMarkerResult = Invoke-FreshnessChecker $unlockedDirectory 24
    $null = Assert-FreshnessResult $absentMarkerResult "backup without lock marker" "HEALTHY" $true $null 1 0
    Assert-FreshnessFixture (!(Test-Path -LiteralPath $unlockedMarkerPath)) "Freshness scan created a lock marker for a legacy backup."
    $absentMarkerAfter = @(Get-FreshnessDirectorySnapshot $unlockedDirectory)
    Assert-FreshnessFixture (($absentMarkerBefore -join "`n") -ceq ($absentMarkerAfter -join "`n")) "Scanning a backup without a lock marker changed its input files."
    $passCount++
    Write-Host "PASS backup without lock marker remains valid and no marker is created"

    [System.IO.File]::WriteAllBytes($unlockedMarkerPath, [byte[]]@())
    $unlockedBefore = @(Get-FreshnessDirectorySnapshot $unlockedDirectory)
    $unlockedResult = Invoke-FreshnessChecker $unlockedDirectory 24
    $null = Assert-FreshnessResult $unlockedResult "backup with unlocked marker" "HEALTHY" $true $null 1 0
    $unlockedAfter = @(Get-FreshnessDirectorySnapshot $unlockedDirectory)
    Assert-FreshnessFixture (($unlockedBefore -join "`n") -ceq ($unlockedAfter -join "`n")) "Scanning a backup with an unlocked marker changed its archive, sidecar or marker."
    $passCount++
    Write-Host "PASS existing unlocked marker permits validation and remains unchanged"

    $lockedDirectory = New-FreshnessDirectory "locked-backup"
    $olderArchive = Add-FreshnessArchive $lockedDirectory $now.AddHours(-2) "older-valid-private-marker"
    $lockedArchive = Add-FreshnessArchive $lockedDirectory $now.AddHours(-1) "locked-newer-private-marker"
    $lockedMarkerPath = Join-Path $lockedDirectory ".$($lockedArchive.Name).lock"
    [System.IO.File]::WriteAllBytes($lockedMarkerPath, [byte[]]@())
    $lockedBefore = @(Get-FreshnessDirectorySnapshot $lockedDirectory)
    $markerHandle = $null
    $archiveHandle = $null
    $sidecarHandle = $null
    try {
      $markerHandle = [System.IO.File]::Open($lockedMarkerPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $archiveHandle = [System.IO.File]::Open($lockedArchive.Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $sidecarHandle = [System.IO.File]::Open("$($lockedArchive.Path).sha256", [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $lockedResult = Invoke-FreshnessChecker $lockedDirectory 24
      $lockedDocument = Assert-FreshnessResult $lockedResult "newest backup locked" "HEALTHY" $true $null 1 0
      Assert-FreshnessFixture ((Convert-FreshnessTimestamp $lockedDocument.lastBackupUtc) -ceq $olderArchive.TimestampText) "A locked newest candidate replaced the latest available valid backup."
      Assert-FreshnessOutputRedacted $lockedResult "newest backup locked" $lockedDirectory @(
        $olderArchive.Name, $lockedArchive.Name, "older-valid-private-marker", "locked-newer-private-marker"
      )
    } finally {
      if ($sidecarHandle) { $sidecarHandle.Dispose() }
      if ($archiveHandle) { $archiveHandle.Dispose() }
      if ($markerHandle) { $markerHandle.Dispose() }
    }
    $lockedAfter = @(Get-FreshnessDirectorySnapshot $lockedDirectory)
    Assert-FreshnessFixture (($lockedBefore -join "`n") -ceq ($lockedAfter -join "`n")) "Skipping a locked candidate changed its archive, sidecar or marker."
    $passCount++
    Write-Host "PASS held exclusive marker skips the newest candidate without rejection and selects the older valid backup"
    Write-Host ("Freshness lock fixture: {0} focused cases passed." -f $passCount)
    return
  }

  if ($ContentsOnly) {
    $contentsDirectory = New-FreshnessDirectory "contents"
    $contentsArchive = Add-FreshnessArchive $contentsDirectory $now.AddHours(-1) "contents-private-marker"
    $contentsBefore = @(Get-FreshnessDirectorySnapshot $contentsDirectory)
    $mockToolDirectory = New-FreshnessDirectory "mock-pg-restore"
    $successLog = Join-Path $fixtureRoot "pg-restore-success.args.log"
    $failureLog = Join-Path $fixtureRoot "pg-restore-failure.args.log"
    $null = Write-FakePgRestore $mockToolDirectory $successLog 0

    $defaultResult = Invoke-FreshnessChecker $contentsDirectory 24 -PathOverride $mockToolDirectory
    $defaultDocument = Assert-FreshnessResult $defaultResult "default content-check mode" "HEALTHY" $true $null 1
    Assert-FreshnessFixture ($null -eq $defaultDocument.PSObject.Properties["contentsChecked"]) "Default mode unexpectedly added contentsChecked."
    Assert-FreshnessFixture (!(Test-Path -LiteralPath $successLog)) "Default mode unexpectedly invoked pg_restore."
    $passCount++
    Write-Host "PASS default mode preserves JSON schema and skips pg_restore"

    $successResult = Invoke-FreshnessChecker $contentsDirectory 24 -CheckArchiveContents -PathOverride $mockToolDirectory
    $successDocument = Assert-FreshnessResult $successResult "archive contents valid" "HEALTHY" $true $null 1 0 -ExpectContentsField
    Assert-FreshnessFixture ($successDocument.contentsChecked -eq $true) "Successful content check did not report contentsChecked=true."
    Assert-FreshnessFixture (Test-Path -LiteralPath $successLog -PathType Leaf) "Selected content check did not invoke pg_restore."
    $loggedArguments = [System.IO.File]::ReadAllText($successLog)
    Assert-FreshnessFixture ($loggedArguments.Contains("--list") -and $loggedArguments.Contains($contentsArchive.Path)) "pg_restore was not called with --list and the selected archive."
    $passCount++
    Write-Host "PASS selected fresh archive runs pg_restore --list and reports contentsChecked=true"

    $null = Write-FakePgRestore $mockToolDirectory $failureLog 23 -EmitSensitiveOutput
    $failureResult = Invoke-FreshnessChecker $contentsDirectory 24 -CheckArchiveContents -PathOverride $mockToolDirectory
    $failureDocument = Assert-FreshnessResult $failureResult "invalid archive contents" "ERROR" $false "latest_backup_contents_invalid" 1 0 -ExpectContentsField
    Assert-FreshnessFixture ($failureDocument.contentsChecked -eq $false) "Failed content check did not report contentsChecked=false."
    Assert-FreshnessFixture (!$failureResult.Stdout.Contains("PRIVATE-PG-RESTORE-STDOUT-MARKER") -and
      !$failureResult.Stdout.Contains("PRIVATE-PG-RESTORE-STDERR-MARKER") -and
      !$failureResult.Stderr.Contains("PRIVATE-PG-RESTORE-STDOUT-MARKER") -and
      !$failureResult.Stderr.Contains("PRIVATE-PG-RESTORE-STDERR-MARKER")) "pg_restore output leaked sensitive diagnostic markers."
    Assert-FreshnessOutputRedacted $failureResult "invalid archive contents" $contentsDirectory @($contentsArchive.Name, "contents-private-marker")
    $passCount++
    Write-Host "PASS nonzero pg_restore result uses a fixed error and redacts stdout/stderr"

    $missingToolDirectory = New-FreshnessDirectory "missing-pg-restore"
    $missingResult = Invoke-FreshnessChecker $contentsDirectory 24 -CheckArchiveContents -PathOverride $missingToolDirectory
    $missingDocument = Assert-FreshnessResult $missingResult "pg_restore missing" "ERROR" $false "pg_restore_not_found" 1 0 -ExpectContentsField
    Assert-FreshnessFixture ($missingDocument.contentsChecked -eq $false) "Missing pg_restore did not report contentsChecked=false."
    $passCount++
    Write-Host "PASS missing pg_restore returns the fixed pg_restore_not_found error"

    $contentsAfter = @(Get-FreshnessDirectorySnapshot $contentsDirectory)
    Assert-FreshnessFixture (($contentsBefore -join "`n") -ceq ($contentsAfter -join "`n")) "Archive contents checks changed the input archive or sidecar."
    Write-Host ("Freshness archive-contents fixture: {0} focused cases passed; Docker was not invoked." -f $passCount)
    return
  }

  if ($RejectedCandidatesOnly) {
    $mixedRejectedDirectory = New-FreshnessDirectory "rejected-mixed"
    $mixedValidArchive = Add-FreshnessArchive $mixedRejectedDirectory $now.AddHours(-2) "mixed-valid-private-marker"
    $mixedInvalidArchive = Add-FreshnessArchive $mixedRejectedDirectory $now.AddHours(-1) "mixed-invalid-private-marker" -ChecksumMismatch
    $orphanTimestamp = $now.AddHours(-1).ToString("yyyyMMddTHHmmssfffZ", [Globalization.CultureInfo]::InvariantCulture)
    $orphanBaseName = "remoteassist-backup-$orphanTimestamp-$([Guid]::NewGuid().ToString('N')).dump"
    $orphanSidecarName = "$orphanBaseName.sha256"
    [System.IO.File]::WriteAllText((Join-Path $mixedRejectedDirectory $orphanSidecarName), ("0" * 64) + "`n", [System.Text.Encoding]::ASCII)
    $customArchiveName = "custom-backup-private-marker.dump"
    [System.IO.File]::WriteAllBytes((Join-Path $mixedRejectedDirectory $customArchiveName), [System.Text.Encoding]::ASCII.GetBytes("PGDMP custom-name-private-marker"))
    [System.IO.File]::WriteAllText((Join-Path $mixedRejectedDirectory "notes-private-marker.txt"), "unrelated-private-marker")
    $mixedRejectedBefore = @(Get-FreshnessDirectorySnapshot $mixedRejectedDirectory)
    $mixedRejectedResult = Invoke-FreshnessChecker $mixedRejectedDirectory 24
    $mixedRejectedDocument = Assert-FreshnessResult $mixedRejectedResult "valid and newer invalid candidates" "HEALTHY" $true $null 1 1
    Assert-FreshnessOutputRedacted $mixedRejectedResult "valid and newer invalid candidates" $mixedRejectedDirectory @(
      $mixedValidArchive.Name, $mixedInvalidArchive.Name, $orphanSidecarName, $customArchiveName,
      "mixed-valid-private-marker", "mixed-invalid-private-marker", "unrelated-private-marker"
    )
    $mixedRejectedAfter = @(Get-FreshnessDirectorySnapshot $mixedRejectedDirectory)
    Assert-FreshnessFixture (($mixedRejectedBefore -join "`n") -ceq ($mixedRejectedAfter -join "`n")) "Mixed rejected-candidate scan changed an input file."
    Assert-FreshnessFixture ((Convert-FreshnessTimestamp $mixedRejectedDocument.lastBackupUtc) -ceq $mixedValidArchive.TimestampText) "Newer checksum-invalid candidate replaced the latest valid backup."
    $passCount++
    Write-Host "PASS a rejected newer default candidate warns while preserving healthy state and ignoring unrelated files"

    $allValidDirectory = New-FreshnessDirectory "all-valid"
    $allValidArchive = Add-FreshnessArchive $allValidDirectory $now.AddHours(-1) "all-valid-private-marker"
    $allValidBefore = @(Get-FreshnessDirectorySnapshot $allValidDirectory)
    $allValidResult = Invoke-FreshnessChecker $allValidDirectory 24
    $null = Assert-FreshnessResult $allValidResult "all candidates valid" "HEALTHY" $true $null 1 0
    Assert-FreshnessOutputRedacted $allValidResult "all candidates valid" $allValidDirectory @($allValidArchive.Name, "all-valid-private-marker")
    $allValidAfter = @(Get-FreshnessDirectorySnapshot $allValidDirectory)
    Assert-FreshnessFixture (($allValidBefore -join "`n") -ceq ($allValidAfter -join "`n")) "All-valid scan changed an input file."
    $passCount++
    Write-Host "PASS all valid candidates return zero rejected and no warning"

    $onlyInvalidDirectory = New-FreshnessDirectory "only-invalid"
    $onlyInvalidArchive = Add-FreshnessArchive $onlyInvalidDirectory $now.AddHours(-1) "only-invalid-private-marker" -ChecksumMismatch
    $onlyInvalidBefore = @(Get-FreshnessDirectorySnapshot $onlyInvalidDirectory)
    $onlyInvalidResult = Invoke-FreshnessChecker $onlyInvalidDirectory 24
    $onlyInvalidDocument = Assert-FreshnessResult $onlyInvalidResult "only invalid candidate" "ERROR" $false "no_valid_backups" 0 1
    Assert-FreshnessFixture ($onlyInvalidDocument.lastBackupUtc -eq $null -and $onlyInvalidDocument.backupAgeHours -eq $null) "Only-invalid result reported a usable backup timestamp or age."
    Assert-FreshnessOutputRedacted $onlyInvalidResult "only invalid candidate" $onlyInvalidDirectory @($onlyInvalidArchive.Name, "only-invalid-private-marker")
    $onlyInvalidAfter = @(Get-FreshnessDirectorySnapshot $onlyInvalidDirectory)
    Assert-FreshnessFixture (($onlyInvalidBefore -join "`n") -ceq ($onlyInvalidAfter -join "`n")) "Only-invalid scan changed an input file."
    $passCount++
    Write-Host "PASS only invalid candidates retain no_valid_backups and report the rejected count"

    $futureCandidateDirectory = New-FreshnessDirectory "future-candidate"
    $futureTimestamp = Add-FreshnessArchive $futureCandidateDirectory $now.AddHours(1) "future-valid-private-marker"
    $currentTimestamp = Add-FreshnessArchive $futureCandidateDirectory $now.AddHours(-1) "current-valid-private-marker"
    $futureCandidateBefore = @(Get-FreshnessDirectorySnapshot $futureCandidateDirectory)
    $futureCandidateResult = Invoke-FreshnessChecker $futureCandidateDirectory 24
    $futureCandidateDocument = Assert-FreshnessResult $futureCandidateResult "future timestamp is not rejected" "HEALTHY" $true $null 2 0
    Assert-FreshnessOutputRedacted $futureCandidateResult "future timestamp is not rejected" $futureCandidateDirectory @(
      $futureTimestamp.Name, $currentTimestamp.Name, "future-valid-private-marker", "current-valid-private-marker"
    )
    $futureCandidateAfter = @(Get-FreshnessDirectorySnapshot $futureCandidateDirectory)
    Assert-FreshnessFixture (($futureCandidateBefore -join "`n") -ceq ($futureCandidateAfter -join "`n")) "Future-candidate scan changed an input file."
    Assert-FreshnessFixture ((Convert-FreshnessTimestamp $futureCandidateDocument.lastBackupUtc) -ceq $currentTimestamp.TimestampText) "A future valid candidate changed existing timestamp selection."
    $passCount++
    Write-Host "PASS future valid candidate is not marked rejected and does not become the latest eligible backup"

    Write-Host ("Freshness rejected-candidate fixture: {0} focused cases passed." -f $passCount)
    return
  }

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
  $mismatchDocument = Assert-FreshnessResult $mismatchResult "checksum-mismatch-only backup" "ERROR" $false "no_valid_backups" 0 1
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
  $mixedDocument = Assert-FreshnessResult $mixedResult "newer mismatch excluded" "STALE" $false "latest_backup_stale" 1 1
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
