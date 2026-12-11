[CmdletBinding()]
param([switch]$ContentsOnly, [switch]$ContentsFailureOnly)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "verify-postgres-backup.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "Offline PostgreSQL backup verifier is missing."
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-verify-postgres-backup-test-" + [Guid]::NewGuid().ToString("N"))
$fixtureScripts = Join-Path $fixtureRoot "scripts"
$fixtureData = Join-Path $fixtureRoot "data"
$fixtureDeploy = Join-Path $fixtureRoot "deploy"
$fixtureBin = Join-Path $fixtureRoot "bin"
$fixtureMissingBin = Join-Path $fixtureRoot "missing-bin"
$fixtureScript = Join-Path $fixtureScripts "verify-postgres-backup.ps1"
$dockerSentinel = Join-Path $fixtureBin "docker-called.txt"
$pgRestoreCallLog = Join-Path $fixtureBin "pg-restore-calls.txt"
$pgRestoreOutputMarker = "synthetic-pg-restore-output-6c14"
$pgRestoreErrorMarker = "synthetic-pg-restore-error-private-6c14"
$environmentSentinel = "synthetic-env-must-not-be-read-7f6e"
$environmentPath = Join-Path $fixtureDeploy ".env"
$environmentLock = $null
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$passCount = 0

function Assert-BackupVerifierFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function New-BackupVerifierCase(
  [string]$Name,
  [byte[]]$ArchiveBytes,
  [string]$SidecarContent,
  [bool]$IncludeSidecar = $true,
  [switch]$ArchiveDirectory,
  [switch]$SidecarDirectory
) {
  $archivePath = Join-Path $fixtureData ($Name + ".dump")
  if ($ArchiveDirectory) {
    New-Item -ItemType Directory -Path $archivePath | Out-Null
  } else {
    [System.IO.File]::WriteAllBytes($archivePath, $ArchiveBytes)
  }
  $sidecarPath = "$archivePath.sha256"
  if ($IncludeSidecar -and $SidecarDirectory) {
    New-Item -ItemType Directory -Path $sidecarPath | Out-Null
  } elseif ($IncludeSidecar) {
    [System.IO.File]::WriteAllText($sidecarPath, $SidecarContent, [System.Text.UTF8Encoding]::new($false))
  }
  return @{ Name = $Name; Archive = $archivePath; Sidecar = $sidecarPath }
}

function Get-BackupVerifierFileState([string]$Path) {
  if (!(Test-Path -LiteralPath $Path)) { return "missing" }
  $attributes = [System.IO.File]::GetAttributes($Path)
  if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { return "directory:$attributes" }
  $item = Get-Item -LiteralPath $Path -Force
  $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash
  return ("file:{0}:{1}:{2}:{3}" -f $item.Name, $item.Length, $hash, $attributes)
}

