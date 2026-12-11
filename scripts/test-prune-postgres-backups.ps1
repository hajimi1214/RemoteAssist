[CmdletBinding()]
param([switch]$PreviewBytesOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "prune-postgres-backups.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The PostgreSQL backup pruning entry point is missing: $sourceScript"
}

$fixtureRoots = New-Object System.Collections.Generic.List[string]
$passCount = 0

function Assert-PruneFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function New-PruneFixture {
  $fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-prune-postgres-backups-test-" + [Guid]::NewGuid().ToString("N"))
  $scripts = Join-Path $fixtureRoot "scripts"
  $local = Join-Path $fixtureRoot ".local"
  New-Item -ItemType Directory -Path $scripts, $local -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination (Join-Path $scripts "prune-postgres-backups.ps1")
  $fixtureRoots.Add($fixtureRoot)
  return @{ Root = $fixtureRoot; Local = $local; Script = (Join-Path $scripts "prune-postgres-backups.ps1") }
}

function Add-PruneFixtureArchive([string]$Directory, [int]$Index) {
  $baseUtc = [DateTime]::SpecifyKind([DateTime]::new(2026, 12, 1, 0, 0, 0), [DateTimeKind]::Utc)
  $timestamp = $baseUtc.AddSeconds($Index).ToString("yyyyMMddTHHmmssfffZ", [Globalization.CultureInfo]::InvariantCulture)
  $identifier = "{0:x32}" -f ($Index + 1)
  $name = "remoteassist-backup-$timestamp-$identifier.dump"
  $path = Join-Path $Directory $name
  $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes("synthetic-archive-$Index")
  [System.IO.File]::WriteAllBytes($path, $bytes)
  $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  [System.IO.File]::WriteAllText("$path.sha256", "$hash`n", [System.Text.UTF8Encoding]::new($false))
  return $name
}

function Set-PruneFixtureArchiveSize([string]$Directory, [string]$Name, [int]$Length) {
  $path = Join-Path $Directory $Name
  $bytes = [byte[]]::new($Length)
  for ($index = 0; $index -lt $bytes.Length; $index++) { $bytes[$index] = [byte](65 + ($index % 26)) }
  [System.IO.File]::WriteAllBytes($path, $bytes)
  $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  [System.IO.File]::WriteAllText("$path.sha256", "$hash`n", [System.Text.UTF8Encoding]::new($false))
}

