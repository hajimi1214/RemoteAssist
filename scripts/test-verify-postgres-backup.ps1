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
$fixtureScript = Join-Path $fixtureScripts "verify-postgres-backup.ps1"
$dockerSentinel = Join-Path $fixtureBin "docker-called.txt"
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

function Invoke-BackupVerifierCase([string]$ArchivePath, [switch]$Json) {
  $shellName = if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" }
  $shellPath = Join-Path $PSHOME $shellName
  if (!(Test-Path -LiteralPath $shellPath -PathType Leaf)) { throw "Could not locate the current PowerShell executable." }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $shellPath
  $jsonArgument = if ($Json) { " -Json" } else { "" }
  $startInfo.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$fixtureScript`" -Archive `"$ArchivePath`"$jsonArgument"
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables["PATH"] = $fixtureBin + [System.IO.Path]::PathSeparator + [Environment]::GetEnvironmentVariable("PATH", "Process")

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
  New-Item -ItemType Directory -Path $fixtureScripts, $fixtureData, $fixtureDeploy, $fixtureBin -Force | Out-Null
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
  $checkerText = [System.IO.File]::ReadAllText($fixtureScript)
  Assert-BackupVerifierFixture ($checkerText -notmatch '(?i)docker|compose|Read-DeploymentSettings|Get-Content.+\.env') "Offline verifier source contains a Docker, Compose, deployment settings, or env-file dependency."

  $validArchive = [byte[]](@(0x50, 0x47, 0x44, 0x4D, 0x50) + [System.Text.Encoding]::ASCII.GetBytes("synthetic custom archive payload"))
  $validPath = Join-Path $fixtureData "valid.dump"
  [System.IO.File]::WriteAllBytes($validPath, $validArchive)
  $validHash = (Get-FileHash -LiteralPath $validPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $valid = New-BackupVerifierCase "valid" $validArchive ("  {0}`r`n" -f $validHash.ToUpperInvariant())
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