function Invoke-BackupVerifierCase([string]$ArchivePath, [switch]$Json, [switch]$CheckArchiveContents, [switch]$HidePgRestore, [string]$PgRestoreMode = "success") {
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $jsonArgument = if ($Json) { " -Json" } else { "" }
  $contentsArgument = if ($CheckArchiveContents) { " -CheckArchiveContents" } else { "" }
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$fixtureScript`" -Archive `"$ArchivePath`"$jsonArgument$contentsArgument"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["PATH"] = if ($HidePgRestore) { $fixtureMissingBin } else { $fixtureBin + [System.IO.Path]::PathSeparator + [Environment]::GetEnvironmentVariable("PATH", "Process") }
  $startInfo.EnvironmentVariables["REMOTEASSIST_PG_RESTORE_CALLS"] = $pgRestoreCallLog
  $startInfo.EnvironmentVariables["REMOTEASSIST_PG_RESTORE_MODE"] = $PgRestoreMode
  $startInfo.EnvironmentVariables["REMOTEASSIST_PG_RESTORE_EXPECTED_ARCHIVE"] = $ArchivePath
  if (Test-Path -LiteralPath $pgRestoreCallLog -PathType Leaf) { Remove-Item -LiteralPath $pgRestoreCallLog -Force }

  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the offline backup verifier fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(15000)
    if (!$finished) { try { $process.Kill() } catch { } }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    return @{
      ExitCode = if ($finished) { $process.ExitCode } else { $null }
      TimedOut = !$finished
      Stdout = $stdout.Trim()
      Stderr = $stderr.Trim()
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-BackupVerifierContentsCase($Case, [bool]$ExpectedPass, [string]$ExpectedCategory = "", [switch]$Json, [switch]$HidePgRestore) {
  $archiveBefore = Get-BackupVerifierFileState $Case.Archive
  $sidecarBefore = Get-BackupVerifierFileState $Case.Sidecar
  $mode = if ($ExpectedPass) { "success" } else { "failure" }
  $result = Invoke-BackupVerifierCase $Case.Archive -Json:$Json -CheckArchiveContents -HidePgRestore:$HidePgRestore -PgRestoreMode $mode
  Assert-BackupVerifierFixture (!$result.TimedOut) "$($Case.Name) contents check timed out."
  Assert-BackupVerifierFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($Case.Name) contents check wrote stderr: $($result.Stderr)"
  Assert-BackupVerifierFixture ($null -ne $result.ExitCode -and (($result.ExitCode -eq 0) -eq $ExpectedPass)) "$($Case.Name) contents check expected success=$ExpectedPass, exit=$($result.ExitCode), output=$($result.Stdout)"
  Assert-BackupVerifierFixture (!$result.Stdout.Contains($pgRestoreOutputMarker) -and !$result.Stdout.Contains($pgRestoreErrorMarker) -and
    !$result.Stdout.Contains($Case.Archive) -and !$result.Stdout.Contains($environmentSentinel)) "$($Case.Name) contents output exposed tool output or a sensitive path."
  Assert-BackupVerifierFixture (!(Test-Path -LiteralPath $dockerSentinel -PathType Leaf)) "$($Case.Name) contents check called the Docker sentinel."
  Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $Case.Archive) -ceq $archiveBefore) "$($Case.Name) contents check changed the archive."
  Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $Case.Sidecar) -ceq $sidecarBefore) "$($Case.Name) contents check changed the sidecar."

  if ($HidePgRestore) {
    Assert-BackupVerifierFixture (!(Test-Path -LiteralPath $pgRestoreCallLog -PathType Leaf)) "$($Case.Name) missing-tool case unexpectedly called pg_restore."
  } else {
    Assert-BackupVerifierFixture (Test-Path -LiteralPath $pgRestoreCallLog -PathType Leaf) "$($Case.Name) did not invoke the pg_restore fixture."
    $calls = [System.IO.File]::ReadAllLines($pgRestoreCallLog)
    Assert-BackupVerifierFixture ($calls.Count -eq 1 -and $calls[0].Contains("--list") -and $calls[0].Contains($Case.Archive)) "$($Case.Name) did not pass --list and the exact archive path: $($calls -join '; ')"
  }

  if ($Json) {
    $document = $null
    try { $document = ConvertFrom-Json -InputObject $result.Stdout -ErrorAction Stop }
    catch { throw "$($Case.Name) contents JSON was invalid: $($result.Stdout)" }
    $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
    if ($ExpectedPass) {
      Assert-BackupVerifierFixture (($properties -join ",") -ceq "contentsChecked,error,sha256,status,valid" -and
        $document.status -ceq "VERIFIED" -and $document.valid -eq $true -and $document.contentsChecked -eq $true -and
        $document.sha256 -ceq $Case.Hash -and $null -eq $document.error) "$($Case.Name) successful JSON omitted contents verification or changed the checksum contract."
    } else {
      Assert-BackupVerifierFixture (($properties -join ",") -ceq "error,sha256,status,valid" -and
        $document.status -ceq "ERROR" -and $document.valid -eq $false -and $null -eq $document.sha256 -and
        $document.error -ceq $ExpectedCategory) "$($Case.Name) failure JSON did not use the fixed $ExpectedCategory schema."
    }
  } elseif ($ExpectedPass) {
    Assert-BackupVerifierFixture ($result.Stdout -match '(?i)^PASS:.*(TOC|table of contents|archive list)' -and
      $result.Stdout -match '(?i)does not prove|not prove|full restore') "$($Case.Name) text did not describe a limited archive-content check."
  } else {
    Assert-BackupVerifierFixture ($result.Stdout -match ("^ERROR \[{0}\]" -f [regex]::Escape($ExpectedCategory))) "$($Case.Name) expected fixed error $ExpectedCategory, got: $($result.Stdout)"
  }

  $script:passCount++
  Write-Host "PASS $($Case.Name) contents check: fixed result, correct invocation, and unchanged files"
}

