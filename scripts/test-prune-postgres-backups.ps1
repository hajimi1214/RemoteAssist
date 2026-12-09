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