function Get-PruneFixtureSnapshot([string]$Directory) {
  $records = @()
  foreach ($path in [System.IO.Directory]::EnumerateFileSystemEntries($Directory)) {
    $item = Get-Item -LiteralPath $path -Force
    $attributes = [System.IO.File]::GetAttributes($path)
    $length = ""
    $hash = ""
    if (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0 -and
        ($attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
      $length = [string]$item.Length
      $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    }
    $records += [pscustomobject]@{
      Name = $item.Name
      Attributes = [string]$attributes
      Length = $length
      Hash = $hash
    }
  }
  return @($records | Sort-Object Name | ForEach-Object { "{0}|{1}|{2}|{3}" -f $_.Name, $_.Attributes, $_.Length, $_.Hash })
}

function Invoke-PruneFixture($Fixture, [hashtable]$Parameters = @{}) {
  $failure = $null
  $output = @()
  try {
    $output = @(& $Fixture.Script @Parameters *>&1)
  } catch {
    $failure = $_
  }
  return @{
    Failure = $failure
    Output = $output
    Transcript = [string]::Join("`n", [string[]]$output) + $(if ($failure) { "`n$($failure.Exception.Message)" } else { "" })
  }
}

function Assert-PruneFixturePass([string]$Message) {
  $script:passCount++
  Write-Host "PASS $Message"
}

try {
  if ($PreviewBytesOnly) {
    $bytesFixture = New-PruneFixture
    $archiveNames = @()
    $archiveSizes = @(11, 23, 35, 47)
    for ($index = 0; $index -lt $archiveSizes.Count; $index++) {
      $name = Add-PruneFixtureArchive $bytesFixture.Local $index
      Set-PruneFixtureArchiveSize $bytesFixture.Local $name $archiveSizes[$index]
      $archiveNames += $name
    }
    $expectedCandidateBytes = [long]($archiveSizes[0] + $archiveSizes[1])
    $beforePreview = @(Get-PruneFixtureSnapshot $bytesFixture.Local)

    $jsonPreview = Invoke-PruneFixture $bytesFixture @{ Keep = 2; Json = $true }
    Assert-PruneFixture ($null -eq $jsonPreview.Failure) "JSON byte preview failed: $($jsonPreview.Failure.Exception.Message)"
    try { $jsonPreviewDocument = $jsonPreview.Transcript | ConvertFrom-Json -ErrorAction Stop }
    catch { throw "JSON byte preview did not emit one valid JSON document: $($jsonPreview.Transcript)" }
    Assert-PruneFixture ($jsonPreviewDocument.summary.valid -eq 4 -and $jsonPreviewDocument.summary.retained -eq 2 -and
      $jsonPreviewDocument.summary.candidates -eq 2 -and $jsonPreviewDocument.summary.candidateBytes -eq $expectedCandidateBytes -and
      $jsonPreviewDocument.summary.estimatedReclaimBytes -eq $expectedCandidateBytes -and $jsonPreviewDocument.summary.apply -eq $false) "JSON byte preview did not total only excess archive bytes."
    foreach ($index in 0..1) {
      $entry = @($jsonPreviewDocument.entries | Where-Object { $_.filename -ceq $archiveNames[$index] })
      Assert-PruneFixture ($entry.Count -eq 1 -and $entry[0].decision -ceq "WOULD_DELETE" -and $entry[0].sizeBytes -eq $archiveSizes[$index]) "JSON byte preview omitted the expected candidate archive metadata."
    }
    foreach ($index in 2..3) {
      $entry = @($jsonPreviewDocument.entries | Where-Object { $_.filename -ceq $archiveNames[$index] })
      Assert-PruneFixture ($entry.Count -eq 1 -and $entry[0].decision -ceq "KEEP") "JSON byte preview counted a retained archive as a deletion candidate."
    }
    $afterPreview = @(Get-PruneFixtureSnapshot $bytesFixture.Local)
    Assert-PruneFixture (($beforePreview -join "`n") -ceq ($afterPreview -join "`n")) "JSON byte preview changed an archive, sidecar, or directory entry."
    Assert-PruneFixturePass "JSON preview totals only the candidate archive bytes and remains read-only"

    $textPreview = Invoke-PruneFixture $bytesFixture @{ Keep = 2 }
    Assert-PruneFixture ($null -eq $textPreview.Failure -and
      $textPreview.Transcript -match [regex]::Escape("Estimated space that may be reclaimed: $expectedCandidateBytes bytes")) "Text preview omitted the estimated reclaim summary."
    $afterTextPreview = @(Get-PruneFixtureSnapshot $bytesFixture.Local)
    Assert-PruneFixture (($beforePreview -join "`n") -ceq ($afterTextPreview -join "`n")) "Text byte preview changed an archive, sidecar, or directory entry."
    Assert-PruneFixturePass "text preview shows the same archive-only reclaim estimate without modifying files"

    $jsonApply = Invoke-PruneFixture $bytesFixture @{ Keep = 2; Apply = $true; Json = $true }
    Assert-PruneFixture ($null -eq $jsonApply.Failure) "Applying JSON byte fixture failed: $($jsonApply.Failure.Exception.Message)"
    try { $jsonApplyDocument = $jsonApply.Transcript | ConvertFrom-Json -ErrorAction Stop }
    catch { throw "JSON byte apply did not emit one valid JSON document: $($jsonApply.Transcript)" }
    Assert-PruneFixture ($jsonApplyDocument.summary.apply -eq $true -and $jsonApplyDocument.summary.candidates -eq 2 -and
      $jsonApplyDocument.summary.candidateBytes -eq $expectedCandidateBytes -and $null -eq $jsonApplyDocument.summary.estimatedReclaimBytes -and
      $jsonApplyDocument.summary.deleted -eq 2 -and $jsonApplyDocument.summary.retained -eq 2) "JSON apply did not keep the estimate unknown while reporting actual deletions."
    foreach ($index in 0..1) {
      Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $bytesFixture.Local $archiveNames[$index]))) "JSON apply did not delete candidate archive '$($archiveNames[$index])'."
    }
    foreach ($index in 2..3) {
      Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $bytesFixture.Local $archiveNames[$index]) -PathType Leaf)) "JSON apply removed retained archive '$($archiveNames[$index])'."
    }
    Assert-PruneFixturePass "JSON apply leaves estimate null and reports completed deletion count"
    Write-Host "PASS $passCount preview-byte assertion groups"
    return
  }

  # Default Keep=10: preview must preserve every byte and report the two oldest candidates.
  $defaultFixture = New-PruneFixture
  $defaultArchives = @()
  for ($i = 0; $i -lt 12; $i++) { $defaultArchives += Add-PruneFixtureArchive $defaultFixture.Local $i }
  $beforePreview = @(Get-PruneFixtureSnapshot $defaultFixture.Local)
  $preview = Invoke-PruneFixture $defaultFixture
  Assert-PruneFixture ($null -eq $preview.Failure) "The default dry-run failed: $($preview.Failure.Exception.Message)"
  $afterPreview = @(Get-PruneFixtureSnapshot $defaultFixture.Local)
  Assert-PruneFixture (($beforePreview -join "`n") -ceq ($afterPreview -join "`n")) "The default dry-run changed a file, checksum, lock marker, or directory entry."
  foreach ($name in $defaultArchives[0..1]) {
    Assert-PruneFixture ($preview.Transcript.Contains("WOULD DELETE $name")) "The default preview did not mark the oldest excess archive '$name' for deletion."
  }
  Assert-PruneFixturePass "default Keep=10 previews the oldest excess backups without changing directory bytes or entries"

  $defaultApply = Invoke-PruneFixture $defaultFixture @{ Apply = $true }
  Assert-PruneFixture ($null -eq $defaultApply.Failure) "Applying default Keep=10 failed: $($defaultApply.Failure.Exception.Message)"
  foreach ($name in $defaultArchives[0..1]) {
    Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $defaultFixture.Local $name))) "Default Keep=10 did not remove oldest excess archive '$name'."
    Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $defaultFixture.Local "$name.sha256"))) "Default Keep=10 did not remove the checksum paired with '$name'."
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $defaultFixture.Local ".$name.lock") -PathType Leaf)) "The processed archive lock marker was not retained for '$name'."
  }
  foreach ($name in $defaultArchives[2..11]) {
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $defaultFixture.Local $name) -PathType Leaf)) "Default Keep=10 removed a retained archive '$name'."
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $defaultFixture.Local "$name.sha256") -PathType Leaf)) "Default Keep=10 removed a retained checksum '$name.sha256'."
  }
  Assert-PruneFixturePass "Apply removes only the two oldest valid archives and their checksums while retaining ten"

  # A caller-selected Keep value also sorts by the filename timestamp, not filesystem creation order.
  $customFixture = New-PruneFixture
  $customArchives = @()
  for ($i = 0; $i -lt 6; $i++) { $customArchives += Add-PruneFixtureArchive $customFixture.Local $i }
  $timeBase = [DateTime]::UtcNow
  for ($i = 0; $i -lt $customArchives.Count; $i++) {
    $olderFileTime = $timeBase.AddMinutes($customArchives.Count - $i)
    [System.IO.File]::SetLastWriteTimeUtc((Join-Path $customFixture.Local $customArchives[$i]), $olderFileTime)
    [System.IO.File]::SetLastWriteTimeUtc((Join-Path $customFixture.Local "$($customArchives[$i]).sha256"), $olderFileTime)
  }
  $customParameters = @{ Keep = 3; BackupDirectory = $customFixture.Local }
  $customBeforePreview = @(Get-PruneFixtureSnapshot $customFixture.Local)
  $customPreview = Invoke-PruneFixture $customFixture $customParameters
  Assert-PruneFixture ($null -eq $customPreview.Failure) "Custom-directory preview failed: $($customPreview.Failure.Exception.Message)"
  $customAfterPreview = @(Get-PruneFixtureSnapshot $customFixture.Local)
  Assert-PruneFixture (($customBeforePreview -join "`n") -ceq ($customAfterPreview -join "`n")) "Custom-directory preview changed a file, checksum, lock marker, or directory entry."
  foreach ($name in $customArchives[0..2]) {
    Assert-PruneFixture ($customPreview.Transcript.Contains("WOULD DELETE $name")) "Custom-directory preview did not mark the oldest excess archive '$name'."
  }
  Assert-PruneFixturePass "custom BackupDirectory preview reports only the oldest excess archives without changing directory bytes or entries"

  $customApplyParameters = @{ Keep = 3; BackupDirectory = $customFixture.Local; Apply = $true }
  $customApply = Invoke-PruneFixture $customFixture $customApplyParameters
  Assert-PruneFixture ($null -eq $customApply.Failure) "Applying custom Keep=3 failed: $($customApply.Failure.Exception.Message)"
  foreach ($name in $customArchives[0..2]) {
    Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $customFixture.Local $name))) "Custom Keep=3 retained an older archive '$name'."
    Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $customFixture.Local "$name.sha256"))) "Custom Keep=3 retained a checksum for the deleted archive '$name'."
  }
  foreach ($name in $customArchives[3..5]) {
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $customFixture.Local $name) -PathType Leaf)) "Custom Keep=3 removed one of the newest archives '$name'."
  }
  Assert-PruneFixturePass "custom Keep=3 retains the three newest timestamped archives"

  # Checksum mismatch must neither delete the damaged archive nor count toward Keep.
  $checksumFixture = New-PruneFixture
  $checksumArchives = @()
  for ($i = 0; $i -lt 3; $i++) { $checksumArchives += Add-PruneFixtureArchive $checksumFixture.Local $i }
  $damagedName = Add-PruneFixtureArchive $checksumFixture.Local 99
  [System.IO.File]::WriteAllText(
    (Join-Path $checksumFixture.Local "$damagedName.sha256"),
    ("0" * 64) + "`n",
    [System.Text.UTF8Encoding]::new($false)
  )
  $checksumApply = Invoke-PruneFixture $checksumFixture @{ Keep = 2; Apply = $true }
  Assert-PruneFixture ($null -eq $checksumApply.Failure) "Checksum mismatch handling failed: $($checksumApply.Failure.Exception.Message)"
  Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $checksumFixture.Local $damagedName) -PathType Leaf)) "A checksum-mismatched archive was deleted."
  Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $checksumFixture.Local "$damagedName.sha256") -PathType Leaf)) "The sidecar for a checksum-mismatched archive was deleted."
  Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $checksumFixture.Local $checksumArchives[0]))) "A checksum-mismatched archive incorrectly counted toward Keep and prevented pruning the oldest valid backup."
  foreach ($name in $checksumArchives[1..2]) {
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $checksumFixture.Local $name) -PathType Leaf)) "A checksum-mismatched archive caused a retained valid backup '$name' to be removed."
  }
  Assert-PruneFixturePass "checksum-mismatched archives are preserved and excluded from the retention count"

  # A currently held backup lock must protect its archive; another eligible archive can still be pruned.
  $lockedFixture = New-PruneFixture
  $lockedArchives = @()
  for ($i = 0; $i -lt 4; $i++) { $lockedArchives += Add-PruneFixtureArchive $lockedFixture.Local $i }
  $lockedName = $lockedArchives[0]
  $lockMarker = Join-Path $lockedFixture.Local ".$lockedName.lock"
  $activeLock = [System.IO.File]::Open(
    $lockMarker,
    [System.IO.FileMode]::OpenOrCreate,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None
  )
  try {
    $lockedApply = Invoke-PruneFixture $lockedFixture @{ Keep = 2; Apply = $true }
    Assert-PruneFixture ($null -eq $lockedApply.Failure) "A busy archive lock caused pruning to fail instead of skip: $($lockedApply.Failure.Exception.Message)"
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $lockedFixture.Local $lockedName) -PathType Leaf)) "Pruning deleted an archive whose exclusive backup lock was held."
    Assert-PruneFixture ((Test-Path -LiteralPath $lockMarker -PathType Leaf)) "Pruning removed an active lock marker."
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $lockedFixture.Local "$lockedName.sha256") -PathType Leaf)) "Pruning removed a checksum paired with a locked archive."
    Assert-PruneFixture (!(Test-Path -LiteralPath (Join-Path $lockedFixture.Local $lockedArchives[1]))) "A busy oldest lock prevented pruning another excess archive."
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $lockedFixture.Local $lockedArchives[2]) -PathType Leaf)) "Pruning removed a retained archive while skipping the active lock."
    Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $lockedFixture.Local $lockedArchives[3]) -PathType Leaf)) "Pruning removed the newest retained archive."
    Assert-PruneFixturePass "an active exclusive lock protects its archive while the other oldest excess backup is pruned"
  } finally {
    if ($activeLock) { $activeLock.Dispose() }
  }

  # JSON inventory must remain machine-readable and a preview must be read-only.
  $jsonFixture = New-PruneFixture
  $jsonArchives = @()
  for ($i = 20; $i -lt 23; $i++) { $jsonArchives += Add-PruneFixtureArchive $jsonFixture.Local $i }
  $invalidArchive = Add-PruneFixtureArchive $jsonFixture.Local 30
  [System.IO.File]::WriteAllText(
    (Join-Path $jsonFixture.Local "$invalidArchive.sha256"),
    ("0" * 64) + "`n",
    [System.Text.UTF8Encoding]::new($false)
  )
  $orphanSidecar = "remoteassist-backup-20261201T000099999Z-00000000000000000000000000000001.dump.sha256"
  [System.IO.File]::WriteAllText((Join-Path $jsonFixture.Local $orphanSidecar), ("0" * 64) + "`n", [System.Text.UTF8Encoding]::new($false))
  $jsonBeforePreview = @(Get-PruneFixtureSnapshot $jsonFixture.Local)
  $jsonPreview = Invoke-PruneFixture $jsonFixture @{ Keep = 2; Json = $true }
  Assert-PruneFixture ($null -eq $jsonPreview.Failure) "JSON retention preview failed: $($jsonPreview.Failure.Exception.Message)"
  try { $jsonPreviewDocument = $jsonPreview.Transcript | ConvertFrom-Json -ErrorAction Stop }
  catch { throw "JSON retention preview did not emit one valid JSON document: $($jsonPreview.Transcript)" }
  $jsonAfterPreview = @(Get-PruneFixtureSnapshot $jsonFixture.Local)
  Assert-PruneFixture (($jsonBeforePreview -join "`n") -ceq ($jsonAfterPreview -join "`n")) "JSON preview changed backup directory contents."
  Assert-PruneFixture ($jsonPreviewDocument.healthy -eq $false -and $jsonPreviewDocument.summary.keep -eq 2 -and $jsonPreviewDocument.summary.apply -eq $false) "JSON preview summary omitted its unhealthy/retention/mode state."
  Assert-PruneFixture ($jsonPreviewDocument.summary.valid -eq 3 -and $jsonPreviewDocument.summary.retained -eq 2 -and $jsonPreviewDocument.summary.candidates -eq 1 -and $jsonPreviewDocument.summary.deleted -eq 0 -and $jsonPreviewDocument.summary.skipped -ge 2) "JSON preview summary counts do not reflect valid, retained, candidate and skipped backups."
  $validJsonEntry = @($jsonPreviewDocument.entries | Where-Object { $_.filename -ceq $jsonArchives[0] })
  Assert-PruneFixture ($validJsonEntry.Count -eq 1 -and $validJsonEntry[0].sizeBytes -eq (Get-Item -LiteralPath (Join-Path $jsonFixture.Local $jsonArchives[0])).Length -and $validJsonEntry[0].sha256Verified -eq $true -and $validJsonEntry[0].decision -ceq "WOULD_DELETE") "JSON preview omitted verified archive metadata or the dry-run decision."
  $keptJsonEntry = @($jsonPreviewDocument.entries | Where-Object { $_.filename -ceq $jsonArchives[2] })
  Assert-PruneFixture ($keptJsonEntry.Count -eq 1 -and $keptJsonEntry[0].decision -ceq "KEEP") "JSON preview did not mark a retained archive KEEP."
  $skippedJsonEntries = @($jsonPreviewDocument.entries | Where-Object { $_.decision -ceq "SKIP" })
  Assert-PruneFixture (($skippedJsonEntries | Where-Object { $_.filename -ceq $invalidArchive -and $_.reason }) -and
    ($skippedJsonEntries | Where-Object { $_.filename -ceq $orphanSidecar -and $_.reason })) "JSON preview omitted filename/reason for invalid or orphan sidecars."
  Assert-PruneFixture (($jsonPreview.Transcript -match '(?i)(integrity|checksum)') -and ($jsonPreview.Transcript -match '(?i)(source|authentic)')) "JSON output must state that checksum verification is integrity-only, not source authentication."
  Assert-PruneFixturePass "-Json preview emits one integrity-only inventory document and does not modify files"

  # Apply JSON must distinguish completed deletions from retained entries.
  $jsonApplyFixture = New-PruneFixture
  $jsonApplyArchives = @()
  for ($i = 40; $i -lt 43; $i++) { $jsonApplyArchives += Add-PruneFixtureArchive $jsonApplyFixture.Local $i }
  $jsonApply = Invoke-PruneFixture $jsonApplyFixture @{ Keep = 2; Apply = $true; Json = $true }
  Assert-PruneFixture ($null -eq $jsonApply.Failure) "Applying JSON retention failed: $($jsonApply.Failure.Exception.Message)"
  try { $jsonApplyDocument = $jsonApply.Transcript | ConvertFrom-Json -ErrorAction Stop }
  catch { throw "JSON retention apply did not emit one valid JSON document: $($jsonApply.Transcript)" }
  Assert-PruneFixture ($jsonApplyDocument.summary.apply -eq $true -and $jsonApplyDocument.summary.valid -eq 3 -and $jsonApplyDocument.summary.retained -eq 2 -and $jsonApplyDocument.summary.deleted -eq 1) "JSON apply summary does not report the actual deletion and retained count."
  $deletedJsonEntry = @($jsonApplyDocument.entries | Where-Object { $_.filename -ceq $jsonApplyArchives[0] })
  Assert-PruneFixture ($deletedJsonEntry.Count -eq 1 -and $deletedJsonEntry[0].decision -ceq "DELETE" -and $deletedJsonEntry[0].removed -eq $true -and
    !(Test-Path -LiteralPath (Join-Path $jsonApplyFixture.Local $jsonApplyArchives[0]))) "JSON apply marked an archive deleted before it was actually removed."
  Assert-PruneFixture ((Test-Path -LiteralPath (Join-Path $jsonApplyFixture.Local $jsonApplyArchives[1]) -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $jsonApplyFixture.Local $jsonApplyArchives[2]) -PathType Leaf)) "JSON apply removed one of the newest Keep=2 archives."
  Assert-PruneFixturePass "-Apply -Json reports only completed deletions and preserves the newest Keep entries"

  Write-Host "Prune fixture: $passCount focused assertions groups passed."
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  foreach ($fixtureRoot in $fixtureRoots) {
    $resolvedRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
    $leaf = Split-Path -Leaf $resolvedRoot
    if ($resolvedRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
        $leaf -match '^remoteassist-prune-postgres-backups-test-[0-9a-f]{32}$') {
      Remove-Item -LiteralPath $resolvedRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