function Assert-BackupVerifierResult($Case, [string]$ExpectedCategory, [bool]$ExpectedPass) {
  $archiveBefore = Get-BackupVerifierFileState $Case.Archive
  $sidecarBefore = Get-BackupVerifierFileState $Case.Sidecar
  $result = Invoke-BackupVerifierCase $Case.Archive
  Assert-BackupVerifierFixture (!$result.TimedOut) "$($Case.Name): verifier exceeded its 15-second local bound."
  Assert-BackupVerifierFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($Case.Name): verifier wrote unexpected stderr: $($result.Stderr)"
  Assert-BackupVerifierFixture ($null -ne $result.ExitCode -and (($result.ExitCode -eq 0) -eq $ExpectedPass)) "$($Case.Name): expected success=$ExpectedPass, exit=$($result.ExitCode), output=$($result.Stdout)"
  Assert-BackupVerifierFixture (!$result.Stdout.Contains($environmentSentinel)) "$($Case.Name): verifier output exposed the synthetic .env marker."
  Assert-BackupVerifierFixture (!(Test-Path -LiteralPath $dockerSentinel -PathType Leaf)) "$($Case.Name): verifier called the Docker sentinel."
  Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $Case.Archive) -ceq $archiveBefore) "$($Case.Name): verifier changed the archive."
  Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $Case.Sidecar) -ceq $sidecarBefore) "$($Case.Name): verifier changed or created the sidecar."

  if ($ExpectedPass) {
    Assert-BackupVerifierFixture ($result.Stdout -match '(?i)^PASS:') "$($Case.Name): success did not produce the fixed PASS result."
    Assert-BackupVerifierFixture ($result.Stdout -match '(?i)does not authenticate|does not prove|not authenticate') "$($Case.Name): success did not limit its integrity claim."
    Assert-BackupVerifierFixture ($result.Stdout -match '(?i)restore|source') "$($Case.Name): success did not state the source/restore limitation."
  } else {
    Assert-BackupVerifierFixture ($result.Stdout -match ("^ERROR \[{0}\]" -f [regex]::Escape($ExpectedCategory))) "$($Case.Name): expected fixed category '$ExpectedCategory', got '$($result.Stdout)'."
  }
  $script:passCount++
  Write-Host "PASS $($Case.Name): exit, fixed result, no Docker/.env access, and input bytes preserved"
}

function Assert-BackupVerifierJsonResult($Case, [string]$ExpectedCategory, [bool]$ExpectedPass, [string]$ExpectedHash = $null) {
  $archiveBefore = Get-BackupVerifierFileState $Case.Archive
  $sidecarBefore = Get-BackupVerifierFileState $Case.Sidecar
  $result = Invoke-BackupVerifierCase $Case.Archive -Json
  Assert-BackupVerifierFixture (!$result.TimedOut) "$($Case.Name) JSON: verifier exceeded its 15-second local bound."
  Assert-BackupVerifierFixture ([string]::IsNullOrEmpty($result.Stderr)) "$($Case.Name) JSON: verifier wrote unexpected stderr: $($result.Stderr)"
  Assert-BackupVerifierFixture ($null -ne $result.ExitCode -and (($result.ExitCode -eq 0) -eq $ExpectedPass)) "$($Case.Name) JSON: expected success=$ExpectedPass, exit=$($result.ExitCode), output=$($result.Stdout)"
  Assert-BackupVerifierFixture (!(Test-Path -LiteralPath $dockerSentinel -PathType Leaf)) "$($Case.Name) JSON: verifier called the Docker sentinel."
  Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $Case.Archive) -ceq $archiveBefore) "$($Case.Name) JSON: verifier changed the archive."
  Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $Case.Sidecar) -ceq $sidecarBefore) "$($Case.Name) JSON: verifier changed or created the sidecar."

  $document = $null
  try { $document = ConvertFrom-Json -InputObject $result.Stdout -ErrorAction Stop }
  catch { throw "$($Case.Name) JSON: output was not a single valid JSON document: $($result.Stdout)" }
  $properties = @($document.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  Assert-BackupVerifierFixture (($properties -join ",") -ceq "error,sha256,status,valid") "$($Case.Name) JSON: unexpected fields: $($properties -join ', ')."
  Assert-BackupVerifierFixture (!$result.Stdout.Contains($environmentSentinel) -and
    !$result.Stdout.Contains([System.IO.Path]::GetFileName($Case.Archive)) -and
    !$result.Stdout.Contains("synthetic custom archive payload") -and
    !$result.Stdout.Contains("Exception")) "$($Case.Name) JSON: output exposed a path, synthetic file content, environment marker, or raw exception."

  if ($ExpectedPass) {
    Assert-BackupVerifierFixture ($document.status -ceq "VERIFIED" -and $document.valid -eq $true -and
      $document.sha256 -ceq $ExpectedHash -and $null -eq $document.error) "$($Case.Name) JSON: success fields did not match the verified archive hash."
  } else {
    Assert-BackupVerifierFixture ($document.status -ceq "ERROR" -and $document.valid -eq $false -and
      $null -eq $document.sha256 -and $document.error -ceq $ExpectedCategory) "$($Case.Name) JSON: failure fields did not match fixed category '$ExpectedCategory'."
  }
  $script:passCount++
  Write-Host "PASS $($Case.Name) JSON: schema, exit, fixed error, no sensitive output, and input bytes preserved"
}

try {
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureData, $fixtureDeploy, $fixtureBin, $fixtureMissingBin -Force | Out-Null
  Copy-Item -LiteralPath $sourceScript -Destination $fixtureScript

  # Hold a deployment .env file exclusively. A verifier that tries to read it
  # fails on this fixture; the marker must never appear in output.
  [System.IO.File]::WriteAllText($environmentPath, "SYNTHETIC_ENV_MARKER=$environmentSentinel`n", [System.Text.UTF8Encoding]::new($false))
  $environmentLock = [System.IO.File]::Open(
    $environmentPath,
    [System.IO.FileMode]::Open,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None
  )

  $dockerShim = Join-Path $fixtureBin "docker.cmd"
  [System.IO.File]::WriteAllText(
    $dockerShim,
    "@echo off`r`n> `"%~dp0docker-called.txt`" echo called`r`nexit /b 97`r`n",
    [System.Text.Encoding]::ASCII
  )
  $pgRestoreShim = Join-Path $fixtureBin "pg_restore.cmd"
  $pgRestoreBatch = @'
@echo off
>>"%REMOTEASSIST_PG_RESTORE_CALLS%" echo %*
if /I not "%~1"=="--list" exit /b 93
set "EXPECTED_ARCHIVE=%REMOTEASSIST_PG_RESTORE_EXPECTED_ARCHIVE%"
if /I not "%~2"=="%EXPECTED_ARCHIVE%" exit /b 94
echo synthetic-pg-restore-output-6c14
if /I "%REMOTEASSIST_PG_RESTORE_MODE%"=="failure" (
  echo synthetic-pg-restore-error-private-6c14 1>&2
  exit /b 41
)
exit /b 0
'@
  [System.IO.File]::WriteAllText($pgRestoreShim, $pgRestoreBatch, [System.Text.Encoding]::ASCII)
  $checkerText = [System.IO.File]::ReadAllText($fixtureScript)
  Assert-BackupVerifierFixture ($checkerText -notmatch '(?i)docker|compose|Read-DeploymentSettings|Get-Content.+\.env') "Offline verifier source contains a Docker, Compose, deployment settings, or env-file dependency."

  $validArchive = [byte[]](@(0x50, 0x47, 0x44, 0x4D, 0x50) + [System.Text.Encoding]::ASCII.GetBytes("synthetic custom archive payload"))
  $validPath = Join-Path $fixtureData "valid.dump"
  [System.IO.File]::WriteAllBytes($validPath, $validArchive)
  $validHash = (Get-FileHash -LiteralPath $validPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $valid = New-BackupVerifierCase "valid" $validArchive ("  {0}`r`n" -f $validHash.ToUpperInvariant())
  if ($ContentsFailureOnly) {
    $tocArchive = New-BackupVerifierCase "toc failure archive with spaces" $validArchive ("{0}`n" -f $validHash)
    $tocArchive.Hash = (Get-FileHash -LiteralPath $tocArchive.Archive -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert-BackupVerifierContentsCase $tocArchive $false "archive_contents_invalid"
    Assert-BackupVerifierContentsCase $tocArchive $false "archive_contents_invalid" -Json
    Write-Host ("PASS {0} offline archive-content failure cases" -f $passCount)
    return
  }
  if ($ContentsOnly) {
    $tocArchive = New-BackupVerifierCase "toc success archive with spaces" $validArchive ("{0}`n" -f $validHash)
    $tocArchive.Hash = (Get-FileHash -LiteralPath $tocArchive.Archive -Algorithm SHA256).Hash.ToLowerInvariant()

    $archiveBefore = Get-BackupVerifierFileState $tocArchive.Archive
    $sidecarBefore = Get-BackupVerifierFileState $tocArchive.Sidecar
    $defaultResult = Invoke-BackupVerifierCase $tocArchive.Archive -Json
    $defaultDocument = $null
    try { $defaultDocument = ConvertFrom-Json -InputObject $defaultResult.Stdout -ErrorAction Stop }
    catch { throw "Default JSON changed or became invalid when pg_restore is available: $($defaultResult.Stdout)" }
    $defaultProperties = @($defaultDocument.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
    Assert-BackupVerifierFixture ($defaultResult.ExitCode -eq 0 -and ($defaultProperties -join ",") -ceq "error,sha256,status,valid" -and
      !$defaultDocument.PSObject.Properties["contentsChecked"] -and !(Test-Path -LiteralPath $pgRestoreCallLog -PathType Leaf)) "Default verification must retain its JSON schema and skip pg_restore."
    Assert-BackupVerifierFixture ((Get-BackupVerifierFileState $tocArchive.Archive) -ceq $archiveBefore -and
      (Get-BackupVerifierFileState $tocArchive.Sidecar) -ceq $sidecarBefore) "Default verification changed the archive or sidecar."
    $script:passCount++
    Write-Host "PASS default contents behavior: unchanged JSON schema and no pg_restore invocation"

    Assert-BackupVerifierContentsCase $tocArchive $true
    Assert-BackupVerifierContentsCase $tocArchive $true -Json
    Assert-BackupVerifierContentsCase $tocArchive $false "archive_contents_invalid"
    Assert-BackupVerifierContentsCase $tocArchive $false "archive_contents_invalid" -Json
    Assert-BackupVerifierContentsCase $tocArchive $false "pg_restore_not_found" -Json -HidePgRestore
    Write-Host ("PASS {0} offline archive-content verification cases" -f $passCount)
    return
  }
  Assert-BackupVerifierResult $valid "" $true
  Assert-BackupVerifierJsonResult $valid "" $true $validHash

  $mismatch = New-BackupVerifierCase "mismatch" $validArchive (("0" * 64) + "`n")
  Assert-BackupVerifierResult $mismatch "checksum_mismatch" $false
  Assert-BackupVerifierJsonResult $mismatch "checksum_mismatch" $false

  $missingSidecar = New-BackupVerifierCase "missing-sidecar" $validArchive "" -IncludeSidecar:$false
  Assert-BackupVerifierResult $missingSidecar "sidecar_missing" $false
  Assert-BackupVerifierJsonResult $missingSidecar "sidecar_missing" $false

  $malformedSidecar = New-BackupVerifierCase "malformed-sidecar" $validArchive ("sha256: {0}`n" -f $validHash)
  Assert-BackupVerifierResult $malformedSidecar "sidecar_invalid_format" $false

  $emptyArchive = New-BackupVerifierCase "empty-archive" ([byte[]]@()) ""
  Assert-BackupVerifierResult $emptyArchive "archive_invalid_format" $false

  $sqlBytes = [System.Text.UTF8Encoding]::new($false).GetBytes("CREATE TABLE synthetic_only (id integer);`n")
  $plainSql = New-BackupVerifierCase "plain-sql" $sqlBytes ((Get-FileHash -InputStream ([System.IO.MemoryStream]::new($sqlBytes)) -Algorithm SHA256).Hash + "`n")
  Assert-BackupVerifierResult $plainSql "archive_invalid_format" $false

  $missingArchivePath = Join-Path $fixtureData "missing-archive.dump"
  $missingArchive = @{ Name = "missing-archive"; Archive = $missingArchivePath; Sidecar = "$missingArchivePath.sha256" }
  Assert-BackupVerifierResult $missingArchive "archive_missing" $false

  $directoryArchive = New-BackupVerifierCase "directory-archive" $validArchive "" -IncludeSidecar:$false -ArchiveDirectory
  Assert-BackupVerifierResult $directoryArchive "archive_not_regular" $false

  $directorySidecar = New-BackupVerifierCase "directory-sidecar" $validArchive "" -SidecarDirectory
  Assert-BackupVerifierResult $directorySidecar "sidecar_not_regular" $false

  Write-Host ("PASS {0} offline backup verification cases" -f $passCount)
} finally {
  if ($environmentLock) { $environmentLock.Dispose() }
  $global:LASTEXITCODE = $previousLastExitCode
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if (!$resolvedFixtureRoot.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
      !$resolvedFixtureRoot.Contains("remoteassist-verify-postgres-backup-test-")) {
    throw "Refusing to remove a temporary fixture outside the expected TEMP prefix."
  }
  Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force
}
