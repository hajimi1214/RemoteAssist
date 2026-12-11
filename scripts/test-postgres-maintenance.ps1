param(
  [switch]$DefaultBackupOutputOnly,
  [switch]$LatestBackupRestoreOnly,
  [switch]$ExpectedSha256Only,
  [switch]$BackupPublicationRollbackOnly,
  [switch]$RoleUpgradeBackupOnly
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$sharedHelpers = Join-Path $PSScriptRoot "postgres-maintenance.ps1"
. $sharedHelpers
$fixtureDirectory = if ($LatestBackupRestoreOnly -or $ExpectedSha256Only -or $BackupPublicationRollbackOnly -or $RoleUpgradeBackupOnly) {
  $fixturePrefix = if ($LatestBackupRestoreOnly -or $ExpectedSha256Only) { "remoteassist-postgres-maintenance-latest-restore-" } elseif ($BackupPublicationRollbackOnly) { "remoteassist-postgres-maintenance-backup-rollback-" } else { "remoteassist-postgres-role-upgrade-backup-" }
  Join-Path ([System.IO.Path]::GetTempPath()) ($fixturePrefix + [Guid]::NewGuid().ToString('N'))
} else {
  Join-Path $projectRoot ".local\postgres-maintenance-test"
}
$deploymentEnvPath = Join-Path $fixtureDirectory "deployment.env"
$temporaryDeployEnv = Join-Path $projectRoot "deploy\.env"
$mockRoot = Join-Path $fixtureDirectory "mock-docker"
$mockArchiveCache = Join-Path $fixtureDirectory "mock-postgres-archive.dump"
$backupPath = Join-Path $fixtureDirectory "valid-backup.dump"
$badInputPath = Join-Path $fixtureDirectory "invalid-backup.dump"
$badOutputPath = Join-Path $fixtureDirectory "preserved-backup.sql"
$mockPostgresId = ("0" * 63) + "1"
$mockSignalingId = "1" * 64
$fixturePasswordSuffix = [Guid]::NewGuid().ToString("N")
$postgresPassword = "synthetic-postgres-$fixturePasswordSuffix"
$migrationPassword = "synthetic-migration-$fixturePasswordSuffix"
$signalingPassword = "synthetic-signaling-$fixturePasswordSuffix"
if (!$LatestBackupRestoreOnly -and !$ExpectedSha256Only -and !$RoleUpgradeBackupOnly -and (Test-Path -LiteralPath $temporaryDeployEnv -PathType Leaf)) {
  throw "Refusing to modify an existing deployment env file: $temporaryDeployEnv"
}
if (Test-Path -LiteralPath $fixtureDirectory) {
  throw "Refusing to overwrite an existing PostgreSQL test fixture directory: $fixtureDirectory"
}
New-Item -ItemType Directory -Force -Path $fixtureDirectory | Out-Null

function Assert-ThrowsContaining([scriptblock]$Action, [string]$ExpectedMessage) {
  try {
    & $Action
  } catch {
    if ($_.Exception.Message -like "*$ExpectedMessage*") { return }
    throw
  }
  throw "Expected action to fail with message containing '$ExpectedMessage'."
}

function Assert-NoProcessSecrets([string[]]$CommandLines, [string[]]$Secrets) {
  $argumentIndex = 0
  foreach ($commandLine in $CommandLines) {
    foreach ($secret in $Secrets) {
      if ($commandLine.Contains($secret, [System.StringComparison]::Ordinal)) {
        throw "A deployment secret was placed in host process argument $argumentIndex (length $($commandLine.Length))."
      }
    }
    $argumentIndex++
  }
}

function Read-DockerMockEvents([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return @() }
  $events = [System.Collections.Generic.List[object]]::new()
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $events.Add((ConvertFrom-Json -InputObject $line -AsHashtable -ErrorAction Stop))
  }
  return $events.ToArray()
}

function Read-RoleUpgradeBackupFixtureFile([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
  return [System.IO.File]::ReadAllText($Path)
}

if ($RoleUpgradeBackupOnly) {
  $fixtureProject = Join-Path $fixtureDirectory "project"
  $fixtureScripts = Join-Path $fixtureProject "scripts"
  $fixtureDeploy = Join-Path $fixtureProject "deploy"
  $mockDockerRoot = Join-Path $fixtureDirectory "mock-docker"
  $composeFile = Join-Path $fixtureDeploy "docker-compose.yml"
  $envFile = Join-Path $fixtureDeploy ".env"
  $archivePath = Join-Path $fixtureDirectory "valid-backup.dump"
  $archiveSidecar = "$archivePath.sha256"
  $dockerSource = Join-Path $mockDockerRoot "main.go"
  $dockerExecutable = Join-Path $mockDockerRoot "docker.exe"
  $dockerArgsPath = Join-Path $fixtureDirectory "docker-args.log"
  $dockerEventsPath = Join-Path $fixtureDirectory "docker-events.jsonl"
  $validationEventsPath = Join-Path $fixtureDirectory "validation-events.log"
  $testSecret = "synthetic-role-upgrade-secret"
  $migrationFixturePassword = "synthetic-migration-password"
  $runtimeFixturePassword = "synthetic-runtime-password"
  $fixtureEnvironment = @(
    "POSTGRES_USER=remoteassist_admin",
    "POSTGRES_DB=remoteassist",
    "POSTGRES_PASSWORD=$testSecret",
    "MIGRATION_DB_USER=remoteassist_migrator",
    "MIGRATION_DB_PASSWORD=$migrationFixturePassword",
    "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$($migrationFixturePassword)@postgres:5432/remoteassist?sslmode=disable",
    "SIGNALING_DB_USER=remoteassist_app",
    "SIGNALING_DB_PASSWORD=$runtimeFixturePassword",
    "DATABASE_URL=postgres://remoteassist_app:$($runtimeFixturePassword)@postgres:5432/remoteassist?sslmode=disable"
  )
  $previousPath = $env:PATH
  $previousDockerArgs = [Environment]::GetEnvironmentVariable("REMOTEASSIST_ROLE_BACKUP_DOCKER_ARGS", "Process")
  $previousDockerEvents = [Environment]::GetEnvironmentVariable("REMOTEASSIST_ROLE_BACKUP_DOCKER_EVENTS", "Process")
  $previousValidationEvents = [Environment]::GetEnvironmentVariable("REMOTEASSIST_ROLE_BACKUP_VALIDATION_EVENTS", "Process")
  $go = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1

  try {
    if (!$go) { throw "Go is required for the isolated role-upgrade backup fixture." }
    New-Item -ItemType Directory -Force -Path $fixtureScripts, $fixtureDeploy, $mockDockerRoot | Out-Null
    [System.IO.File]::WriteAllText($composeFile, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllLines($envFile, $fixtureEnvironment, [System.Text.UTF8Encoding]::new($false))
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "upgrade-postgres-roles.ps1") -Destination $fixtureScripts
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "postgres-maintenance.ps1") -Destination $fixtureScripts
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "verify-postgres-backup.ps1") -Destination $fixtureScripts
    $verifyDeployScript = @'
[CmdletBinding()]
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$record = "env=$EnvFile;compose=$ComposeFile"
[System.IO.File]::AppendAllText($env:REMOTEASSIST_ROLE_BACKUP_VALIDATION_EVENTS, $record + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
$global:LASTEXITCODE = 0
'@
    [System.IO.File]::WriteAllText((Join-Path $fixtureScripts "verify-deploy-config.ps1"), $verifyDeployScript, [System.Text.UTF8Encoding]::new($false))

    $dockerMockSource = @'
package main

import (
  "encoding/json"
  "os"
  "strings"
)

func main() {
  args := os.Args[1:]
  joined := "\n" + strings.Join(args, "\n") + "\n"
  phase := "unexpected"
  switch {
  case strings.Contains(joined, "\nps\n--quiet\nsignaling\n"):
    phase = "inspect-signaling"
  case strings.Contains(joined, "\nstop\nsignaling\n"):
    phase = "stop-signaling"
  case strings.Contains(joined, "\nup\n-d\n--force-recreate\n--wait\npostgres\n"):
    phase = "recreate-postgres"
  case strings.Contains(joined, "\nexec\n-T\npostgres\n"):
    phase = "upgrade-roles"
  case strings.Contains(joined, "\nbuild\nsignaling-migrate\n"):
    phase = "build-migrator"
  case strings.Contains(joined, "\nrun\n--rm\n--no-deps\nsignaling-migrate\n"):
    phase = "migrate"
  }

  argsPath := os.Getenv("REMOTEASSIST_ROLE_BACKUP_DOCKER_ARGS")
  if argsPath != "" {
    file, err := os.OpenFile(argsPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
    if err != nil { os.Exit(74) }
    if _, err := file.WriteString(strings.Join(args, "\n") + "\n---\n"); err != nil { file.Close(); os.Exit(74) }
    file.Close()
  }
  eventPath := os.Getenv("REMOTEASSIST_ROLE_BACKUP_DOCKER_EVENTS")
  if eventPath != "" {
    file, err := os.OpenFile(eventPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
    if err != nil { os.Exit(74) }
    if err := json.NewEncoder(file).Encode(map[string]any{"phase": phase, "args": args}); err != nil { file.Close(); os.Exit(74) }
    file.Close()
  }
}
'@
    [System.IO.File]::WriteAllText($dockerSource, $dockerMockSource, [System.Text.UTF8Encoding]::new($false))
    Push-Location $mockDockerRoot
    try {
      & $go.Source build -trimpath -o $dockerExecutable $dockerSource
      if ($LASTEXITCODE -ne 0) { throw "Role-upgrade Docker mock build failed (exit $LASTEXITCODE)." }
    } finally { Pop-Location }

    $env:PATH = "$mockDockerRoot;$previousPath"
    $env:REMOTEASSIST_ROLE_BACKUP_DOCKER_ARGS = $dockerArgsPath
    $env:REMOTEASSIST_ROLE_BACKUP_DOCKER_EVENTS = $dockerEventsPath
    $env:REMOTEASSIST_ROLE_BACKUP_VALIDATION_EVENTS = $validationEventsPath
    [System.IO.File]::WriteAllText($dockerArgsPath, "", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($dockerEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($validationEventsPath, "", [System.Text.UTF8Encoding]::new($false))

    $missingArgumentFailure = $null
    try {
      & (Join-Path $fixtureScripts "upgrade-postgres-roles.ps1") -EnvFile $envFile -ComposeFile $composeFile
    } catch { $missingArgumentFailure = $_.Exception.Message }
    if (!$missingArgumentFailure -or
        !(Read-RoleUpgradeBackupFixtureFile $dockerArgsPath).Equals("") -or
        !(Read-RoleUpgradeBackupFixtureFile $dockerEventsPath).Equals("") -or
        !(Read-RoleUpgradeBackupFixtureFile $validationEventsPath).Equals("")) {
      throw "Role upgrade without -BackupArchive did not fail before deployment validation or any Docker call. Failure=$missingArgumentFailure"
    }
    if ($missingArgumentFailure -notmatch "(?i)backup") { throw "Missing-backup diagnostic did not identify the required backup. Failure=$missingArgumentFailure" }
    Write-Host "PASS omitted -BackupArchive fails before config validation and Docker"

    $invalidCases = @(
      @{ Name = "missing archive"; Path = (Join-Path $fixtureDirectory "missing-backup.dump"); Sidecar = $false; Mismatch = $false },
      @{ Name = "missing sidecar"; Path = (Join-Path $fixtureDirectory "missing-sidecar.dump"); Sidecar = $false; Mismatch = $false },
      @{ Name = "checksum mismatch"; Path = (Join-Path $fixtureDirectory "mismatch.dump"); Sidecar = $true; Mismatch = $true }
    )
    $syntheticArchive = [byte[]](@(0x50, 0x47, 0x44, 0x4d, 0x50) + [System.Text.Encoding]::ASCII.GetBytes("synthetic role-upgrade archive"))
    foreach ($case in $invalidCases) {
      if ($case.Name -ne "missing archive") {
        [System.IO.File]::WriteAllBytes($case.Path, $syntheticArchive)
        if ($case.Name -eq "checksum mismatch") {
          [System.IO.File]::WriteAllText("$($case.Path).sha256", ("0" * 64) + "`n", [System.Text.Encoding]::ASCII)
        }
      }
      [System.IO.File]::WriteAllText($dockerArgsPath, "", [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($dockerEventsPath, "", [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($validationEventsPath, "", [System.Text.UTF8Encoding]::new($false))
      $failure = $null
      try {
        & (Join-Path $fixtureScripts "upgrade-postgres-roles.ps1") -EnvFile $envFile -ComposeFile $composeFile -BackupArchive $case.Path
      } catch { $failure = $_.Exception.Message }
      if (!$failure) { throw "Role upgrade accepted $($case.Name) before the Docker boundary." }
      if ($failure -notmatch "(?i)backup") { throw "The $($case.Name) diagnostic did not identify the backup preflight. Failure=$failure" }
      if ($failure.Contains($testSecret)) { throw "The $($case.Name) diagnostic leaked synthetic deployment credentials." }
      if (!(Read-RoleUpgradeBackupFixtureFile $dockerArgsPath).Equals("") -or
          !(Read-RoleUpgradeBackupFixtureFile $dockerEventsPath).Equals("") -or
          !(Read-RoleUpgradeBackupFixtureFile $validationEventsPath).Equals("")) {
        throw "Role upgrade accepted $($case.Name) before rejecting it; deployment validation or Docker was called."
      }
      Write-Host "PASS $($case.Name) fails before config validation and Docker"
    }

    [System.IO.File]::WriteAllBytes($archivePath, $syntheticArchive)
    $archiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText($archiveSidecar, $archiveHash + "`n", [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($dockerArgsPath, "", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($dockerEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($validationEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    $successFailure = $null
    try {
      & (Join-Path $fixtureScripts "upgrade-postgres-roles.ps1") -EnvFile $envFile -ComposeFile $composeFile -BackupArchive $archivePath
    } catch { $successFailure = $_.Exception.Message }
    if ($successFailure) { throw "Role upgrade rejected a valid matching custom archive and sidecar. Failure=$successFailure" }
    $events = @(Read-DockerMockEvents $dockerEventsPath)
    $phases = @($events | ForEach-Object { [string]$_.phase })
    $expectedPhases = @("inspect-signaling", "recreate-postgres", "upgrade-roles", "build-migrator", "migrate")
    if (($phases -join ",") -cne ($expectedPhases -join ",")) {
      throw "A valid backup did not proceed through the role-upgrade Compose flow. Expected '$($expectedPhases -join ',')'; got '$($phases -join ',')'."
    }
    if ((Read-RoleUpgradeBackupFixtureFile $validationEventsPath) -notmatch "env=$([regex]::Escape($envFile));compose=$([regex]::Escape($composeFile))") {
      throw "Valid backup did not proceed to deployment configuration validation after its backup preflight."
    }
    Write-Host "PASS matching PGDMP archive and SHA-256 sidecar allow the existing Compose upgrade flow"
  } finally {
    $env:PATH = $previousPath
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_ROLE_BACKUP_DOCKER_ARGS", $previousDockerArgs, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_ROLE_BACKUP_DOCKER_EVENTS", $previousDockerEvents, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_ROLE_BACKUP_VALIDATION_EVENTS", $previousValidationEvents, "Process")
    $resolvedFixtureDirectory = [System.IO.Path]::GetFullPath($fixtureDirectory)
    $temporaryRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    if (!$resolvedFixtureDirectory.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -or
        (Split-Path -Leaf $resolvedFixtureDirectory) -notmatch '^remoteassist-postgres-role-upgrade-backup-[0-9a-f]{32}$') {
      throw "Refusing to remove role-upgrade backup fixture outside its unique TEMP directory."
    }
    Remove-Item -LiteralPath $resolvedFixtureDirectory -Recurse -Force
  }
  return
}

function Assert-MaintenanceComposePaths([object[]]$Events, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$CaseName, [string]$ExpectedProjectName = "") {
  $composeEvents = @($Events | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "compose" })
  if (!$composeEvents.Count) { throw "$CaseName did not invoke Docker Compose." }
  $sawConfig = $false
  $sawPostgresTargetCheck = $false
  $sawSignalingTargetCheck = $false
  foreach ($event in $composeEvents) {
    $arguments = @($event.args | ForEach-Object { [string]$_ })
    if ($CaseName -like "*backup paths") {
      $projectIndex = [Array]::IndexOf($arguments, "--project-directory")
      $expectedProject = [System.IO.Path]::GetFullPath((Join-Path $projectRoot "deploy"))
      if ($projectIndex -lt 0 -or $projectIndex + 1 -ge $arguments.Count -or $arguments[$projectIndex + 1] -cne $expectedProject) {
        throw "$CaseName did not pass the repository deploy directory to every Docker Compose command."
      }
    }
    $envIndex = [Array]::IndexOf($arguments, "--env-file")
    $composeIndex = [Array]::IndexOf($arguments, "-f")
    if ($envIndex -lt 0 -or $envIndex + 1 -ge $arguments.Count -or $arguments[$envIndex + 1] -cne $ExpectedEnvFile) {
      throw "$CaseName did not pass the selected absolute env path to every Docker Compose command."
    }
    if ($composeIndex -lt 0 -or $composeIndex + 1 -ge $arguments.Count -or $arguments[$composeIndex + 1] -cne $ExpectedComposeFile) {
      throw "$CaseName did not pass the selected absolute Compose path to every Docker Compose command."
    }
    $projectNameIndex = [Array]::IndexOf($arguments, "--project-name")
    if ([string]::IsNullOrEmpty($ExpectedProjectName)) {
      if ($projectNameIndex -ge 0) { throw "$CaseName unexpectedly changed the default Compose project selection." }
    } elseif ($projectNameIndex -lt 0 -or $projectNameIndex + 1 -ge $arguments.Count -or $arguments[$projectNameIndex + 1] -cne $ExpectedProjectName) {
      throw "$CaseName did not pass the requested Compose project name to every Docker Compose command."
    }
    if ($arguments -contains "config") { $sawConfig = $true }
    if ($arguments -contains "ps" -and $arguments -contains "postgres") { $sawPostgresTargetCheck = $true }
    if ($arguments -contains "ps" -and $arguments -contains "signaling") { $sawSignalingTargetCheck = $true }
  }
  if (!$sawConfig -or !$sawPostgresTargetCheck -or !$sawSignalingTargetCheck) {
    throw "$CaseName did not use the selected paths for both rendered-config validation and runtime target checks."
  }
}

function Assert-MaintenancePathRejected([scriptblock]$Action, [string]$MissingPath, [string]$CaseName, [string]$DockerArgumentsPath, [string]$DockerEventsPath) {
  $beforeArguments = if (Test-Path -LiteralPath $DockerArgumentsPath -PathType Leaf) { [System.IO.File]::ReadAllText($DockerArgumentsPath) } else { "" }
  $beforeEvents = if (Test-Path -LiteralPath $DockerEventsPath -PathType Leaf) { [System.IO.File]::ReadAllText($DockerEventsPath) } else { "" }
  $failure = $null
  try { & $Action } catch { $failure = $_.Exception.Message }
  if ($null -eq $failure -or !$failure.Contains($MissingPath, [StringComparison]::Ordinal)) {
    throw "$CaseName did not reject the missing path before maintenance. Received: $failure"
  }
  $afterArguments = if (Test-Path -LiteralPath $DockerArgumentsPath -PathType Leaf) { [System.IO.File]::ReadAllText($DockerArgumentsPath) } else { "" }
  $afterEvents = if (Test-Path -LiteralPath $DockerEventsPath -PathType Leaf) { [System.IO.File]::ReadAllText($DockerEventsPath) } else { "" }
  if ($afterArguments -cne $beforeArguments -or $afterEvents -cne $beforeEvents) {
    throw "$CaseName invoked Docker before rejecting the missing path."
  }
  Write-Host "PASS $CaseName rejects the missing path before Docker operations"
}

function Assert-RoleUpgradeComposeFlow([object[]]$Events, [string]$ExpectedEnvFile, [string]$ExpectedComposeFile, [string]$ExpectedProjectName = "") {
  $composeEvents = @($Events | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "compose" })
  $phases = @()
  foreach ($event in $composeEvents) {
    $arguments = @($event.args | ForEach-Object { [string]$_ })
    $envIndex = [Array]::IndexOf($arguments, "--env-file")
    $composeIndex = [Array]::IndexOf($arguments, "-f")
    if ($envIndex -lt 0 -or $envIndex + 1 -ge $arguments.Count -or $arguments[$envIndex + 1] -cne $ExpectedEnvFile) { throw "Role upgrade did not consistently use its selected env file." }
    if ($composeIndex -lt 0 -or $composeIndex + 1 -ge $arguments.Count -or $arguments[$composeIndex + 1] -cne $ExpectedComposeFile) { throw "Role upgrade did not consistently use its selected Compose file." }
    $projectNameIndex = [Array]::IndexOf($arguments, "--project-name")
    if ([string]::IsNullOrEmpty($ExpectedProjectName)) {
      if ($projectNameIndex -ge 0) { throw "Role upgrade unexpectedly changed the default Compose project selection." }
    } elseif ($projectNameIndex -lt 0 -or $projectNameIndex + 1 -ge $arguments.Count -or $arguments[$projectNameIndex + 1] -cne $ExpectedProjectName) {
      throw "Role upgrade did not use the requested Compose project name for every phase."
    }
    $joined = "`n" + [string]::Join("`n", $arguments) + "`n"
    if ($joined.Contains("`nconfig`n")) { $phases += "config" }
    elseif ($joined.Contains("`nps`n--quiet`nsignaling`n")) { $phases += "inspect-signaling" }
    elseif ($joined.Contains("`nstop`nsignaling`n")) { $phases += "stop-signaling" }
    elseif ($joined.Contains("`nup`n-d`n--force-recreate`n--wait`npostgres`n")) { $phases += "recreate-postgres" }
    elseif ($joined.Contains("`nexec`n-T`npostgres`nsh`n/docker-entrypoint-initdb.d/10-remoteassist-roles.sh`n")) { $phases += "upgrade-roles" }
    elseif ($joined.Contains("`nbuild`nsignaling-migrate`n")) { $phases += "build-migrator" }
    elseif ($joined.Contains("`nrun`n--rm`n--no-deps`nsignaling-migrate`n")) { $phases += "migrate" }
    else { throw "Role upgrade issued an unexpected Compose phase: $($arguments -join ' ')" }
  }
  $expected = "config,inspect-signaling,stop-signaling,recreate-postgres,upgrade-roles,build-migrator,migrate"
  if (($phases -join ",") -cne $expected) { throw "Unexpected role-upgrade phase order. Expected '$expected'; got '$($phases -join ',')'." }
}

function Assert-InvalidMaintenanceProjectName([string]$CaseName, [scriptblock]$Action, [string]$OutputPath = "", [string]$ValidationCapturePath = "") {
  $beforeArguments = [System.IO.File]::ReadAllText($mockArgumentsPath)
  $beforeEvents = [System.IO.File]::ReadAllText($mockEventsPath)
  $beforeValidation = if ($ValidationCapturePath -and (Test-Path -LiteralPath $ValidationCapturePath -PathType Leaf)) {
    [System.IO.File]::ReadAllText($ValidationCapturePath)
  } else { "" }
  $failure = $null
  try { & $Action } catch { $failure = $_.Exception.Message }
  if ($null -eq $failure -or $failure -notmatch "Invalid Compose project name") {
    throw "$CaseName did not reject the invalid Compose project name. Received: $failure"
  }
  if ([System.IO.File]::ReadAllText($mockArgumentsPath) -cne $beforeArguments -or
      [System.IO.File]::ReadAllText($mockEventsPath) -cne $beforeEvents) {
    throw "$CaseName invoked Docker before rejecting the invalid Compose project name."
  }
  $afterValidation = if ($ValidationCapturePath -and (Test-Path -LiteralPath $ValidationCapturePath -PathType Leaf)) {
    [System.IO.File]::ReadAllText($ValidationCapturePath)
  } else { "" }
  if ($afterValidation -cne $beforeValidation) { throw "$CaseName invoked deployment validation before rejecting the invalid Compose project name." }
  if ($OutputPath -and (Test-Path -LiteralPath $OutputPath)) { throw "$CaseName created backup output before rejecting the invalid Compose project name." }
  Write-Host "PASS $CaseName rejects the invalid Compose project name before side effects"
}

function Assert-OnlyMaintenancePreflight([object[]]$Events) {
  foreach ($event in $Events) {
    $arguments = @($event.args | ForEach-Object { [string]$_ })
    if ($arguments.Count -eq 0) { throw "Docker mock recorded an empty command." }
    if ($arguments[0] -ceq "compose") {
      if ($arguments -contains "config") {
        if ($arguments -notcontains "--profile" -or $arguments -notcontains "maintenance" -or
            $arguments -notcontains "--format" -or $arguments -notcontains "json") {
          throw "Maintenance drift preflight used an unexpected Compose config command."
        }
        continue
      }
      $psIndex = [Array]::IndexOf($arguments, "ps")
      if ($psIndex -lt 0 -or $arguments.Count -le ($psIndex + 3) -or
          $arguments[$psIndex + 1] -cne "--all" -or $arguments[$psIndex + 2] -cne "--quiet" -or
          $arguments[$psIndex + 3] -cnotin @("postgres", "signaling")) {
        throw "Maintenance drift rejection ran a Docker Compose operation beyond the read-only container preflight."
      }
      continue
    }
    if ($arguments[0] -ceq "inspect") {
      if ($arguments -notcontains "--type" -or $arguments -notcontains "container" -or
          $arguments -notcontains "--format" -or $arguments[-1] -notmatch '\A[0-9a-fA-F]{64}\z' -or
          $arguments -notcontains "{{.State.Status}}" -and $arguments -notcontains "{{json .Config.Env}}") {
        throw "Maintenance drift preflight used an unexpected docker inspect command."
      }
      continue
    }
    throw "Maintenance drift rejection invoked a Docker command before its read-only preflight completed."
  }
}

function Assert-NoRestoreSideEffects([object[]]$Events, [string]$CaseName) {
  Assert-OnlyMaintenancePreflight $Events
  foreach ($event in $Events) {
    $arguments = @($event.args | ForEach-Object { [string]$_ })
    if ($arguments[0] -ceq "cp" -or $arguments[0] -ceq "exec") {
      throw "Restore checksum rejection invoked a Docker copy or container operation for $CaseName."
    }
  }
}

function Assert-PostgresOperationsPinned([object[]]$Events, [string]$ExpectedContainerId) {
  foreach ($event in $Events) {
    $arguments = @($event.args | ForEach-Object { [string]$_ })
    if ($arguments.Count -eq 0) { continue }
    if ($arguments[0] -ceq "compose" -and $arguments -contains "exec") {
      throw "PostgreSQL maintenance re-resolved a Compose service instead of using the inspected container ID."
    }
    if ($arguments[0] -ceq "exec" -and $arguments -notcontains $ExpectedContainerId) {
      throw "A PostgreSQL docker exec operation did not use the inspected container ID."
    }
    if ($arguments[0] -ceq "cp") {
      $containerEndpoint = @($arguments | Where-Object { $_.StartsWith($ExpectedContainerId + ":", [StringComparison]::Ordinal) })
      if ($containerEndpoint.Count -ne 1) {
        throw "A PostgreSQL docker cp operation did not use the inspected container ID."
      }
    }
  }
}

function Assert-RestoreReachedPostgreSql([object[]]$Events, [string]$CaseName) {
  $archiveCopied = $false
  $restoreStarted = $false
  foreach ($event in $Events) {
    $arguments = @($event.args | ForEach-Object { [string]$_ })
    if ($arguments[0] -ceq "cp") { $archiveCopied = $true }
    $command = $arguments -join "`n"
    if ($command.Contains("pg_restore --no-") -and $command.Contains("--single-transaction") -and
        $command.Contains("--dbname=`"`$RESTORE_DATABASE`"")) {
      $restoreStarted = $true
    }
  }
  if (!$archiveCopied -or !$restoreStarted) {
    throw "$CaseName did not proceed through archive copy and the transactional PostgreSQL restore."
  }
}

$mockDockerSource = @'
package main

import (
    "encoding/json"
    "os/exec"
    "fmt"
    "os"
    "strings"
    "time"
)

var (
    mockPostgresID = strings.Repeat("0", 63) + "1"
    mockPostgresID2 = strings.Repeat("0", 63) + "2"
    mockSignalingID = strings.Repeat("1", 64)
    mockSignalingID2 = strings.Repeat("2", 64)
)

func require(value, label string) {
    for _, argument := range os.Args[1:] {
        if argument == value {
            return
        }
    }
    fmt.Fprintln(os.Stderr, "mock Docker missing", label)
    os.Exit(64)
}

func readFixtureSettings() map[string]string {
    values := map[string]string{}
    envPath := os.Getenv("REMOTEASSIST_TEST_DEPLOYMENT_ENV")
    contents, err := os.ReadFile(envPath)
    if err != nil { os.Exit(74) }
    for _, line := range strings.Split(string(contents), "\n") {
        parts := strings.SplitN(strings.TrimSpace(line), "=", 2)
        if len(parts) == 2 { values[parts[0]] = strings.Trim(parts[1], "\r\"'") }
    }
    for name := range values {
        if value, present := os.LookupEnv(name); present { values[name] = value }
    }
    return values
}

func main() {
    if logPath := os.Getenv("REMOTEASSIST_TEST_DOCKER_ARGS"); logPath != "" {
        file, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
        if err != nil { os.Exit(74) }
        if _, err := fmt.Fprintln(file, strings.Join(os.Args[1:], "\n")); err != nil { file.Close(); os.Exit(74) }
        file.Close()
    }
    if eventPath := os.Getenv("REMOTEASSIST_TEST_DOCKER_EVENTS"); eventPath != "" {
        file, err := os.OpenFile(eventPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
        if err != nil { os.Exit(74) }
        if err := json.NewEncoder(file).Encode(map[string]any{"args": os.Args[1:]}); err != nil { file.Close(); os.Exit(74) }
        file.Close()
    }
    mode := os.Getenv("REMOTEASSIST_TEST_DOCKER_MODE")
    arguments := strings.Join(os.Args[1:], "\n")
    if strings.Contains(arguments, "config\n--format\njson") {
        require("--profile", "maintenance profile option")
        require("maintenance", "maintenance profile")
        var envFile string
        for index, argument := range os.Args[1:] {
            if argument == "--env-file" && index + 2 < len(os.Args) { envFile = os.Args[index+2] }
        }
        contents, err := os.ReadFile(envFile)
        if err != nil { os.Exit(74) }
        settings := map[string]string{}
        for _, line := range strings.Split(string(contents), "\n") {
            parts := strings.SplitN(strings.TrimSpace(line), "=", 2)
            if len(parts) == 2 { settings[parts[0]] = parts[1] }
        }
        effective := func(name string) string {
            if value, present := os.LookupEnv(name); present { return value }
            return settings[name]
        }
        postgres := map[string]any{}
        for _, name := range []string{"POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD"} {
            postgres[name] = effective(name)
        }
        signaling := map[string]any{"DATABASE_URL": effective("DATABASE_URL")}
        migration := map[string]any{"MIGRATION_DATABASE_URL": effective("MIGRATION_DATABASE_URL"), "SIGNALING_DB_USER": effective("SIGNALING_DB_USER")}
        services := map[string]any{
            "postgres": map[string]any{"environment": postgres},
            "signaling": map[string]any{"environment": signaling},
            "signaling-migrate": map[string]any{"environment": migration},
        }
        var config any = map[string]any{"services": services}
        wrap := func(value any) any {
            if strings.Contains(mode, "multi-array") { return []any{value, value} }
            if strings.Contains(mode, "nested-array") { return []any{[]any{value}} }
            return []any{value}
        }
        switch mode {
        case "config-failure":
            fmt.Fprintln(os.Stdout, "synthetic-sensitive-config-marker")
            fmt.Fprintln(os.Stderr, "synthetic-sensitive-config-marker")
            os.Exit(12)
        case "config-invalid-json":
            fmt.Fprintln(os.Stdout, "synthetic-sensitive-config-marker invalid-json")
            return
        case "config-null": config = nil
        case "config-array", "config-multi-array", "config-nested-array": config = wrap(config)
        case "config-services-array", "config-services-multi-array", "config-services-nested-array": config = map[string]any{"services": wrap(services)}
        case "config-service-array", "config-service-multi-array", "config-service-nested-array": services["signaling"] = wrap(services["signaling"])
        case "config-environment-array", "config-environment-multi-array", "config-environment-nested-array": services["signaling"] = map[string]any{"environment": wrap(signaling)}
        case "config-missing-services": config = map[string]any{}
        case "config-missing-postgres": delete(services, "postgres")
        case "config-missing-migration": delete(services, "signaling-migrate")
        case "config-invalid-environment": services["signaling"] = map[string]any{"environment": []string{"DATABASE_URL=" + effective("DATABASE_URL")}}
        case "config-missing-database-url": delete(signaling, "DATABASE_URL")
        case "config-nonstring-database-url": signaling["DATABASE_URL"] = []string{effective("DATABASE_URL")}
        case "config-missing-password": delete(postgres, "POSTGRES_PASSWORD")
        case "config-case-services": config = map[string]any{"Services": services}
        case "config-case-service-postgres": services["POSTGRES"] = services["postgres"]; delete(services, "postgres")
        case "config-case-service-signaling": services["SIGNALING"] = services["signaling"]; delete(services, "signaling")
        case "config-case-service-migration": services["SIGNALING-MIGRATE"] = services["signaling-migrate"]; delete(services, "signaling-migrate")
        case "config-case-environment-postgres": services["postgres"] = map[string]any{"Environment": postgres}
        case "config-case-environment-signaling": services["signaling"] = map[string]any{"Environment": signaling}
        case "config-case-environment-migration": services["signaling-migrate"] = map[string]any{"Environment": migration}
        default:
            for prefix, environment := range map[string]map[string]any{
                "config-case-postgres-": postgres,
                "config-case-signaling-": signaling,
                "config-case-migration-": migration,
            } {
                if strings.HasPrefix(mode, prefix) {
                    name := strings.TrimPrefix(mode, prefix)
                    environment[strings.ToLower(name)] = environment[name]
                    delete(environment, name)
                }
            }
        }
        if json.NewEncoder(os.Stdout).Encode(config) != nil { os.Exit(74) }
        return
    }
    if strings.Contains(arguments, "RESTORE_EMPTY_QUERY=") {
        database := "remoteassist_restore-v2"
        if mode == "restore-current-database" || mode == "restore-current-database-signal-exited" || mode == "restore-current-database-signal-dead" { database = "remoteassist" }
        require("RESTORE_DATABASE=" + database, "restore preflight database")
        if mode == "restore-nonempty" { fmt.Fprintln(os.Stdout, "1") } else { fmt.Fprintln(os.Stdout, "0") }
        return
    }
    if strings.Contains(arguments, "ps\n--all\n--quiet\nsignaling") {
        if mode == "restore-signaling-active" || mode == "restore-recovery-database-active" || mode == "restore-validate-only-signaling-active" ||
            mode == "drift-signaling-url" || strings.HasPrefix(mode, "drift-signaling-") && mode != "drift-signaling-absent" {
            if mode == "drift-signaling-multiple" {
                fmt.Fprintln(os.Stdout, mockSignalingID)
                fmt.Fprintln(os.Stdout, mockSignalingID2)
            } else {
                fmt.Fprintln(os.Stdout, mockSignalingID)
            }
        } else if mode == "restore-current-database-signal-exited" || mode == "restore-current-database-signal-dead" {
            fmt.Fprintln(os.Stdout, mockSignalingID)
        }
        return
    }
    if strings.Contains(arguments, "ps\n--all\n--quiet\npostgres") {
        if mode == "drift-postgres-missing" { return }
        fmt.Fprintln(os.Stdout, mockPostgresID)
        if mode == "drift-postgres-multiple" { fmt.Fprintln(os.Stdout, mockPostgresID2) }
        return
    }
    if len(os.Args) > 1 && os.Args[1] == "inspect" {
        format := ""
        containerID := ""
        for index, argument := range os.Args[1:] {
            if argument == "--format" && index+2 < len(os.Args) { format = os.Args[index+2] }
            if len(argument) == 64 && strings.Trim(argument, "0123456789abcdefABCDEF") == "" { containerID = argument }
        }
        if containerID == "" { os.Exit(64) }
        isSignaling := containerID == mockSignalingID || containerID == mockSignalingID2
        if format == "{{.State.Status}}" {
            if mode == "drift-inspect-status-failure" && !isSignaling {
                fmt.Fprintf(os.Stderr, "inspect status failure %s %s\n", os.Getenv("REMOTEASSIST_TEST_DOCKER_SECRET_MARKER"), "postgres://synthetic.invalid")
                os.Exit(12)
            }
            status := "running"
            if isSignaling {
                switch mode {
                case "drift-signaling-exited", "restore-current-database-signal-exited": status = "exited"
                case "drift-signaling-dead", "restore-current-database-signal-dead": status = "dead"
                case "drift-signaling-paused": status = "paused"
                case "drift-signaling-restarting": status = "restarting"
                case "drift-signaling-created": status = "created"
                case "drift-signaling-removing": status = "removing"
                }
            } else {
                switch mode {
                case "drift-postgres-paused": status = "paused"
                case "drift-postgres-exited": status = "exited"
                }
            }
            fmt.Fprintln(os.Stdout, status)
            return
        }
        if format == "{{json .Config.Env}}" {
            if mode == "drift-inspect-env-failure" && !isSignaling {
                fmt.Fprintf(os.Stderr, "inspect environment failure %s %s\n", os.Getenv("REMOTEASSIST_TEST_DOCKER_SECRET_MARKER"), "postgres://synthetic.invalid")
                os.Exit(13)
            }
            if mode == "drift-inspect-invalid-json" && !isSignaling {
                fmt.Fprintf(os.Stdout, "not-json-%s-postgres://synthetic.invalid\n", os.Getenv("REMOTEASSIST_TEST_DOCKER_SECRET_MARKER"))
                return
            }
            if mode == "drift-inspect-empty-env" && !isSignaling {
                fmt.Fprintln(os.Stdout, "[]")
                return
            }
            settings := readFixtureSettings()
            names := []string{"POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD"}
            if isSignaling { names = []string{"DATABASE_URL"} }
            values := []string{}
            for _, name := range names {
                if (mode == "drift-inspect-missing-field" || mode == "drift-inspect-wrong-case" || mode == "drift-inspect-duplicate-field") && !isSignaling && name == "POSTGRES_DB" {
                    switch mode {
                    case "drift-inspect-missing-field": continue
                    case "drift-inspect-wrong-case": name = "postgres_db"
                    case "drift-inspect-duplicate-field": values = append(values, "POSTGRES_DB="+settings["POSTGRES_DB"]+"-stale")
                    }
                }
                value := settings[name]
                if strings.HasPrefix(mode, "drift-postgres-field-") && !isSignaling && name == strings.TrimPrefix(mode, "drift-postgres-field-") {
                    value += "-stale"
                }
                if mode == "drift-signaling-url" && isSignaling && name == "DATABASE_URL" { value += "-stale" }
                values = append(values, name+"="+value)
                if mode == "drift-inspect-duplicate-field" && !isSignaling && name == "POSTGRES_DB" {
                    values = append(values, "POSTGRES_DB="+settings["POSTGRES_DB"])
                }
            }
            if json.NewEncoder(os.Stdout).Encode(values) != nil { os.Exit(74) }
            return
        }
        os.Exit(64)
    }
    if strings.Contains(arguments, "ps\n--quiet\nsignaling") {
        if mode == "restore-signaling-active" || mode == "restore-recovery-database-active" || mode == "restore-validate-only-signaling-active" || mode == "upgrade-roles" { fmt.Fprintln(os.Stdout, mockSignalingID) }
        return
    }
    if strings.Contains(arguments, "ps\n--quiet\npostgres") {
        fmt.Fprintln(os.Stdout, mockPostgresID)
        return
    }
    if len(os.Args) > 1 && os.Args[1] == "cp" {
        if len(os.Args) < 4 { os.Exit(64) }
        source, destination := os.Args[len(os.Args)-2], os.Args[len(os.Args)-1]
        if strings.HasPrefix(source, mockPostgresID+":") {
            if mode == "backup-copy-missing" { return }
            archive, err := os.ReadFile(os.Getenv("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE"))
            if err != nil { os.Exit(74) }
            if err := os.WriteFile(destination, archive, 0600); err != nil { os.Exit(74) }
            return
        }
        archive, err := os.ReadFile(source)
        if err != nil || len(archive) < 5 || string(archive[:5]) != "PGDMP" { os.Exit(65) }
        if lockPath := os.Getenv("REMOTEASSIST_TEST_RESTORE_LOCK_PATH"); lockPath != "" {
            probeShell := os.Getenv("REMOTEASSIST_TEST_POWERSHELL")
            probeScript := os.Getenv("REMOTEASSIST_TEST_RESTORE_LOCK_CHECK_SCRIPT")
            output, err := exec.Command(probeShell, "-NoProfile", "-NonInteractive", "-File", probeScript, lockPath).CombinedOutput()
            if err != nil || string(output) != "LOCKED" {
                fmt.Fprintf(os.Stderr, "mock Docker could reacquire the restore input lock: %s", output)
                os.Exit(65)
            }
        }
        if strings.Contains(destination, ":/") { return }
        if err := os.WriteFile(destination, archive, 0600); err != nil { os.Exit(74) }
        return
    }
    if strings.Contains(arguments, "exec pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null") {
        if mode == "restore-invalid-archive" { fmt.Fprintln(os.Stderr, "mock archive content validation failure"); os.Exit(11) }
        return
    }
    if strings.Contains(arguments, "pg_restore --list") { return }
    if strings.Contains(arguments, "rm -f \"$BACKUP_FILE\"") || strings.Contains(arguments, "rm -f \"$RESTORE_FILE\"") {
        return
    }
    if strings.Contains(strings.Join(os.Args[1:], "\n"), "10-remoteassist-roles.sh") {
        if mode == "upgrade-roles" { return }
        database := "remoteassist_restore-v2"
        if mode == "restore-current-database" || mode == "restore-current-database-signal-exited" || mode == "restore-current-database-signal-dead" { database = "remoteassist" }
        require("REMOTEASSIST_TARGET_DATABASE=" + database, "role provisioning target database environment")
        return
    }
    if mode == "upgrade-roles" {
        for _, command := range [][]string{
            {"stop", "signaling"},
            {"up", "-d", "--force-recreate", "--wait", "postgres"},
            {"build", "signaling-migrate"},
            {"run", "--rm", "--no-deps", "signaling-migrate"},
        } {
            matched := true
            for _, part := range command {
                found := false
                for _, argument := range os.Args[1:] { if argument == part { found = true; break } }
                if !found { matched = false; break }
            }
            if matched { return }
        }
    }
    if mode == "backup" || mode == "backup-failure" || mode == "backup-wait" || mode == "backup-copy-missing" {
        require("BACKUP_DATABASE="+readFixtureSettings()["POSTGRES_DB"], "backup database environment")
        arguments := strings.Join(os.Args[1:], "\n")
        if !strings.Contains(arguments, "export PGPASSWORD=\"$POSTGRES_PASSWORD\"; export PGDATABASE=\"$BACKUP_DATABASE\"; exec pg_dump --no-password --format=custom --no-owner --no-acl --username=\"$POSTGRES_USER\" --file=\"$BACKUP_FILE\"") || strings.Contains(arguments, "--dbname") {
            fmt.Fprintln(os.Stderr, "mock Docker missing custom archive pg_dump configuration")
            os.Exit(64)
        }
        if mode == "backup-wait" {
            startedPath := os.Getenv("REMOTEASSIST_TEST_BACKUP_STARTED")
            releasePath := os.Getenv("REMOTEASSIST_TEST_BACKUP_RELEASE")
            if startedPath == "" || releasePath == "" { os.Exit(64) }
            if err := os.WriteFile(startedPath, []byte("started"), 0600); err != nil { os.Exit(74) }
            deadline := time.Now().Add(20 * time.Second)
            for {
                if _, err := os.Stat(releasePath); err == nil { break }
                if time.Now().After(deadline) { os.Exit(75) }
                time.Sleep(50 * time.Millisecond)
            }
        }
        if mode == "backup-failure" { os.Exit(9) }
        archiveCache := os.Getenv("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE")
        archive := append([]byte("PGDMP"), []byte(os.Getenv("REMOTEASSIST_TEST_BACKUP_SENTINEL"))...)
        if archiveCache == "" || os.WriteFile(archiveCache, archive, 0600) != nil { os.Exit(74) }
        return
    }
    if mode == "restore" || mode == "restore-failure" || mode == "restore-invalid-archive" || mode == "restore-signaling-active" || mode == "restore-current-database" || mode == "restore-recovery-database-active" || mode == "restore-current-database-signal-exited" || mode == "restore-current-database-signal-dead" {
        database := "remoteassist_restore-v2"
        if mode == "restore-current-database" || mode == "restore-current-database-signal-exited" || mode == "restore-current-database-signal-dead" { database = "remoteassist" }
        require("RESTORE_DATABASE=" + database, "restore database environment")
        require("RESTORE_USERNAME=remoteassist_migrator", "restricted restore role")
        arguments := strings.Join(os.Args[1:], "\n")
        if !strings.Contains(arguments, "export PGPASSWORD=\"$MIGRATION_DB_PASSWORD\"; exec pg_restore --no-password --exit-on-error --single-transaction --no-owner --no-acl --username=\"$RESTORE_USERNAME\" --dbname=\"$RESTORE_DATABASE\" \"$RESTORE_FILE\"") {
            fmt.Fprintln(os.Stderr, "mock Docker missing restricted transactional pg_restore configuration")
            os.Exit(64)
        }
        if mode == "restore-failure" { fmt.Fprintln(os.Stderr, "mock archive restore failure"); os.Exit(10) }
        fmt.Fprintln(os.Stdout, "mock transactional archive restore accepted")
        return
    }
    if mode == "upgrade-roles" {
        for _, command := range []string{"stop\nsignaling", "up\n-d\n--force-recreate\n--wait\npostgres", "build\nsignaling-migrate", "run\n--rm\n--no-deps\nsignaling-migrate"} {
            if strings.Contains("\n"+arguments+"\n", "\n"+command+"\n") { return }
        }
    }
    fmt.Fprintln(os.Stderr, "unsupported mock Docker mode")
    os.Exit(64)
}
'@

if ($BackupPublicationRollbackOnly) {
  $rollbackProjectRoot = Join-Path $fixtureDirectory "backup-publication-project"
  $rollbackScripts = Join-Path $rollbackProjectRoot "scripts"
  $rollbackDeploy = Join-Path $rollbackProjectRoot "deploy"
  $rollbackOutputDirectory = Join-Path $rollbackProjectRoot "output"
  $rollbackBackupScript = Join-Path $rollbackScripts "backup-postgres.ps1"
  $rollbackMockRoot = Join-Path $fixtureDirectory "mock-docker"
  $rollbackMockSource = Join-Path $rollbackMockRoot "main.go"
  $rollbackMockExecutable = Join-Path $rollbackMockRoot "docker.exe"
  $rollbackArgumentsPath = Join-Path $rollbackMockRoot "docker-args.log"
  $rollbackEventsPath = Join-Path $rollbackMockRoot "docker-events.jsonl"
  $rollbackEnvPath = Join-Path $rollbackDeploy ".env"
  $rollbackComposePath = Join-Path $rollbackDeploy "docker-compose.yml"
  $rollbackArchiveCache = Join-Path $fixtureDirectory "mock-backup-archive.dump"
  $rollbackEnvironment = @(
    "POSTGRES_USER=remoteassist_admin",
    "POSTGRES_DB=remoteassist",
    "POSTGRES_PASSWORD=$postgresPassword",
    "MIGRATION_DB_USER=remoteassist_migrator",
    "MIGRATION_DB_PASSWORD=$migrationPassword",
    "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword`@postgres:5432/remoteassist?sslmode=disable",
    "SIGNALING_DB_USER=remoteassist_app",
    "SIGNALING_DB_PASSWORD=$signalingPassword",
    "DATABASE_URL=postgres://remoteassist_app:$signalingPassword`@postgres:5432/remoteassist?sslmode=disable"
  )
  $go = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $previousPath = $env:PATH
  $rollbackEnvironmentNames = @(
    "REMOTEASSIST_TEST_DOCKER_MODE", "REMOTEASSIST_TEST_DOCKER_ARGS", "REMOTEASSIST_TEST_DOCKER_EVENTS",
    "REMOTEASSIST_TEST_DEPLOYMENT_ENV", "REMOTEASSIST_TEST_DOCKER_SECRET_MARKER", "REMOTEASSIST_TEST_BACKUP_SENTINEL",
    "REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE", "REMOTEASSIST_TEST_BACKUP_HASH_CASE", "REMOTEASSIST_TEST_BACKUP_HASH_OUTPUT",
    "REMOTEASSIST_TEST_BACKUP_HASH_CHECKSUM"
  ) + @($rollbackEnvironment | ForEach-Object { ($_ -split "=", 2)[0] })
  $rollbackPreviousEnvironment = @{}
  foreach ($name in $rollbackEnvironmentNames) {
    $rollbackPreviousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
  }

  try {
    if (!$go) { throw "Go is required for the isolated Docker CLI mock check." }
    New-Item -ItemType Directory -Force -Path $rollbackScripts, $rollbackDeploy, $rollbackOutputDirectory, $rollbackMockRoot | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "backup-postgres.ps1") -Destination $rollbackBackupScript
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "postgres-maintenance.ps1") -Destination $rollbackScripts
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy\docker-compose.yml") -Destination $rollbackComposePath
    [System.IO.File]::WriteAllLines($rollbackEnvPath, $rollbackEnvironment, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($rollbackMockSource, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))
    Push-Location $rollbackMockRoot
    try {
      & $go.Source build -trimpath -o $rollbackMockExecutable $rollbackMockSource
      if ($LASTEXITCODE -ne 0) { throw "Docker CLI mock failed to build (exit $LASTEXITCODE)." }
    } finally {
      Pop-Location
    }

    $env:PATH = "$rollbackMockRoot;$previousPath"
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    $env:REMOTEASSIST_TEST_DOCKER_ARGS = $rollbackArgumentsPath
    $env:REMOTEASSIST_TEST_DOCKER_EVENTS = $rollbackEventsPath
    $env:REMOTEASSIST_TEST_DEPLOYMENT_ENV = $rollbackEnvPath
    $env:REMOTEASSIST_TEST_DOCKER_SECRET_MARKER = $postgresPassword
    $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "ROLLBACK_NEW_SNAPSHOT"
    $env:REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE = $rollbackArchiveCache
    foreach ($name in @($rollbackEnvironment | ForEach-Object { ($_ -split "=", 2)[0] })) {
      Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
    }

    function Invoke-PublicationRollbackCase([string]$CaseName, [string]$HashCase) {
      $outputPath = Join-Path $rollbackOutputDirectory "$CaseName.dump"
      $checksumPath = "$outputPath.sha256"
      $previousOutputPath = Join-Path $rollbackOutputDirectory (".{0}.{1}.partial.previous" -f (Split-Path -Leaf $outputPath), $PID)
      $previousChecksumPath = "$previousOutputPath.sha256"
      $oldArchive = [byte[]]@(0x50, 0x47, 0x44, 0x4d, 0x50, 0x4f, 0x4c, 0x44, 0x2d, 0x53, 0x4e, 0x41, 0x50, 0x53, 0x48, 0x4f, 0x54)
      [System.IO.File]::WriteAllBytes($outputPath, $oldArchive)
      $oldChecksum = (Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
      [System.IO.File]::WriteAllText($checksumPath, "$oldChecksum`n", [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($rollbackArgumentsPath, "", [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($rollbackEventsPath, "", [System.Text.UTF8Encoding]::new($false))
      $env:REMOTEASSIST_TEST_BACKUP_HASH_CASE = $HashCase
      $env:REMOTEASSIST_TEST_BACKUP_HASH_OUTPUT = $outputPath
      $env:REMOTEASSIST_TEST_BACKUP_HASH_CHECKSUM = $checksumPath

      function Get-FileHash {
        param([string]$LiteralPath, [string]$Algorithm)
        $actualHash = Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
        if ($LiteralPath -ceq $env:REMOTEASSIST_TEST_BACKUP_HASH_OUTPUT) {
          if ($env:REMOTEASSIST_TEST_BACKUP_HASH_CASE -ceq "rollback-failure") {
            Remove-Item -LiteralPath $env:REMOTEASSIST_TEST_BACKUP_HASH_OUTPUT -Force
            Remove-Item -LiteralPath $env:REMOTEASSIST_TEST_BACKUP_HASH_CHECKSUM -Force
            New-Item -ItemType Directory -Path $env:REMOTEASSIST_TEST_BACKUP_HASH_OUTPUT,$env:REMOTEASSIST_TEST_BACKUP_HASH_CHECKSUM -Force | Out-Null
          }
          return [pscustomobject]@{ Algorithm = $Algorithm; Hash = ("0" * 64); Path = $LiteralPath }
        }
        return $actualHash
      }

      $output = @()
      $failure = $null
      try {
        $output = @(& $rollbackBackupScript -Output $outputPath -EnvFile $rollbackEnvPath -ComposeFile $rollbackComposePath *>&1 | ForEach-Object { [string]$_ })
      } catch {
        $failure = $_.Exception.Message
      }
      Remove-Item Function:\Get-FileHash -ErrorAction SilentlyContinue

      if (@($output | Where-Object { $_ -match '^PostgreSQL backup written to ' -or $_ -match '^SHA-256: ' }).Count -ne 0) {
        throw "$CaseName reported a successful backup or SHA-256 after publication failed. Output=$($output -join "`n")"
      }
      if ($null -eq $failure) { throw "$CaseName unexpectedly succeeded without a publication hash mismatch." }

      if ($HashCase -ceq "mismatch") {
        if ($failure -notmatch "Published PostgreSQL backup did not match its SHA-256 sidecar") {
          throw "$CaseName reported an unexpected error: $failure"
        }
        if (!(Test-Path -LiteralPath $outputPath -PathType Leaf) -or
            [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($outputPath)) -cne [Convert]::ToBase64String($oldArchive) -or
            [System.IO.File]::ReadAllText($checksumPath) -cne "$oldChecksum`n" -or
            (Test-Path -LiteralPath $previousOutputPath) -or (Test-Path -LiteralPath $previousChecksumPath)) {
          throw "$CaseName did not restore the previous archive and sidecar after the published hash mismatch. Error=$failure"
        }
        Write-Host "PASS final-path hash mismatch restores the prior archive and SHA-256 sidecar without success output"
      } else {
        if ($failure -notmatch "rollback was incomplete") { throw "$CaseName did not report incomplete rollback: $failure" }
        if (!(Test-Path -LiteralPath $previousOutputPath -PathType Leaf) -or
            [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($previousOutputPath)) -cne [Convert]::ToBase64String($oldArchive) -or
            !(Test-Path -LiteralPath $previousChecksumPath -PathType Leaf) -or
            [System.IO.File]::ReadAllText($previousChecksumPath) -cne "$oldChecksum`n") {
          throw "$CaseName did not preserve both .previous recovery files. Error=$failure"
        }
        Remove-Item -LiteralPath $outputPath,$checksumPath -Recurse -Force
        Write-Host "PASS failed rollback retains the prior archive and sidecar recovery copies"
      }
    }

    Invoke-PublicationRollbackCase "hash-mismatch" "mismatch"
    Invoke-PublicationRollbackCase "rollback-failure" "rollback-failure"
  } finally {
    $env:PATH = $previousPath
    foreach ($name in $rollbackPreviousEnvironment.Keys) {
      if ($null -eq $rollbackPreviousEnvironment[$name]) {
        Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
      } else {
        [Environment]::SetEnvironmentVariable($name, $rollbackPreviousEnvironment[$name], "Process")
      }
    }
    if (Test-Path -LiteralPath $fixtureDirectory) {
      $resolvedFixture = [System.IO.Path]::GetFullPath($fixtureDirectory)
      $resolvedTemporaryRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
      if (!$resolvedFixture.StartsWith(($resolvedTemporaryRoot + [System.IO.Path]::DirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase) -or
          (Split-Path -Leaf $resolvedFixture) -notmatch '^remoteassist-postgres-maintenance-backup-rollback-[0-9a-f]{32}$') {
        throw "Refusing to remove a PostgreSQL rollback fixture outside its owned temporary directory: $resolvedFixture"
      }
      Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
    }
  }
  return
}

if ($DefaultBackupOutputOnly) {
  $defaultProjectRoot = Join-Path $fixtureDirectory "default-output-project"
  $defaultScripts = Join-Path $defaultProjectRoot "scripts"
  $defaultDeploy = Join-Path $defaultProjectRoot "deploy"
  $defaultLocalRoot = Join-Path $defaultProjectRoot ".local"
  $defaultBackupScript = Join-Path $defaultScripts "backup-postgres.ps1"
  $defaultBackupArtifacts = [System.Collections.Generic.List[string]]::new()
  $defaultEnvironment = @(
    "POSTGRES_USER=remoteassist_admin",
    "POSTGRES_DB=remoteassist",
    "POSTGRES_PASSWORD=$postgresPassword",
    "MIGRATION_DB_USER=remoteassist_migrator",
    "MIGRATION_DB_PASSWORD=$migrationPassword",
    "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword`@postgres:5432/remoteassist?sslmode=disable",
    "SIGNALING_DB_USER=remoteassist_app",
    "SIGNALING_DB_PASSWORD=$signalingPassword",
    "DATABASE_URL=postgres://remoteassist_app:$signalingPassword`@postgres:5432/remoteassist?sslmode=disable"
  )
  $go = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1

  $mockSource = Join-Path $mockRoot "main.go"
  $mockExecutable = Join-Path $mockRoot "docker.exe"
  $mockArgumentsPath = Join-Path $mockRoot "docker-args.log"
  $mockEventsPath = Join-Path $mockRoot "docker-events.jsonl"
  $defaultEnvPath = Join-Path $defaultDeploy ".env"
  $previousPath = $env:PATH
  $testEnvironmentNames = @(
    "REMOTEASSIST_TEST_DOCKER_MODE", "REMOTEASSIST_TEST_DOCKER_ARGS", "REMOTEASSIST_TEST_DOCKER_EVENTS",
    "REMOTEASSIST_TEST_DEPLOYMENT_ENV", "REMOTEASSIST_TEST_DOCKER_SECRET_MARKER",
    "REMOTEASSIST_TEST_BACKUP_SENTINEL", "REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE"
  ) + @($defaultEnvironment | ForEach-Object { ($_ -split "=", 2)[0] })
  $previousEnvironment = @{}
  foreach ($name in $testEnvironmentNames) {
    $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
  }

  try {
    if (!$go) { throw "Go is required for the isolated Docker CLI mock check." }
    New-Item -ItemType Directory -Force -Path $defaultScripts, $defaultDeploy, $mockRoot | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "backup-postgres.ps1") -Destination $defaultBackupScript
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "postgres-maintenance.ps1") -Destination $defaultScripts
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy\docker-compose.yml") -Destination $defaultDeploy
    [System.IO.File]::WriteAllLines($defaultEnvPath, $defaultEnvironment, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockSource, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))
    Push-Location $mockRoot
    try {
      & $go.Source build -trimpath -o $mockExecutable $mockSource
      if ($LASTEXITCODE -ne 0) { throw "Docker CLI mock failed to build (exit $LASTEXITCODE)." }
    } finally {
      Pop-Location
    }

    $env:PATH = "$mockRoot;$previousPath"
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    $env:REMOTEASSIST_TEST_DOCKER_ARGS = $mockArgumentsPath
    $env:REMOTEASSIST_TEST_DOCKER_EVENTS = $mockEventsPath
    $env:REMOTEASSIST_TEST_DEPLOYMENT_ENV = $defaultEnvPath
    $env:REMOTEASSIST_TEST_DOCKER_SECRET_MARKER = $postgresPassword
    $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "DEFAULT_OUTPUT_TEST"
    $env:REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE = Join-Path $fixtureDirectory "default-output-archive.dump"
    foreach ($name in @($defaultEnvironment | ForEach-Object { ($_ -split "=", 2)[0] })) {
      Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
    }

    $resolvedDefaultLocalRoot = [System.IO.Path]::GetFullPath($defaultLocalRoot)
    $archivePattern = "^" + [regex]::Escape($resolvedDefaultLocalRoot) + '\\remoteassist-backup-\d{8}T\d{9}Z-[0-9a-f]{32}\.dump$'
    $backupPaths = [System.Collections.Generic.List[string]]::new()
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
      [System.IO.File]::WriteAllText($mockArgumentsPath, "", [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
      $output = @(& $defaultBackupScript *>&1)
      $exitCode = $LASTEXITCODE
      if ($exitCode -ne 0) { throw "Default-output backup attempt $($attempt + 1) failed (exit $exitCode)." }

      $writtenMessages = @($output | ForEach-Object { [string]$_ } | Where-Object { $_ -match '^PostgreSQL backup written to ' })
      if ($writtenMessages.Count -ne 1) { throw "Default-output backup attempt $($attempt + 1) did not report exactly one output path." }
      $checksumMessages = @($output | ForEach-Object { [string]$_ } | Where-Object { $_ -match '^SHA-256: [0-9a-f]{64} \(integrity check only; this does not prove the backup''s source is trusted\)\.$' })
      if ($checksumMessages.Count -ne 1) { throw "Default-output backup attempt $($attempt + 1) did not report exactly one SHA-256 integrity value." }
      $reportedChecksum = [regex]::Match($checksumMessages[0], '^SHA-256: ([0-9a-f]{64}) ').Groups[1].Value
      $reportedPath = $writtenMessages[0].Substring("PostgreSQL backup written to ".Length)
      $archivePath = [System.IO.Path]::GetFullPath($reportedPath)
      $defaultBackupArtifacts.Add($archivePath)
      if ($reportedPath -cne $archivePath -or $archivePath -notmatch $archivePattern) {
        throw "Default-output backup path did not match the expected .local timestamp-and-random format: $reportedPath"
      }
      $backupPaths.Add($archivePath)

      $checksumPath = "$archivePath.sha256"
      $lockPath = Join-Path $resolvedDefaultLocalRoot ".$(Split-Path -Leaf $archivePath).lock"
      $defaultBackupArtifacts.Add($checksumPath)
      $defaultBackupArtifacts.Add($lockPath)
      if (!(Test-PostgreSqlCustomArchive $archivePath) -or
          !(Test-Path -LiteralPath $checksumPath -PathType Leaf) -or
          !(Test-Path -LiteralPath $lockPath -PathType Leaf) -or
          (Get-Item -LiteralPath $lockPath).Length -ne 0) {
        throw "Default-output backup attempt $($attempt + 1) did not leave a valid archive, SHA-256 sidecar, and empty lock marker."
      }
      $expectedChecksum = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ([System.IO.File]::ReadAllText($checksumPath) -cne "$expectedChecksum`n") {
        throw "Default-output backup attempt $($attempt + 1) wrote an invalid SHA-256 sidecar."
      }
      if ($reportedChecksum -cne $expectedChecksum) {
        throw "Default-output backup attempt $($attempt + 1) reported a SHA-256 value that does not match the published archive and sidecar."
      }
      Assert-NoProcessSecrets -CommandLines (Get-Content -LiteralPath $mockArgumentsPath) -Secrets @($postgresPassword, $migrationPassword, $signalingPassword)
    }

    if ($backupPaths[0] -ceq $backupPaths[1]) { throw "A second default backup reused and overwrote the first snapshot path." }
    $firstChecksumPath = "$($backupPaths[0]).sha256"
    $firstExpectedChecksum = (Get-FileHash -LiteralPath $backupPaths[0] -Algorithm SHA256).Hash.ToLowerInvariant()
    if (!(Test-PostgreSqlCustomArchive $backupPaths[0]) -or
        !(Test-Path -LiteralPath $firstChecksumPath -PathType Leaf) -or
        [System.IO.File]::ReadAllText($firstChecksumPath) -cne "$firstExpectedChecksum`n") {
      throw "The first default backup snapshot or its matching SHA-256 sidecar was not preserved after the second backup."
    }
    Write-Host "PASS consecutive default backups use distinct timestamped .local snapshots with matching sidecars and lock markers"

    $firstArchiveContents = [System.IO.File]::ReadAllBytes($backupPaths[0])
    $firstSidecarContents = [System.IO.File]::ReadAllText($firstChecksumPath)
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup-failure"
    $failedBackupOutput = @()
    $failedBackupMessage = $null
    try {
      $failedBackupOutput = @(& $defaultBackupScript -Output $backupPaths[0] *>&1 | ForEach-Object { [string]$_ })
    } catch {
      $failedBackupMessage = $_.Exception.Message
    }
    if ($null -eq $failedBackupMessage -or $failedBackupMessage -notmatch "backup failed with exit code 9") {
      throw "Failed default-output backup did not report the mocked pg_dump error. Output=$($failedBackupOutput -join "`n")"
    }
    if (@($failedBackupOutput | Where-Object { $_ -match '^PostgreSQL backup written to ' -or $_ -match '^SHA-256: ' }).Count -ne 0) {
      throw "Failed default-output backup reported a success path or SHA-256 value. Output=$($failedBackupOutput -join "`n")"
    }
    if ([Convert]::ToBase64String($firstArchiveContents) -cne [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($backupPaths[0])) -or
        [System.IO.File]::ReadAllText($firstChecksumPath) -cne $firstSidecarContents) {
      throw "Failed default-output backup changed the previously published archive or sidecar."
    }
    Write-Host "PASS failed pg_dump reports no success path or SHA-256 and preserves the published archive and sidecar"
  } finally {
    foreach ($artifactPath in $defaultBackupArtifacts) {
      $resolvedArtifact = [System.IO.Path]::GetFullPath($artifactPath)
      $allowedOutputPrefix = [System.IO.Path]::GetFullPath($defaultLocalRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
      if (!$resolvedArtifact.StartsWith($allowedOutputPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove a default-backup artifact outside its isolated project .local directory: $resolvedArtifact"
      }
      if (Test-Path -LiteralPath $resolvedArtifact -PathType Leaf) {
        Remove-Item -LiteralPath $resolvedArtifact -Force
      }
    }
    $env:PATH = $previousPath
    foreach ($name in $previousEnvironment.Keys) {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
    $resolvedFixture = (Resolve-Path -LiteralPath $fixtureDirectory).Path
    $resolvedProjectLocalRoot = (Resolve-Path -LiteralPath (Join-Path $projectRoot ".local")).Path
    $allowedFixturePrefix = $resolvedProjectLocalRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    if (!$resolvedFixture.StartsWith($allowedFixturePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "PostgreSQL test fixture escaped the ignored project-local directory: $resolvedFixture"
    }
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
  }
  return
}

if ($LatestBackupRestoreOnly -or $ExpectedSha256Only) {
  $ownsFixture = $true
  $latestProjectRoot = Join-Path $fixtureDirectory "latest-restore-project"
  $latestScripts = Join-Path $latestProjectRoot "scripts"
  $latestDeploy = Join-Path $latestProjectRoot "deploy"
  $latestBackupDirectory = Join-Path $latestProjectRoot ".local"
  $latestRestoreScript = Join-Path $latestScripts "restore-postgres.ps1"
  $latestEnvPath = Join-Path $latestDeploy ".env"
  $mockSource = Join-Path $mockRoot "main.go"
  $mockExecutable = Join-Path $mockRoot "docker.exe"
  $mockArgumentsPath = Join-Path $mockRoot "docker-args.log"
  $mockEventsPath = Join-Path $mockRoot "docker-events.jsonl"
  $restoreLockCheckScript = Join-Path $mockRoot "assert-restore-lock.ps1"
  $restoreLockProbeShell = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq "Core") { "pwsh.exe" } else { "powershell.exe" })
  $restoreSentinel = [Guid]::NewGuid().ToString("N")
  $postgresPassword = "test-postgres-$restoreSentinel"
  $migrationPassword = "test-migration-$restoreSentinel"
  $signalingPassword = "test-signaling-$restoreSentinel"
  $settings = @(
    "POSTGRES_USER=remoteassist_admin",
    "POSTGRES_DB=remoteassist",
    "POSTGRES_PASSWORD=$postgresPassword",
    "MIGRATION_DB_USER=remoteassist_migrator",
    "MIGRATION_DB_PASSWORD=$migrationPassword",
    "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist?sslmode=disable",
    "SIGNALING_DB_USER=remoteassist_app",
    "SIGNALING_DB_PASSWORD=$signalingPassword",
    "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist?sslmode=disable"
  )
  $go = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $previousPath = $env:PATH
  $environmentNames = @(
    "REMOTEASSIST_TEST_DOCKER_MODE", "REMOTEASSIST_TEST_DOCKER_ARGS", "REMOTEASSIST_TEST_DOCKER_EVENTS",
    "REMOTEASSIST_TEST_DEPLOYMENT_ENV", "REMOTEASSIST_TEST_DOCKER_SECRET_MARKER",
    "REMOTEASSIST_TEST_RESTORE_LOCK_PATH", "REMOTEASSIST_TEST_RESTORE_LOCK_CHECK_SCRIPT", "REMOTEASSIST_TEST_POWERSHELL"
  ) + @($settings | ForEach-Object { ($_ -split "=", 2)[0] })
  $previousEnvironment = @{}
  foreach ($name in $environmentNames) {
    $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
  }

  try {
    if (!$go) { throw "Go is required for the isolated Docker CLI mock check." }
    New-Item -ItemType Directory -Force -Path $latestScripts, $latestDeploy, $latestBackupDirectory, $mockRoot | Out-Null
    if (!(Test-Path -LiteralPath $restoreLockProbeShell -PathType Leaf)) { throw "PowerShell executable for restore lock fixture was not found." }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "restore-postgres.ps1") -Destination $latestRestoreScript
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "postgres-maintenance.ps1") -Destination $latestScripts
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy\docker-compose.yml") -Destination (Join-Path $latestDeploy "docker-compose.yml")
    [System.IO.File]::WriteAllLines($latestEnvPath, $settings, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockSource, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($restoreLockCheckScript, @'
param([Parameter(Mandatory=$true)][string]$LockPath)
try {
  $stream = [System.IO.File]::Open($LockPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  $stream.Dispose()
  [Console]::Out.Write("OPENED")
  exit 1
} catch [System.IO.FileNotFoundException] {
  [Console]::Out.Write("MISSING")
  exit 2
} catch [System.IO.IOException] {
  [Console]::Out.Write("LOCKED")
  exit 0
} catch {
  [Console]::Error.Write($_.Exception.GetType().FullName)
  exit 2
}
'@, [System.Text.UTF8Encoding]::new($false))
    Push-Location $mockRoot
    try {
      & $go.Source build -trimpath -o $mockExecutable $mockSource
      if ($LASTEXITCODE -ne 0) { throw "Docker CLI mock failed to build (exit $LASTEXITCODE)." }
    } finally {
      Pop-Location
    }

    $env:PATH = "$mockRoot;$previousPath"
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore"
    $env:REMOTEASSIST_TEST_DOCKER_ARGS = $mockArgumentsPath
    $env:REMOTEASSIST_TEST_DOCKER_EVENTS = $mockEventsPath
    $env:REMOTEASSIST_TEST_DEPLOYMENT_ENV = $latestEnvPath
    $env:REMOTEASSIST_TEST_DOCKER_SECRET_MARKER = $postgresPassword
    $env:REMOTEASSIST_TEST_RESTORE_LOCK_CHECK_SCRIPT = $restoreLockCheckScript
    $env:REMOTEASSIST_TEST_POWERSHELL = $restoreLockProbeShell
    foreach ($name in @($settings | ForEach-Object { ($_ -split "=", 2)[0] })) {
      Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
    }

    function Clear-LatestRestoreDockerLogs {
      [System.IO.File]::WriteAllText($mockArgumentsPath, "", [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    }
    function Assert-LatestRestoreDidNotStart([string]$CaseName) {
      foreach ($event in @(Read-DockerMockEvents $mockEventsPath)) {
        $arguments = @($event.args | ForEach-Object { [string]$_ })
        if ($arguments[0] -ceq "cp" -or $arguments[0] -ceq "exec") {
          throw "$CaseName reached a Docker restore copy or PostgreSQL exec operation."
        }
      }
    }

    Clear-LatestRestoreDockerLogs
    Assert-ThrowsContaining { & $latestRestoreScript -Latest } "No timestamped PostgreSQL backup was found"
    if ((Test-Path -LiteralPath $mockArgumentsPath) -and (Get-Item -LiteralPath $mockArgumentsPath).Length -ne 0) {
      throw "Latest restore invoked Docker before reporting that no matching archive exists."
    }
    Write-Host "PASS -Latest reports no matching archive before invoking Docker"

    Clear-LatestRestoreDockerLogs
    Assert-ThrowsContaining { & $latestRestoreScript -BackupDirectory $latestBackupDirectory } "only with -Latest"
    if ((Test-Path -LiteralPath $mockArgumentsPath) -and (Get-Item -LiteralPath $mockArgumentsPath).Length -ne 0) {
      throw "-BackupDirectory without -Latest invoked Docker before rejection."
    }
    Write-Host "PASS -BackupDirectory requires -Latest and is rejected before Docker"

    $missingBackupDirectory = Join-Path $latestProjectRoot "missing-backup-volume"
    Clear-LatestRestoreDockerLogs
    Assert-ThrowsContaining { & $latestRestoreScript -Latest -BackupDirectory $missingBackupDirectory } "does not exist or is not a directory"
    if ((Test-Path -LiteralPath $mockArgumentsPath) -and (Get-Item -LiteralPath $mockArgumentsPath).Length -ne 0) {
      throw "-Latest invoked Docker for a missing custom backup directory."
    }
    Write-Host "PASS -Latest rejects a missing custom backup directory before Docker"

    $legacyInput = Join-Path $fixtureDirectory "explicit-input.dump"
    [System.IO.File]::WriteAllBytes($legacyInput, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x01,0x02,0x03))
    Clear-LatestRestoreDockerLogs
    Assert-ThrowsContaining { & $latestRestoreScript -Latest -Input $legacyInput } "Specify either -Latest or -Input, not both"
    if ((Test-Path -LiteralPath $mockArgumentsPath) -and (Get-Item -LiteralPath $mockArgumentsPath).Length -ne 0) {
      throw "Conflicting -Latest and -Input parameters invoked Docker before rejection."
    }
    Write-Host "PASS -Latest and explicit -Input conflict is rejected before Docker"

    Clear-LatestRestoreDockerLogs
    Assert-ThrowsContaining { & $latestRestoreScript -Latest -Input $legacyInput -BackupDirectory $latestBackupDirectory } "Specify either -Latest or -Input, not both"
    if ((Test-Path -LiteralPath $mockArgumentsPath) -and (Get-Item -LiteralPath $mockArgumentsPath).Length -ne 0) {
      throw "Conflicting -Latest, -Input, and -BackupDirectory parameters invoked Docker before rejection."
    }
    Write-Host "PASS -Latest, -Input, and -BackupDirectory conflict is rejected before Docker"

    $olderArchive = Join-Path $latestBackupDirectory "remoteassist-backup-20261208T010203004Z-11111111111111111111111111111111.dump"
    $newestArchive = Join-Path $latestBackupDirectory "remoteassist-backup-20261209T010203004Z-22222222222222222222222222222222.dump"
    $newestSidecar = "$newestArchive.sha256"
    $nonmatchingArchive = Join-Path $latestBackupDirectory "remoteassist-backup-20261210T010203004Z-not-a-uuid.dump"
    [System.IO.File]::WriteAllBytes($olderArchive, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x01,0x02,0x03))
    [System.IO.File]::WriteAllBytes($newestArchive, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x04,0x05,0x06))
    [System.IO.File]::WriteAllBytes($nonmatchingArchive, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x07,0x08,0x09))
    foreach ($archivePath in @($olderArchive, $newestArchive)) {
      $checksum = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
      [System.IO.File]::WriteAllText("$archivePath.sha256", "$checksum`n", [System.Text.UTF8Encoding]::new($false))
    }

    if ($ExpectedSha256Only) {
      function Assert-ExpectedShaFailure([string]$CaseName, [string]$ExpectedFingerprint, [string]$ExpectedMessage) {
        Clear-LatestRestoreDockerLogs
        $failureTranscript = $null
        try {
          $null = & $latestRestoreScript -Input $newestArchive -DatabaseName "remoteassist_restore-v2" `
            -ExpectedSha256 $ExpectedFingerprint -ValidateOnly *>&1
        } catch {
          $failureTranscript = $_.ToString()
        }
        if ($null -eq $failureTranscript -or $failureTranscript -notlike "*$ExpectedMessage*") {
          throw "$CaseName did not return its fixed rejection message."
        }
        foreach ($sensitiveValue in @($ExpectedFingerprint, $newestArchive, $postgresPassword, $migrationPassword, $signalingPassword)) {
          if ($failureTranscript.Contains($sensitiveValue)) { throw "$CaseName exposed a fingerprint, archive path, or deployment secret." }
        }
        $events = @(Read-DockerMockEvents $mockEventsPath)
        $sideEffectEvents = @($events | Where-Object {
          $arguments = @($_.args | ForEach-Object { [string]$_ })
          $command = $arguments -join "`n"
          ($arguments.Count -gt 0 -and $arguments[0] -ceq "cp") -or
          $command.Contains("pg_restore") -or $command.Contains("exec psql") -or
          $command.Contains("10-remoteassist-roles.sh") -or $command.Contains("RESTORE_EMPTY_QUERY=") -or
          $command.Contains("--single-transaction")
        })
        if ($sideEffectEvents.Count -ne 0) { throw "$CaseName reached Docker archive copy, pg_restore, or database operations." }
        if ($CaseName -ceq "malformed trusted fingerprint" -and $events.Count -ne 0) {
          throw "$CaseName invoked Docker before rejecting the invalid fingerprint format."
        }
        Write-Host "PASS $CaseName rejects locally before archive copy/database operations without leaking diagnostics"
      }

      $trustedHash = (Get-FileHash -LiteralPath $newestArchive -Algorithm SHA256).Hash
      if ($trustedHash -match '\A0{64}\z') { throw "Synthetic archive unexpectedly produced the fixed mismatch fingerprint." }

      Clear-LatestRestoreDockerLogs
      $restoreLockPath = Join-Path $latestBackupDirectory ".$(Split-Path -Leaf $newestArchive).lock"
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $restoreLockPath
      $global:LASTEXITCODE = 0
      $matchingOutput = @(& $latestRestoreScript -Input $newestArchive -DatabaseName "remoteassist_restore-v2" `
        -ExpectedSha256 $trustedHash.ToUpperInvariant() -ValidateOnly *>&1 | ForEach-Object { [string]$_ })
      if ($LASTEXITCODE -ne 0 -or ($matchingOutput -join "`n") -notmatch '(?i)(readab|validat)') {
        throw "Matching trusted fingerprint did not reach the existing read-only archive validation path."
      }
      $matchingEvents = @(Read-DockerMockEvents $mockEventsPath)
      $matchingCopies = @($matchingEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      $matchingArchiveChecks = @($matchingEvents | Where-Object {
        ($_.args -join "`n").Contains('pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null "$RESTORE_FILE"')
      })
      $matchingDatabaseWrites = @($matchingEvents | Where-Object {
        $command = $_.args -join "`n"
        $command.Contains("RESTORE_EMPTY_QUERY=") -or $command.Contains("exec psql") -or
        $command.Contains("10-remoteassist-roles.sh") -or $command.Contains("pg_restore --no-") -or
        $command.Contains("--single-transaction")
      })
      if ($matchingCopies.Count -ne 1 -or [string]$matchingCopies[0].args[1] -cne [System.IO.Path]::GetFullPath($newestArchive) -or
          $matchingArchiveChecks.Count -ne 1 -or $matchingDatabaseWrites.Count -ne 0) {
        throw "Matching trusted fingerprint did not perform exactly one archive copy and pg_restore list validation without database writes."
      }
      $matchingTranscript = $matchingOutput -join "`n"
      if ($matchingTranscript.Contains($postgresPassword) -or $matchingTranscript.Contains($migrationPassword) -or
          $matchingTranscript.Contains($signalingPassword) -or $matchingTranscript.Contains($trustedHash)) {
        throw "Successful trusted fingerprint output exposed a fingerprint or deployment secret."
      }
      Write-Host "PASS matching trusted fingerprint reaches one read-only pg_restore archive validation"

      Assert-ExpectedShaFailure "malformed trusted fingerprint" "not-a-sha256" "Expected SHA-256 fingerprint must contain exactly 64 hexadecimal characters."
      Assert-ExpectedShaFailure "mismatching trusted fingerprint" ("0" * 64) "Backup archive does not match the supplied SHA-256 fingerprint."

      $legacyExpectedInput = Join-Path $fixtureDirectory "legacy-no-sidecar.dump"
      [System.IO.File]::WriteAllBytes($legacyExpectedInput, [System.IO.File]::ReadAllBytes($newestArchive))
      Clear-LatestRestoreDockerLogs
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = Join-Path $fixtureDirectory ".legacy-no-sidecar.dump.lock"
      $global:LASTEXITCODE = 0
      $legacyOutput = @(& $latestRestoreScript -Input $legacyExpectedInput -DatabaseName "remoteassist_restore-v2" -ValidateOnly *>&1 | ForEach-Object { [string]$_ })
      if ($LASTEXITCODE -ne 0 -or ($legacyOutput -join "`n") -notmatch '(?i)(readab|validat)') {
        throw "Existing restore without -ExpectedSha256 no longer accepts a legacy archive without a sidecar."
      }
      $legacyEvents = @(Read-DockerMockEvents $mockEventsPath)
      $legacyCopies = @($legacyEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      $legacyArchiveChecks = @($legacyEvents | Where-Object {
        ($_.args -join "`n").Contains('pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null "$RESTORE_FILE"')
      })
      if ($legacyCopies.Count -ne 1 -or $legacyArchiveChecks.Count -ne 1) {
        throw "Legacy restore without an expected fingerprint did not preserve its existing ValidateOnly path."
      }
      Write-Host "PASS omitting -ExpectedSha256 retains legacy no-sidecar ValidateOnly compatibility"
      return
    }

    $customBackupDirectory = Join-Path $latestProjectRoot "operator backup volume"
    $customBackupSubdirectory = Join-Path $customBackupDirectory "nested"
    New-Item -ItemType Directory -Force -Path $customBackupSubdirectory | Out-Null
    $customOlderArchive = Join-Path $customBackupDirectory "remoteassist-backup-20261208T010203004Z-33333333333333333333333333333333.dump"
    $customNewestArchive = Join-Path $customBackupDirectory "remoteassist-backup-20261209T010203004Z-44444444444444444444444444444444.dump"
    $nestedNewerArchive = Join-Path $customBackupSubdirectory "remoteassist-backup-20261210T010203004Z-55555555555555555555555555555555.dump"
    [System.IO.File]::WriteAllBytes($customOlderArchive, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x11,0x12,0x13))
    [System.IO.File]::WriteAllBytes($customNewestArchive, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x14,0x15,0x16))
    [System.IO.File]::WriteAllBytes($nestedNewerArchive, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x17,0x18,0x19))
    foreach ($archivePath in @($customOlderArchive, $customNewestArchive, $nestedNewerArchive)) {
      $checksum = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
      [System.IO.File]::WriteAllText("$archivePath.sha256", "$checksum`n", [System.Text.UTF8Encoding]::new($false))
    }

    if ($PSVersionTable.PSVersion.Major -ge 6) {
      Clear-LatestRestoreDockerLogs
      $restoreLockPath = Join-Path $latestBackupDirectory ".$([System.IO.Path]::GetFileName($newestArchive)).lock"
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $restoreLockPath
      $restoreOutput = @(& $latestRestoreScript -Latest -DatabaseName "remoteassist_restore-v2" *>&1 | ForEach-Object { [string]$_ })
      if ($LASTEXITCODE -ne 0) { throw "Latest restore did not complete through the isolated mock (exit $LASTEXITCODE)." }
      if (($restoreOutput -join "`n") -notmatch [regex]::Escape("restored from $newestArchive")) {
        throw "Latest restore did not report the timestamp-newest archive path."
      }
      $restoreEvents = @(Read-DockerMockEvents $mockEventsPath)
      $copyEvents = @($restoreEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      if ($copyEvents.Count -ne 1 -or [string]$copyEvents[0].args[1] -cne [System.IO.Path]::GetFullPath($newestArchive)) {
        throw "Latest restore did not copy the timestamp-newest archive into PostgreSQL."
      }
      Write-Host "PASS -Latest restores and reports the newest matching timestamped archive"

      Clear-LatestRestoreDockerLogs
      $customRestoreLockPath = Join-Path $customBackupDirectory ".$([System.IO.Path]::GetFileName($customNewestArchive)).lock"
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $customRestoreLockPath
      $customRestoreOutput = @(& $latestRestoreScript -Latest -BackupDirectory $customBackupDirectory -DatabaseName "remoteassist_restore-v2" *>&1 | ForEach-Object { [string]$_ })
      if ($LASTEXITCODE -ne 0) { throw "Custom-directory -Latest restore failed through the isolated mock (exit $LASTEXITCODE)." }
      if (($customRestoreOutput -join "`n") -notmatch [regex]::Escape("restored from $customNewestArchive")) {
        throw "Custom-directory -Latest did not report the newest top-level archive."
      }
      $customRestoreEvents = @(Read-DockerMockEvents $mockEventsPath)
      $customCopyEvents = @($customRestoreEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      if ($customCopyEvents.Count -ne 1 -or [string]$customCopyEvents[0].args[1] -cne [System.IO.Path]::GetFullPath($customNewestArchive)) {
        throw "Custom-directory -Latest did not copy the newest matching top-level archive; it may have recursed into a subdirectory."
      }
      Write-Host "PASS -Latest -BackupDirectory selects the newest top-level timestamp archive and validates its SHA-256 sidecar"

      $customNewestSidecar = "$customNewestArchive.sha256"
      foreach ($sidecarCase in @(
        @{ Name = "missing"; Remove = $true; Expected = "requires a SHA-256 sidecar" },
        @{ Name = "mismatching"; Remove = $false; Expected = "Backup archive SHA-256 does not match its sidecar" }
      )) {
        $validChecksum = (Get-FileHash -LiteralPath $customNewestArchive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($sidecarCase.Remove) {
          Remove-Item -LiteralPath $customNewestSidecar -Force
        } else {
          [System.IO.File]::WriteAllText($customNewestSidecar, ("0" * 64) + "`n", [System.Text.UTF8Encoding]::new($false))
        }
        Clear-LatestRestoreDockerLogs
        Assert-ThrowsContaining { & $latestRestoreScript -Latest -BackupDirectory $customBackupDirectory -DatabaseName "remoteassist_restore-v2" } $sidecarCase.Expected
        Assert-LatestRestoreDidNotStart "Custom-directory -Latest with a $($sidecarCase.Name) SHA-256 sidecar"
        [System.IO.File]::WriteAllText($customNewestSidecar, "$validChecksum`n", [System.Text.UTF8Encoding]::new($false))
        Write-Host "PASS custom-directory -Latest rejects a $($sidecarCase.Name) sidecar before Docker restore copy or execution"
      }

      $notDirectoryPath = Join-Path $latestProjectRoot "backup-directory-is-a-file"
      [System.IO.File]::WriteAllText($notDirectoryPath, "synthetic", [System.Text.UTF8Encoding]::new($false))
      Clear-LatestRestoreDockerLogs
      Assert-ThrowsContaining { & $latestRestoreScript -Latest -BackupDirectory $notDirectoryPath } "does not exist or is not a directory"
      if ((Test-Path -LiteralPath $mockArgumentsPath) -and (Get-Item -LiteralPath $mockArgumentsPath).Length -ne 0) {
        throw "-Latest invoked Docker when the custom backup directory path was a file."
      }
      Write-Host "PASS -Latest rejects a file supplied as -BackupDirectory before Docker"

      $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-validate-only-signaling-active"
      Clear-LatestRestoreDockerLogs
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $restoreLockPath
      $validateOnlyOutput = @(& $latestRestoreScript -Latest -ValidateOnly *>&1 | ForEach-Object { [string]$_ })
      if ($LASTEXITCODE -ne 0) { throw "Latest validate-only check did not complete through the isolated mock (exit $LASTEXITCODE)." }
      $validateOnlyTranscript = $validateOnlyOutput -join "`n"
      if ($validateOnlyTranscript -notmatch "(?i)(validat|readab)") {
        throw "Latest validate-only check did not report that the archive is readable: $validateOnlyTranscript"
      }
      if ($validateOnlyTranscript -notmatch "(?i)(no database changes were made|database.*(?:unchanged|no changes)|read.only)") {
        throw "Latest validate-only check did not report that the database was left unchanged: $validateOnlyTranscript"
      }
      $validateOnlyEvents = @(Read-DockerMockEvents $mockEventsPath)
      $validateCopyEvents = @($validateOnlyEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      if ($validateCopyEvents.Count -ne 1 -or [string]$validateCopyEvents[0].args[1] -cne [System.IO.Path]::GetFullPath($newestArchive)) {
        throw "Latest validate-only check did not copy the selected synthetic archive into PostgreSQL."
      }
      $archiveValidationEvents = @($validateOnlyEvents | Where-Object {
        ($_.args -join "`n").Contains('pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null "$RESTORE_FILE"')
      })
      if ($archiveValidationEvents.Count -ne 1) {
        throw "Latest validate-only check did not run exactly one container-side pg_restore archive validation."
      }
      $databaseMutationEvents = @($validateOnlyEvents | Where-Object {
        $command = $_.args -join "`n"
        $command.Contains("RESTORE_EMPTY_QUERY=") -or
          $command.Contains("exec psql") -or
          $command.Contains("10-remoteassist-roles.sh") -or
          $command.Contains("pg_restore --no-") -or
          $command.Contains("--single-transaction") -or
          $command.Contains("--dbname=`"`$RESTORE_DATABASE`"")
      })
      if ($databaseMutationEvents.Count -ne 0) {
        throw "Latest validate-only check queried or modified the target database."
      }
      $temporaryCleanupEvents = @($validateOnlyEvents | Where-Object {
        ($_.args -join "`n").Contains('rm -f "$RESTORE_FILE"')
      })
      if ($temporaryCleanupEvents.Count -ne 1) {
        throw "Latest validate-only check did not clean up its single temporary container archive."
      }
      $signalingCheckEvents = @($validateOnlyEvents | Where-Object { $_.args -contains "signaling" })
      if ($signalingCheckEvents.Count -eq 0) {
        throw "Latest validate-only check fixture did not exercise a running signaling service."
      }
      Write-Host "PASS -Latest -ValidateOnly checks archive readability with signaling active and no target-database operations"

      $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore"
      $explicitLockPath = Join-Path $fixtureDirectory ".$([System.IO.Path]::GetFileName($legacyInput)).lock"
      if (Test-Path -LiteralPath $explicitLockPath) { throw "Explicit restore fixture unexpectedly already has a lock marker." }
      Clear-LatestRestoreDockerLogs
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $explicitLockPath
      $explicitRestoreOutput = @(& $latestRestoreScript -Input $legacyInput -DatabaseName "remoteassist_restore-v2" *>&1 | ForEach-Object { [string]$_ })
      if ($LASTEXITCODE -ne 0) { throw "Explicit restore did not complete through the isolated mock (exit $LASTEXITCODE)." }
      if (!(Test-Path -LiteralPath $explicitLockPath -PathType Leaf) -or (Get-Item -LiteralPath $explicitLockPath).Length -ne 0) {
        throw "Explicit restore did not create its empty archive lock marker."
      }
      $explicitRestoreEvents = @(Read-DockerMockEvents $mockEventsPath)
      Assert-RestoreReachedPostgreSql $explicitRestoreEvents "Explicit restore without a preexisting lock marker"
      $explicitCopyEvents = @($explicitRestoreEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      if ($explicitCopyEvents.Count -ne 1 -or [string]$explicitCopyEvents[0].args[1] -cne [System.IO.Path]::GetFullPath($legacyInput)) {
        throw "Explicit restore did not copy its selected input archive into PostgreSQL."
      }
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $restoreLockPath
      Write-Host "PASS explicit restore creates and holds its initially absent archive lock during Docker copy"

      $explicitChecksumPath = "$legacyInput.sha256"
      if (Test-Path -LiteralPath $explicitChecksumPath) { Remove-Item -LiteralPath $explicitChecksumPath -Force }
      Clear-LatestRestoreDockerLogs
      Assert-ThrowsContaining {
        & $latestRestoreScript -Input $legacyInput -DatabaseName "remoteassist_restore-v2" -RequireChecksum
      } "requires a SHA-256 sidecar"
      Assert-LatestRestoreDidNotStart "Explicit restore with required checksum and missing sidecar"
      Write-Host "PASS explicit -RequireChecksum rejects a missing sidecar before Docker restore copy or execution"

      [System.IO.File]::WriteAllText($explicitChecksumPath, ("0" * 64) + "`n", [System.Text.UTF8Encoding]::new($false))
      Clear-LatestRestoreDockerLogs
      Assert-ThrowsContaining {
        & $latestRestoreScript -Input $legacyInput -DatabaseName "remoteassist_restore-v2" -RequireChecksum
      } "does not match its sidecar"
      Assert-LatestRestoreDidNotStart "Explicit restore with required checksum and mismatching sidecar"
      Write-Host "PASS explicit -RequireChecksum rejects a mismatching sidecar before Docker restore copy or execution"

      $explicitChecksum = (Get-FileHash -LiteralPath $legacyInput -Algorithm SHA256).Hash.ToLowerInvariant()
      [System.IO.File]::WriteAllText($explicitChecksumPath, "$explicitChecksum`n", [System.Text.UTF8Encoding]::new($false))
      Clear-LatestRestoreDockerLogs
      $env:REMOTEASSIST_TEST_RESTORE_LOCK_PATH = $explicitLockPath
      & $latestRestoreScript -Input $legacyInput -DatabaseName "remoteassist_restore-v2" -RequireChecksum
      if ($LASTEXITCODE -ne 0) { throw "Explicit restore rejected a matching sidecar when -RequireChecksum was enabled (exit $LASTEXITCODE)." }
      $strictExplicitRestoreEvents = @(Read-DockerMockEvents $mockEventsPath)
      Assert-RestoreReachedPostgreSql $strictExplicitRestoreEvents "Explicit restore with required matching checksum"
      $strictExplicitCopyEvents = @($strictExplicitRestoreEvents | Where-Object { $_.args.Count -gt 0 -and [string]$_.args[0] -ceq "cp" })
      if ($strictExplicitCopyEvents.Count -ne 1 -or [string]$strictExplicitCopyEvents[0].args[1] -cne [System.IO.Path]::GetFullPath($legacyInput)) {
        throw "Explicit restore with -RequireChecksum did not copy its matching verified archive into PostgreSQL."
      }
      Write-Host "PASS explicit -RequireChecksum permits a matching sidecar and reaches the existing restore flow"
    } else {
      Write-Host "SKIP successful Docker restore flow: existing maintenance JSON parser uses ConvertFrom-Json -NoEnumerate (PowerShell 6+); latest selection/fail-fast cases still run"
    }

    $restoreLockPath = Join-Path $latestBackupDirectory ".$([System.IO.Path]::GetFileName($newestArchive)).lock"
    if (!(Test-Path -LiteralPath $restoreLockPath -PathType Leaf)) {
      [System.IO.File]::WriteAllBytes($restoreLockPath, [byte[]]@())
    }
    $archiveHashBeforeLockRejection = (Get-FileHash -LiteralPath $newestArchive -Algorithm SHA256).Hash
    $sidecarBeforeLockRejection = [System.IO.File]::ReadAllText($newestSidecar)
    $heldRestoreLock = [System.IO.File]::Open($restoreLockPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    try {
      Clear-LatestRestoreDockerLogs
      Assert-ThrowsContaining { & $latestRestoreScript -Latest } "Backup archive is locked or its lock marker could not be opened."
      Assert-LatestRestoreDidNotStart "Latest restore with an externally-held archive lock"
      if (!(Test-Path -LiteralPath $newestArchive -PathType Leaf) -or
          !(Test-Path -LiteralPath $newestSidecar -PathType Leaf) -or
          (Get-FileHash -LiteralPath $newestArchive -Algorithm SHA256).Hash -cne $archiveHashBeforeLockRejection -or
          [System.IO.File]::ReadAllText($newestSidecar) -cne $sidecarBeforeLockRejection) {
        throw "Latest restore changed or removed the archive or checksum sidecar after rejecting a held lock."
      }
    } finally {
      $heldRestoreLock.Dispose()
    }
    Write-Host "PASS latest restore fails closed on a held archive lock without Docker restore operations or artifact changes"

    foreach ($sidecarCase in @(
      @{ Name = "missing SHA-256 sidecar"; Remove = $true; Expected = "requires a SHA-256 sidecar" },
      @{ Name = "mismatching SHA-256 sidecar"; Remove = $false; Expected = "Backup archive SHA-256 does not match its sidecar" }
    )) {
      $validChecksum = (Get-FileHash -LiteralPath $newestArchive -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($sidecarCase.Remove) {
        Remove-Item -LiteralPath $newestSidecar -Force
      } else {
        [System.IO.File]::WriteAllText($newestSidecar, ("0" * 64) + "`n", [System.Text.UTF8Encoding]::new($false))
      }
      Clear-LatestRestoreDockerLogs
      Assert-ThrowsContaining { & $latestRestoreScript -Latest } $sidecarCase.Expected
      Assert-LatestRestoreDidNotStart "Latest restore with $($sidecarCase.Name)"
      [System.IO.File]::WriteAllText($newestSidecar, "$validChecksum`n", [System.Text.UTF8Encoding]::new($false))
      Write-Host "PASS latest restore rejects a $($sidecarCase.Name) before Docker restore operations"
    }

    Assert-NoProcessSecrets -CommandLines (Get-Content -LiteralPath $mockArgumentsPath) -Secrets @($postgresPassword, $migrationPassword, $signalingPassword)
  } finally {
    $env:PATH = $previousPath
    foreach ($name in $previousEnvironment.Keys) {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
    if ($ownsFixture -and (Test-Path -LiteralPath $fixtureDirectory)) {
      $resolvedFixture = (Resolve-Path -LiteralPath $fixtureDirectory).Path
      $resolvedTemporaryRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
      $allowedFixturePrefix = $resolvedTemporaryRoot + [System.IO.Path]::DirectorySeparatorChar
      if (!$resolvedFixture.StartsWith($allowedFixturePrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
          (Split-Path -Leaf $resolvedFixture) -notmatch '^remoteassist-postgres-maintenance-latest-restore-[0-9a-f]{32}$') {
        throw "Refusing to remove a PostgreSQL test fixture outside its owned temporary directory: $resolvedFixture"
      }
      Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
    }
  }
  return
}

try {
  $validSettings = @(
    "POSTGRES_USER=remoteassist_admin",
    "POSTGRES_DB=remoteassist",
    "POSTGRES_PASSWORD=$postgresPassword",
    "MIGRATION_DB_USER=remoteassist_migrator",
    "MIGRATION_DB_PASSWORD=$migrationPassword",
    "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist?sslmode=disable",
    "SIGNALING_DB_USER=remoteassist_app",
    "SIGNALING_DB_PASSWORD=$signalingPassword",
    "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist?sslmode=disable"
  )
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $validSettings, [System.Text.UTF8Encoding]::new($false))
  $databaseTarget = Get-ComposePostgresTarget $deploymentEnvPath
  if ($databaseTarget.DatabaseName -cne "remoteassist" -or $databaseTarget.UserName -cne "remoteassist_app" -or $databaseTarget.BootstrapUserName -cne "remoteassist_admin") {
    throw "PostgreSQL maintenance did not select the configured Compose database and role."
  }
  Write-Host "PASS DATABASE_URL selects the matching Compose PostgreSQL target"

  foreach ($query in @(
    "dbname=zz_unexpected_database", "%64bname=zz_unexpected_database",
    "host=zz-unexpected.invalid", "%68ost=zz-unexpected.invalid", "hostaddr=127.0.0.1", "port=6543",
    "user=zz_unexpected_role", "password=zz_test_only_value", "service=unexpected", "servicefile=unexpected",
    "options=-csearch_path%3Dunexpected", "sslmode=disable&sslmode=require", "sslmode=disable&%73slmode=require",
    "connect_timeout=1&connect_timeout=2", "SSLmode=disable", "sslmode", "sslmode=disable;host=unexpected",
    "sslmode=disable&&connect_timeout=2", "sslmode=disable&", "%GG=unexpected"
  )) {
    foreach ($setting in @("DATABASE_URL", "MIGRATION_DATABASE_URL")) {
      $queryOverrideSettings = @($validSettings | ForEach-Object {
        if ($_ -like "$setting=*") { ($_ -split '\?', 2)[0] + "?" + $query } else { $_ }
      })
      [System.IO.File]::WriteAllLines($deploymentEnvPath, $queryOverrideSettings, [System.Text.UTF8Encoding]::new($false))
      Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "$setting query options must be unique supported non-routing settings"
    }
  }
  Write-Host "PASS PostgreSQL query routing, credential overrides and ambiguous options are rejected"

  foreach ($databasePath in @("ignored/../remoteassist", "%2E/remoteassist", "/remoteassist")) {
    foreach ($setting in @("DATABASE_URL", "MIGRATION_DATABASE_URL")) {
      $noncanonicalSettings = @($validSettings | ForEach-Object {
        if ($_ -like "$setting=*") { [regex]::Replace($_, '/remoteassist\?', "/$databasePath`?") } else { $_ }
      })
      [System.IO.File]::WriteAllLines($deploymentEnvPath, $noncanonicalSettings, [System.Text.UTF8Encoding]::new($false))
      Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "$setting must use a canonical PostgreSQL database URL path"
    }
  }
  Write-Host "PASS PostgreSQL paths that disagree with Go URL parsing are rejected"

  $supportedQuery = "sslmode=verify-full&connect_timeout=7&sslcert=%2Ftls%2Fclient.crt&sslkey=%2Ftls%2Fclient.key&sslrootcert=%2Ftls%2Fca.crt&sslinline=false&sslsni=1&application_name=remoteassist+test&fallback_application_name=remoteassist"
  $tlsOptionSettings = @($validSettings | ForEach-Object {
    if ($_ -match '^(DATABASE_URL|MIGRATION_DATABASE_URL)=') { ($_ -split '\?', 2)[0] + "?" + $supportedQuery } else { $_ }
  })
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $tlsOptionSettings, [System.Text.UTF8Encoding]::new($false))
  $tlsOptionTarget = Get-ComposePostgresTarget $deploymentEnvPath
  if ($tlsOptionTarget.DatabaseName -cne "remoteassist") { throw "Supported TLS options changed the maintenance database target." }
  Write-Host "PASS supported PostgreSQL TLS, timeout and application-name options preserve the selected target"

  $settingsWithRecoveryDatabase = @($validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4], "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist_restore-v2?sslmode=disable", $validSettings[6], $validSettings[7], "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist_restore-v2?sslmode=disable")
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $settingsWithRecoveryDatabase, [System.Text.UTF8Encoding]::new($false))
  $recoveryTarget = Get-ComposePostgresTarget $deploymentEnvPath
  if ($recoveryTarget.DatabaseName -cne "remoteassist_restore-v2" -or $recoveryTarget.PostgresDatabase -cne "remoteassist") {
    throw "PostgreSQL maintenance did not allow a separate recovery database on the same Compose service."
  }

  $migrationMismatch = @(
    $validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4],
    "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/another_database?sslmode=disable",
    $validSettings[6], $validSettings[7], $validSettings[8]
  )
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $migrationMismatch, [System.Text.UTF8Encoding]::new($false))
  Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "MIGRATION_DATABASE_URL and DATABASE_URL must target the same PostgreSQL database"

  foreach ($databasePath in @("host%3Devil", "postgresql%3A%2F%2Fevil")) {
    $databaseConnectionString = "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/$databasePath"
    $migrationConnectionStringDatabase = "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/$databasePath"
    $settingsWithConnectionStringDatabase = @($validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4], $migrationConnectionStringDatabase, $validSettings[6], $validSettings[7], $databaseConnectionString)
    [System.IO.File]::WriteAllLines($deploymentEnvPath, $settingsWithConnectionStringDatabase, [System.Text.UTF8Encoding]::new($false))
    Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "PostgreSQL database names must not be libpq connection strings"
  }

  $settingsWithExternalHost = @($validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4], $validSettings[5], $validSettings[6], $validSettings[7], "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@external-postgres:5432/remoteassist")
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $settingsWithExternalHost, [System.Text.UTF8Encoding]::new($false))
  Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "DATABASE_URL must target the PostgreSQL service"

  $settingsWithWrongUser = @($validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4], $validSettings[5], $validSettings[6], $validSettings[7], "DATABASE_URL=postgres://other:$signalingPassword@postgres:5432/remoteassist")
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $settingsWithWrongUser, [System.Text.UTF8Encoding]::new($false))
  Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "DATABASE_URL user must match SIGNALING_DB_USER"

  $settingsWithWrongPassword = @($validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4], $validSettings[5], $validSettings[6], $validSettings[7], "DATABASE_URL=postgres://remoteassist_app:$($signalingPassword)-wrong@postgres:5432/remoteassist")
  [System.IO.File]::WriteAllLines($deploymentEnvPath, $settingsWithWrongPassword, [System.Text.UTF8Encoding]::new($false))
  Assert-ThrowsContaining { Get-ComposePostgresTarget $deploymentEnvPath } "DATABASE_URL credentials must match SIGNALING_DB_USER and SIGNALING_DB_PASSWORD"

  [System.IO.File]::WriteAllLines($deploymentEnvPath, $validSettings, [System.Text.UTF8Encoding]::new($false))
  $validArchive = [byte[]]@(0x50, 0x47, 0x44, 0x4d, 0x50, 0x01, 0x02, 0x03)
  [System.IO.File]::WriteAllBytes($backupPath, $validArchive)
  [System.IO.File]::WriteAllText($badOutputPath, "old-backup", [System.Text.UTF8Encoding]::new($false))
  if (!(Test-PostgreSqlCustomArchive $backupPath)) { throw "Valid custom archive signature was rejected." }

  Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $badOutputPath } "Deployment env file not found"
  if ((Get-Content -LiteralPath $badOutputPath -Raw) -ne "old-backup") { throw "Backup preflight changed the previous output." }

  $replacementPath = Join-Path $fixtureDirectory "new-backup.partial"
  [System.IO.File]::WriteAllText($replacementPath, "verified-backup", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::Move($replacementPath, $badOutputPath, $true)
  if ((Get-Content -LiteralPath $badOutputPath -Raw) -ne "verified-backup") { throw "Atomic backup replacement failed." }

  [System.IO.File]::WriteAllText($badInputPath, "-- PostgreSQL database dump`n\! touch /tmp/restore-command-ran", [System.Text.UTF8Encoding]::new($false))
  if (Test-PostgreSqlCustomArchive $badInputPath) { throw "Plain SQL input with a psql shell escape was accepted as a custom archive." }
  Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $badInputPath } "Deployment env file not found"

  $temporaryHeaderPath = Join-Path $fixtureDirectory "empty.sql"
  [System.IO.File]::WriteAllText($temporaryHeaderPath, "", [System.Text.UTF8Encoding]::new($false))
  Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $temporaryHeaderPath } "Deployment env file not found"

  $go = Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$go) { throw "Go is required for the isolated Docker CLI mock check." }

  $mockSource = Join-Path $mockRoot "main.go"
  $mockExecutable = Join-Path $mockRoot "docker.exe"
  $mockArgumentsPath = Join-Path $mockRoot "docker-args.log"
  $mockEventsPath = Join-Path $mockRoot "docker-events.jsonl"
  New-Item -ItemType Directory -Force -Path $mockRoot | Out-Null
  [System.IO.File]::WriteAllText($mockSource, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))

  $previousPath = $env:PATH
  $previousMode = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_MODE", "Process")
  $previousArgumentsPath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_ARGS", "Process")
  $previousEventsPath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_EVENTS", "Process")
  $previousFixtureEnvPath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DEPLOYMENT_ENV", "Process")
  $previousDockerSecretMarker = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_SECRET_MARKER", "Process")
  $previousDockerBackupSentinel = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SENTINEL", "Process")
  $previousDockerArchiveCache = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE", "Process")
  $previousComposeEnvironment = @{}
  $fallbackRoot = $null
  $roleUpgradeRoot = $null
  try {
    Push-Location $mockRoot
    try {
      & $go.Source build -trimpath -o $mockExecutable $mockSource
      if ($LASTEXITCODE -ne 0) { throw "Docker CLI mock failed to build (exit $LASTEXITCODE)." }
    } finally {
      Pop-Location
    }

    $specialDatabaseSettings = @(
      "POSTGRES_USER=remoteassist_admin",
      "POSTGRES_DB=remoteassist-backup-db",
      "POSTGRES_PASSWORD=$postgresPassword",
      "MIGRATION_DB_USER=remoteassist_migrator",
      "MIGRATION_DB_PASSWORD=$migrationPassword",
      "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist-backup-db?sslmode=disable",
      "SIGNALING_DB_USER=remoteassist_app",
      "SIGNALING_DB_PASSWORD=$signalingPassword",
      "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist-backup-db?sslmode=disable"
    )
    [System.IO.File]::WriteAllLines($temporaryDeployEnv, $specialDatabaseSettings, [System.Text.UTF8Encoding]::new($false))
    $noDockerPath = Join-Path $fixtureDirectory "no-docker-path"
    New-Item -ItemType Directory -Force -Path $noDockerPath | Out-Null
    $env:PATH = $noDockerPath
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $badOutputPath } "Docker CLI (docker.exe or docker) was not found"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $badInputPath } "Docker CLI (docker.exe or docker) was not found"
    $env:PATH = $previousPath
    Write-Host "PASS backup and restore report a clear error when neither Docker CLI name is available"

    $env:PATH = "$mockRoot;$previousPath"
    $env:REMOTEASSIST_TEST_DOCKER_ARGS = $mockArgumentsPath
    $env:REMOTEASSIST_TEST_DOCKER_EVENTS = $mockEventsPath
    $env:REMOTEASSIST_TEST_DEPLOYMENT_ENV = $temporaryDeployEnv
    $env:REMOTEASSIST_TEST_DOCKER_SECRET_MARKER = $postgresPassword
    $env:REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE = $mockArchiveCache
    foreach ($line in $validSettings) {
      $name = ($line -split '=', 2)[0]
      $previousComposeEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
      Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
    }

    $roleUpgradeRoot = Join-Path $fixtureDirectory ".role-upgrade-root-$([Guid]::NewGuid().ToString('N'))"
    $roleUpgradeScriptsPath = Join-Path $roleUpgradeRoot "scripts"
    $roleUpgradeComposePath = Join-Path $roleUpgradeRoot ".local\postgres-maintenance-test\role-upgrade-compose.yml"
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $roleUpgradeComposePath), $roleUpgradeScriptsPath | Out-Null
    [System.IO.File]::WriteAllText($roleUpgradeComposePath, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
    $relativeRoleUpgradeComposePath = ".local\postgres-maintenance-test\role-upgrade-compose.yml"
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "upgrade-roles"
    [System.IO.File]::WriteAllText($mockArgumentsPath, "", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "upgrade-postgres-roles.ps1") -Destination $roleUpgradeScriptsPath
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "postgres-maintenance.ps1") -Destination $roleUpgradeScriptsPath
    $roleUpgradeCapturePath = Join-Path $fixtureDirectory "role-upgrade-verify-capture.json"
    $previousRoleUpgradeEnvFile = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_ROLE_ENV_FILE", "Process")
    $previousRoleUpgradeComposeFile = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_ROLE_COMPOSE_FILE", "Process")
    $previousRoleUpgradeCapturePath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_ROLE_CAPTURE", "Process")
    $env:REMOTEASSIST_TEST_ROLE_ENV_FILE = [System.IO.Path]::GetFullPath($temporaryDeployEnv)
    $env:REMOTEASSIST_TEST_ROLE_COMPOSE_FILE = [System.IO.Path]::GetFullPath($roleUpgradeComposePath)
    $env:REMOTEASSIST_TEST_ROLE_CAPTURE = $roleUpgradeCapturePath
$verifyDeployStub = @'
param([string]$EnvFile = "", [string]$ComposeFile = "", [string]$ProjectName)
$ErrorActionPreference = "Stop"
$projectNameSpecified = $PSBoundParameters.ContainsKey("ProjectName")
$captured = @{ EnvFile = [System.IO.Path]::GetFullPath($EnvFile); ComposeFile = [System.IO.Path]::GetFullPath($ComposeFile); ProjectNameSpecified = $projectNameSpecified; ProjectName = if ($projectNameSpecified) { $ProjectName } else { "" } }
[System.IO.File]::WriteAllText($env:REMOTEASSIST_TEST_ROLE_CAPTURE, ($captured | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))
if ($captured.EnvFile -cne $env:REMOTEASSIST_TEST_ROLE_ENV_FILE -or $captured.ComposeFile -cne $env:REMOTEASSIST_TEST_ROLE_COMPOSE_FILE) { throw "Role upgrade passed different paths to deployment validation." }
$docker = Get-Command docker.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$projectRoot = Split-Path -Parent $PSScriptRoot
$projectNameArguments = if ($projectNameSpecified) { @("--project-name", $ProjectName) } else { @() }
$null = & $docker.Source compose --project-directory (Join-Path $projectRoot "deploy") --env-file $EnvFile -f $ComposeFile @projectNameArguments --profile maintenance config --format json
if ($LASTEXITCODE -ne 0) { throw "Mock Compose config validation failed (exit $LASTEXITCODE)." }
'@
    [System.IO.File]::WriteAllText((Join-Path $roleUpgradeScriptsPath "verify-deploy-config.ps1"), $verifyDeployStub, [System.Text.UTF8Encoding]::new($false))
    & (Join-Path $roleUpgradeScriptsPath "upgrade-postgres-roles.ps1") -EnvFile $temporaryDeployEnv -ComposeFile $relativeRoleUpgradeComposePath
    if ($LASTEXITCODE -ne 0) { throw "Existing-volume role-upgrade wrapper rejected the selected Compose file." }
    $roleUpgradeValidationPaths = Get-Content -LiteralPath $roleUpgradeCapturePath -Raw | ConvertFrom-Json
    if ($roleUpgradeValidationPaths.EnvFile -cne [System.IO.Path]::GetFullPath($temporaryDeployEnv) -or $roleUpgradeValidationPaths.ComposeFile -cne [System.IO.Path]::GetFullPath($roleUpgradeComposePath)) {
      throw "Role-upgrade deployment validation did not capture the selected env and Compose paths."
    }
    if ($roleUpgradeValidationPaths.ProjectNameSpecified -or $roleUpgradeValidationPaths.ProjectName) {
      throw "Role-upgrade deployment validation changed the default Compose project selection."
    }
    $roleUpgradeEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-RoleUpgradeComposeFlow $roleUpgradeEvents ([System.IO.Path]::GetFullPath($temporaryDeployEnv)) ([System.IO.Path]::GetFullPath($roleUpgradeComposePath))
    $roleUpgradeProjectName = "ra-db-upgrade-test"
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    & (Join-Path $roleUpgradeScriptsPath "upgrade-postgres-roles.ps1") -EnvFile $temporaryDeployEnv -ComposeFile $relativeRoleUpgradeComposePath -ProjectName $roleUpgradeProjectName
    if ($LASTEXITCODE -ne 0) { throw "Existing-volume role upgrade rejected a valid explicit Compose project name." }
    $roleUpgradeValidationPaths = Get-Content -LiteralPath $roleUpgradeCapturePath -Raw | ConvertFrom-Json
    if (!$roleUpgradeValidationPaths.ProjectNameSpecified -or $roleUpgradeValidationPaths.ProjectName -cne $roleUpgradeProjectName) {
      throw "Role-upgrade deployment validation did not receive the requested Compose project name."
    }
    $roleUpgradeEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-RoleUpgradeComposeFlow $roleUpgradeEvents ([System.IO.Path]::GetFullPath($temporaryDeployEnv)) ([System.IO.Path]::GetFullPath($roleUpgradeComposePath)) $roleUpgradeProjectName
    $beforeMissingRoleUpgrade = [System.IO.File]::ReadAllText($mockArgumentsPath)
    $missingRoleUpgradeCompose = Join-Path $fixtureDirectory "missing-role-upgrade-compose.yml"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "upgrade-postgres-roles.ps1") -EnvFile $temporaryDeployEnv -ComposeFile $missingRoleUpgradeCompose } "Docker Compose file not found"
    if ([System.IO.File]::ReadAllText($mockArgumentsPath) -cne $beforeMissingRoleUpgrade) { throw "Role-upgrade wrapper invoked Docker before rejecting the missing Compose file." }
    Write-Host "PASS existing-volume role upgrade preserves the default project and applies an explicit project name through validation and every ordered migration phase"

    function Assert-MaintenanceConfigurationRejected([string]$Name, [string]$ExpectedMessage, [string]$Mode = "") {
      $newOutputDirectory = Join-Path $fixtureDirectory "rejected-config-output"
      foreach ($operation in @("backup", "backup-new-output", "restore", "restore-missing-input")) {
        $env:REMOTEASSIST_TEST_DOCKER_MODE = if ($Mode) { $Mode } elseif ($operation.StartsWith("backup")) { "backup" } else { "restore" }
        $beforeArguments = if (Test-Path -LiteralPath $mockArgumentsPath) { Get-Content -LiteralPath $mockArgumentsPath -Raw } else { "" }
        $beforeBackup = Get-Content -LiteralPath $badOutputPath -Raw
        $failure = @{ Caught = $false; Message = "" }
        $output = @(& {
          try {
            if ($operation.StartsWith("backup")) {
              $requestedOutput = if ($operation -eq "backup-new-output") { Join-Path $newOutputDirectory "backup.dump" } else { $badOutputPath }
              & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $requestedOutput
            } else {
              $requestedInput = if ($operation -eq "restore-missing-input") { Join-Path $fixtureDirectory "missing-restore.dump" } else { $backupPath }
              & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $requestedInput -DatabaseName "remoteassist_restore-v2"
            }
          } catch {
            $failure.Caught = $true
            $failure.Message = $_.Exception.Message
            Write-Output $_.Exception.Message
          }
        } *>&1)
        Assert-NoProcessSecrets -CommandLines @($output | ForEach-Object { [string]$_ }) -Secrets @(
          $postgresPassword, $migrationPassword, $signalingPassword,
          "synthetic-sensitive-config-marker", "postgres://", "postgresql://"
        )
        if (!$failure.Caught -or !$failure.Message.Contains($ExpectedMessage, [StringComparison]::Ordinal)) {
          throw "$operation did not reject effective Compose $Name before maintenance. Received: $($failure.Message)"
        }
        if ((Get-Content -LiteralPath $badOutputPath -Raw) -cne $beforeBackup -or
            (Test-Path -LiteralPath $newOutputDirectory) -or
            (Test-Path -LiteralPath (Join-Path $fixtureDirectory ".$((Split-Path -Leaf $badOutputPath)).lock"))) {
          throw "$operation changed backup output or created its lock before rejecting $Name."
        }
        $afterArguments = Get-Content -LiteralPath $mockArgumentsPath -Raw
        $newArguments = $afterArguments.Substring($beforeArguments.Length).Replace("`r`n", "`n")
        if (!$newArguments.Contains("config`n--format`njson") -or $newArguments -match '(?m)^(ps|exec|cp)$') {
          throw "$operation reached a container operation before rejecting $Name."
        }
      }
      Write-Host "PASS backup and restore reject $Name before output or database operations with sanitized diagnostics"
    }

    foreach ($name in @("DATABASE_URL", "MIGRATION_DATABASE_URL", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD")) {
      try {
        $override = if ($name -eq "DATABASE_URL") { "postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist_restore-v2?sslmode=disable" }
          elseif ($name -eq "MIGRATION_DATABASE_URL") { "postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist_restore-v2?sslmode=disable" }
          else { "synthetic-sensitive-config-marker" }
        [Environment]::SetEnvironmentVariable($name, $override, "Process")
        $message = if ($name -eq "DATABASE_URL") { "Effective signaling setting 'DATABASE_URL' differs" }
          elseif ($name -eq "MIGRATION_DATABASE_URL") { "Effective migration setting 'MIGRATION_DATABASE_URL' differs" }
          else { "Effective PostgreSQL initialization settings differ" }
        Assert-MaintenanceConfigurationRejected "$name override" $message
      } finally {
        Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
      }
    }
    foreach ($layer in @("", "services-", "service-", "environment-")) {
      foreach ($shape in @("", "multi-", "nested-")) {
        $mode = "config-$layer${shape}array"
        Assert-MaintenanceConfigurationRejected $mode "Rendered Docker Compose configuration" $mode
      }
    }
    foreach ($case in @(
      @{ Mode = "config-failure"; Message = "Docker Compose validation failed (exit 12)." },
      @{ Mode = "config-invalid-json"; Message = "Could not read rendered Docker Compose configuration." },
      @{ Mode = "config-null"; Message = "Rendered Docker Compose configuration" },
      @{ Mode = "config-missing-services"; Message = "Rendered Docker Compose configuration" },
      @{ Mode = "config-missing-postgres"; Message = "Rendered Docker Compose configuration" },
      @{ Mode = "config-missing-migration"; Message = "Rendered Docker Compose configuration" },
      @{ Mode = "config-invalid-environment"; Message = "Rendered Docker Compose configuration" },
      @{ Mode = "config-missing-database-url"; Message = "Effective signaling setting 'DATABASE_URL' differs" },
      @{ Mode = "config-nonstring-database-url"; Message = "Effective signaling setting 'DATABASE_URL' differs" },
      @{ Mode = "config-missing-password"; Message = "Effective PostgreSQL initialization settings differ" }
    )) {
      Assert-MaintenanceConfigurationRejected $case.Mode $case.Message $case.Mode
    }
    foreach ($mode in @(
      "config-case-services",
      "config-case-service-postgres", "config-case-service-signaling", "config-case-service-migration",
      "config-case-environment-postgres", "config-case-environment-signaling", "config-case-environment-migration"
    )) {
      Assert-MaintenanceConfigurationRejected $mode "Rendered Docker Compose configuration" $mode
    }
    foreach ($name in @("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD")) {
      $mode = "config-case-postgres-$name"
      Assert-MaintenanceConfigurationRejected $mode "Effective PostgreSQL initialization settings differ" $mode
    }
    $mode = "config-case-signaling-DATABASE_URL"
    Assert-MaintenanceConfigurationRejected $mode "Effective signaling setting 'DATABASE_URL' differs" $mode
    foreach ($name in @("MIGRATION_DATABASE_URL", "SIGNALING_DB_USER")) {
      $mode = "config-case-migration-$name"
      Assert-MaintenanceConfigurationRejected $mode "Effective migration setting '$name' differs" $mode
    }

    $fallbackRoot = Join-Path $env:TEMP "remoteassist-docker-fallback-$PID"
    if (Test-Path -LiteralPath $fallbackRoot) { throw "Refusing to overwrite an existing Docker fallback fixture: $fallbackRoot" }
    New-Item -ItemType Directory -Force -Path $fallbackRoot | Out-Null
    $fallbackCommandPath = Join-Path $fallbackRoot "docker.cmd"
    $fallbackSentinelPath = Join-Path $fallbackRoot "fallback-invoked"
    $fallbackCommand = @(
      "@echo off",
      "echo used>""$fallbackSentinelPath""",
      "exit /b 0"
    )
    [System.IO.File]::WriteAllLines($fallbackCommandPath, $fallbackCommand, [System.Text.Encoding]::ASCII)

  $mockBackupPath = Join-Path $fixtureDirectory "docker-cli-backup.dump"
    if (Test-Path -LiteralPath $mockBackupPath) { throw "Preserving existing integration backup: $mockBackupPath" }
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "FIRST_SNAPSHOT"
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $mockBackupPath
    if ($LASTEXITCODE -ne 0 -or !(Test-PostgreSqlCustomArchive $mockBackupPath)) {
      throw "Backup wrapper rejected a valid mocked custom archive."
    }
    $defaultBackupEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-MaintenanceComposePaths $defaultBackupEvents ([System.IO.Path]::GetFullPath($temporaryDeployEnv)) ([System.IO.Path]::GetFullPath((Join-Path $projectRoot "deploy\docker-compose.yml"))) "Default backup paths"
    $mockChecksumPath = "$mockBackupPath.sha256"
    $expectedMockChecksum = (Get-FileHash -LiteralPath $mockBackupPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if (!(Test-Path -LiteralPath $mockChecksumPath -PathType Leaf) -or
        [System.IO.File]::ReadAllText($mockChecksumPath) -cne "$expectedMockChecksum`n") {
      throw "Backup wrapper did not publish the matching SHA-256 sidecar."
    }
    Assert-NoProcessSecrets -CommandLines (Get-Content -LiteralPath $mockArgumentsPath) -Secrets @($postgresPassword, $migrationPassword, $signalingPassword)
    Write-Host "PASS default backup paths stay compatible and pg_dump emits a matching SHA-256 sidecar without exposing credentials"

    $customDeploymentDirectory = Join-Path $fixtureDirectory "custom-deployment"
    New-Item -ItemType Directory -Force -Path $customDeploymentDirectory | Out-Null
    $customEnvPath = Join-Path $customDeploymentDirectory "custom.env"
    $customComposePath = Join-Path $customDeploymentDirectory "custom-compose.yml"
    Copy-Item -LiteralPath $temporaryDeployEnv -Destination $customEnvPath
    [System.IO.File]::WriteAllText($customComposePath, "services: {}`n", [System.Text.UTF8Encoding]::new($false))
    $relativeCustomEnvPath = ".local\postgres-maintenance-test\custom-deployment\custom.env"
    $relativeCustomComposePath = ".local\postgres-maintenance-test\custom-deployment\custom-compose.yml"
    $customBackupPath = Join-Path $fixtureDirectory "custom-config-backup.dump"
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    $customBackupProjectName = "ra-db-backup-test"
    & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $customBackupPath -EnvFile $relativeCustomEnvPath -ComposeFile $customComposePath -ProjectName $customBackupProjectName
    if ($LASTEXITCODE -ne 0 -or !(Test-PostgreSqlCustomArchive $customBackupPath)) {
      throw "Backup wrapper rejected valid custom env and Compose paths."
    }
    $customBackupEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-MaintenanceComposePaths $customBackupEvents ([System.IO.Path]::GetFullPath($customEnvPath)) ([System.IO.Path]::GetFullPath($customComposePath)) "Custom backup paths" $customBackupProjectName
    Write-Host "PASS backup resolves a repository-relative env file and an absolute Compose file for validation and runtime target checks"

    $missingCopyPath = Join-Path $fixtureDirectory "missing-copy-backup.dump"
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup-copy-missing"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $missingCopyPath } "custom archive copy did not create a local file"
    $missingCopyPartialPath = Join-Path $fixtureDirectory (".{0}.{1}.partial" -f (Split-Path -Leaf $missingCopyPath),$PID)
    if (Test-Path -LiteralPath $missingCopyPartialPath) { throw "Missing docker cp output left a partial backup file: $missingCopyPartialPath" }
    Write-Host "PASS missing docker cp output is reported before file metadata is read"

    $preferredBackupPath = Join-Path $fixtureDirectory "docker-exe-preferred.dump"
    $env:PATH = "$fallbackRoot;$mockRoot;$previousPath"
    $specificDocker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $genericDocker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$specificDocker -or $specificDocker.Source -cne $mockExecutable -or !$genericDocker -or $genericDocker.Source -cne $fallbackCommandPath) {
      throw "Could not isolate distinct docker.exe and docker candidates for the preference fixture."
    }
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "PREFERRED_DOCKER_EXE"
    & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $preferredBackupPath
    if ($LASTEXITCODE -ne 0 -or !(Test-PostgreSqlCustomArchive $preferredBackupPath) -or (Test-Path -LiteralPath $fallbackSentinelPath)) {
      throw "Backup wrapper did not prefer docker.exe when both Docker CLI names were available."
    }
    Write-Host "PASS docker.exe is preferred when both Docker CLI names are available"

    $env:PATH = "$mockRoot;$previousPath"

    $oldBackup = "old-backup-before-failed-pg-dump"
    [System.IO.File]::WriteAllText($mockBackupPath, $oldBackup, [System.Text.UTF8Encoding]::new($false))
    $oldBackupChecksum = (Get-FileHash -LiteralPath $mockBackupPath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText($mockChecksumPath, "$oldBackupChecksum`n", [System.Text.UTF8Encoding]::new($false))
    $checksumBeforeFailedBackup = [System.IO.File]::ReadAllText($mockChecksumPath)
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup-failure"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $mockBackupPath } "backup failed with exit code 9"
    if ((Get-Content -LiteralPath $mockBackupPath -Raw) -ne $oldBackup -or
        [System.IO.File]::ReadAllText($mockChecksumPath) -cne $checksumBeforeFailedBackup) {
      throw "Failed pg_dump replaced the previous backup or its checksum sidecar."
    }
    $partialPath = Join-Path (Split-Path -Parent $mockBackupPath) (".{0}.{1}.partial" -f (Split-Path -Leaf $mockBackupPath),$PID)
    if ((Test-Path -LiteralPath $partialPath) -or (Test-Path -LiteralPath "$partialPath.sha256")) {
      throw "Failed pg_dump left a partial backup or checksum file: $partialPath"
    }
    Write-Host "PASS failed pg_dump preserves prior backup/checksum and removes partial files"

    $concurrentBackupPath = Join-Path $fixtureDirectory "concurrent-backup.dump"
    $backupStartedPath = Join-Path $fixtureDirectory "concurrent-backup-started"
    $backupReleasePath = Join-Path $fixtureDirectory "concurrent-backup-release"
    $concurrentChildScript = Join-Path $fixtureDirectory "concurrent-backup-child.ps1"
    $concurrentChildLog = Join-Path $fixtureDirectory "concurrent-backup-child-args.log"
    $concurrentChildStdout = Join-Path $fixtureDirectory "concurrent-backup-child.stdout"
    $concurrentChildStderr = Join-Path $fixtureDirectory "concurrent-backup-child.stderr"
    $backupScriptPath = Join-Path $PSScriptRoot "backup-postgres.ps1"
    [System.IO.File]::WriteAllText($concurrentBackupPath, "prior-backup", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllLines($concurrentChildScript, @(
      '$ErrorActionPreference = "Stop"',
      '$env:REMOTEASSIST_TEST_DOCKER_MODE = "backup-wait"',
      '$env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "OLDER_SNAPSHOT"',
      '$env:REMOTEASSIST_TEST_DOCKER_ARGS = $env:REMOTEASSIST_TEST_BACKUP_CHILD_ARGS',
      '& $env:REMOTEASSIST_TEST_BACKUP_SCRIPT -Output $env:REMOTEASSIST_TEST_BACKUP_OUTPUT',
      'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      'exit 0'
    ), [System.Text.UTF8Encoding]::new($false))

    $previousBackupScript = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SCRIPT", "Process")
    $previousBackupOutput = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_OUTPUT", "Process")
    $previousBackupChildArgs = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_CHILD_ARGS", "Process")
    $previousBackupStarted = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_STARTED", "Process")
    $previousBackupRelease = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_RELEASE", "Process")
    $previousConcurrentBackupSentinel = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SENTINEL", "Process")
    $concurrentProcess = $null
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SCRIPT", $backupScriptPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_OUTPUT", $concurrentBackupPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_CHILD_ARGS", $concurrentChildLog, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_STARTED", $backupStartedPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_RELEASE", $backupReleasePath, "Process")
    try {
      $pwshPath = Join-Path $PSHOME "pwsh.exe"
      $concurrentProcess = Start-Process -FilePath $pwshPath -ArgumentList @("-NoProfile", "-NonInteractive", "-File", $concurrentChildScript) -PassThru -WindowStyle Hidden -RedirectStandardOutput $concurrentChildStdout -RedirectStandardError $concurrentChildStderr
      $started = $false
      for ($attempt = 0; $attempt -lt 150; $attempt++) {
        if (Test-Path -LiteralPath $backupStartedPath -PathType Leaf) { $started = $true; break }
        if ($concurrentProcess.HasExited) { throw "Concurrent backup child exited before entering pg_dump (exit $($concurrentProcess.ExitCode))." }
        Start-Sleep -Milliseconds 100
      }
      if (!$started) { throw "Concurrent backup child did not enter the mocked pg_dump before the timeout." }

      $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
      $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "NEWER_SNAPSHOT"
      Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $concurrentBackupPath } "Another PostgreSQL backup is already running for output path"
      if ((Get-Content -LiteralPath $concurrentBackupPath -Raw) -ne "prior-backup") {
        throw "A concurrent backup changed the previous output while the owning backup was still running."
      }
      Write-Host "PASS concurrent backup to the same target is rejected without replacing its contents"
    } finally {
      [System.IO.File]::WriteAllText($backupReleasePath, "release", [System.Text.Encoding]::ASCII)
      if ($concurrentProcess) {
        if (!$concurrentProcess.WaitForExit(15000)) {
          Stop-Process -Id $concurrentProcess.Id -Force -ErrorAction SilentlyContinue
          throw "Concurrent backup child did not finish after its mock pg_dump was released."
        }
        if ($concurrentProcess.ExitCode -ne 0) {
          $childError = if (Test-Path -LiteralPath $concurrentChildStderr) { Get-Content -LiteralPath $concurrentChildStderr -Raw } else { "" }
          throw "Concurrent backup child failed with exit $($concurrentProcess.ExitCode): $childError"
        }
        $concurrentProcess.Dispose()
      }
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SCRIPT", $previousBackupScript, "Process")
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_OUTPUT", $previousBackupOutput, "Process")
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_CHILD_ARGS", $previousBackupChildArgs, "Process")
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_STARTED", $previousBackupStarted, "Process")
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_RELEASE", $previousBackupRelease, "Process")
      [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SENTINEL", $previousConcurrentBackupSentinel, "Process")
    }
    $concurrentBackupContents = Get-Content -LiteralPath $concurrentBackupPath -Raw
    $concurrentArchiveText = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($concurrentBackupPath))
    if ($concurrentArchiveText -notmatch 'PGDMPOLDER_SNAPSHOT' -or $concurrentArchiveText -match 'NEWER_SNAPSHOT') {
      throw "The serialized older backup did not become the final snapshot after the concurrent request was rejected."
    }
    Write-Host "PASS serialized backup keeps the owning snapshot and cannot be rolled back by a later process"

    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "LATEST_SNAPSHOT"
    & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $concurrentBackupPath
    $latestArchiveText = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($concurrentBackupPath))
    if ($LASTEXITCODE -ne 0 -or $latestArchiveText -notmatch 'PGDMPLATEST_SNAPSHOT') {
      throw "The backup lock was not released after the owning process completed."
    }
    $concurrentLockPath = Join-Path (Split-Path -Parent $concurrentBackupPath) ".$(Split-Path -Leaf $concurrentBackupPath).lock"
    if (!(Test-Path -LiteralPath $concurrentLockPath -PathType Leaf) -or (Get-Item -LiteralPath $concurrentLockPath).Length -ne 0) {
      throw "The expected empty backup lock marker is missing or contains data."
    }
    Write-Host "PASS completed backup releases the output lock and keeps an empty sidecar marker"

    $restoreInput = Join-Path $fixtureDirectory "restore-input.dump"
    [System.IO.File]::WriteAllBytes($restoreInput, [byte[]]@(0x50,0x47,0x44,0x4d,0x50,0x01,0x02,0x03))

    $missingEnvPath = Join-Path $customDeploymentDirectory "missing.env"
    $missingComposePath = Join-Path $customDeploymentDirectory "missing-compose.yml"
    $missingEnvBackupDirectory = Join-Path $fixtureDirectory "missing-env-backup-output"
    $missingComposeBackupDirectory = Join-Path $fixtureDirectory "missing-compose-backup-output"
    Assert-MaintenancePathRejected {
      & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output (Join-Path $missingEnvBackupDirectory "backup.dump") -EnvFile $missingEnvPath -ComposeFile $customComposePath
    } $missingEnvPath "Backup missing env file" $mockArgumentsPath $mockEventsPath
    Assert-MaintenancePathRejected {
      & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output (Join-Path $missingComposeBackupDirectory "backup.dump") -EnvFile $customEnvPath -ComposeFile $missingComposePath
    } $missingComposePath "Backup missing Compose file" $mockArgumentsPath $mockEventsPath
    if ((Test-Path -LiteralPath $missingEnvBackupDirectory) -or (Test-Path -LiteralPath $missingComposeBackupDirectory)) {
      throw "Backup created an output directory before rejecting a missing deployment path."
    }

    Assert-MaintenancePathRejected {
      & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -EnvFile $missingEnvPath -ComposeFile $customComposePath
    } $missingEnvPath "Restore missing env file" $mockArgumentsPath $mockEventsPath
    Assert-MaintenancePathRejected {
      & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -EnvFile $customEnvPath -ComposeFile $missingComposePath
    } $missingComposePath "Restore missing Compose file" $mockArgumentsPath $mockEventsPath
    Write-Host "PASS backup and restore reject missing env/Compose paths before creating backup outputs or invoking Docker"

    $argumentsBeforeInvalidDatabase = Get-Content -LiteralPath $mockArgumentsPath -Raw
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName 'host=evil' } "DatabaseName must be a PostgreSQL database name, not a libpq connection string"
    if ((Get-Content -LiteralPath $mockArgumentsPath -Raw) -ne $argumentsBeforeInvalidDatabase) {
      throw "Invalid recovery database input reached the Docker process."
    }
    $maliciousPlainSql = Join-Path $fixtureDirectory "malicious-restore.sql"
    [System.IO.File]::WriteAllText($maliciousPlainSql, "-- PostgreSQL database dump`n\! touch /tmp/restore-command-ran", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $maliciousPlainSql -DatabaseName "remoteassist_restore-v2" } "Plain-SQL restore input is not accepted"
    $plainSqlArguments = (Get-Content -LiteralPath $mockArgumentsPath -Raw).Substring($argumentsBeforeInvalidDatabase.Length).Replace("`r`n", "`n")
    if (!$plainSqlArguments.Contains("config`n--format`njson") -or
        !$plainSqlArguments.Contains("ps`n--all`n--quiet`npostgres") -or
        $plainSqlArguments -match '(?m)^(exec|cp)$' -or
        $plainSqlArguments.Contains("RESTORE_EMPTY_QUERY=") -or
        $plainSqlArguments.Contains("pg_restore") -or
        $plainSqlArguments.Contains("10-remoteassist-roles.sh")) {
      throw "Untrusted plain-SQL restore input reached a PostgreSQL operation instead of only read-only configuration and container preflight."
    }
    Assert-OnlyMaintenancePreflight @(Read-DockerMockEvents $mockEventsPath)

    $restoreSettings = @(
      "POSTGRES_USER=remoteassist_admin",
      "POSTGRES_DB=remoteassist",
      "POSTGRES_PASSWORD=$postgresPassword",
      "MIGRATION_DB_USER=remoteassist_migrator",
      "MIGRATION_DB_PASSWORD=$migrationPassword",
      "MIGRATION_DATABASE_URL=postgres://remoteassist_migrator:$migrationPassword@postgres:5432/remoteassist?sslmode=disable",
      "SIGNALING_DB_USER=remoteassist_app",
      "SIGNALING_DB_PASSWORD=$signalingPassword",
      "DATABASE_URL=postgres://remoteassist_app:$signalingPassword@postgres:5432/remoteassist?sslmode=disable"
    )
    foreach ($setting in @("DATABASE_URL", "MIGRATION_DATABASE_URL")) {
      $unsafeRestoreSettings = @($restoreSettings | ForEach-Object {
        if ($_ -like "$setting=*") { $_ + "&dbname=zz_active_database" } else { $_ }
      })
      [System.IO.File]::WriteAllLines($temporaryDeployEnv, $unsafeRestoreSettings, [System.Text.UTF8Encoding]::new($false))
      $beforeUnsafeQuery = Get-Content -LiteralPath $mockArgumentsPath -Raw
      Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "zz_active_database" } "$setting query options must be unique supported non-routing settings"
      Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $badOutputPath } "$setting query options must be unique supported non-routing settings"
      if ((Get-Content -LiteralPath $mockArgumentsPath -Raw) -cne $beforeUnsafeQuery) {
        throw "Unsafe PostgreSQL URL query reached Docker before backup/restore target validation."
      }
    }
    Write-Host "PASS PostgreSQL query target overrides are rejected before backup, signaling probes or restore operations"

    [System.IO.File]::WriteAllLines($temporaryDeployEnv, $restoreSettings, [System.Text.UTF8Encoding]::new($false))

    $driftCases = [System.Collections.Generic.List[object]]::new()
    foreach ($name in @("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "MIGRATION_DB_USER", "MIGRATION_DB_PASSWORD", "SIGNALING_DB_USER", "SIGNALING_DB_PASSWORD")) {
      $driftCases.Add(@{
        Name = "PostgreSQL $name drift"
        Mode = "drift-postgres-field-$name"
        Message = "Running Compose postgres container database settings differ"
      })
    }
    $driftCases.Add(@{ Name = "PostgreSQL container missing"; Mode = "drift-postgres-missing"; Message = "exactly one running Compose postgres container" })
    $driftCases.Add(@{ Name = "multiple PostgreSQL containers"; Mode = "drift-postgres-multiple"; Message = "exactly one running Compose postgres container" })
    $driftCases.Add(@{ Name = "stopped PostgreSQL container"; Mode = "drift-postgres-exited"; Message = "exactly one running Compose postgres container" })
    $driftCases.Add(@{ Name = "paused PostgreSQL container"; Mode = "drift-postgres-paused"; Message = "state that cannot be verified safely" })
    $driftCases.Add(@{ Name = "signaling DATABASE_URL drift"; Mode = "drift-signaling-url"; Message = "Running Compose signaling container database settings differ" })
    $driftCases.Add(@{ Name = "multiple signaling containers"; Mode = "drift-signaling-multiple"; Message = "multiple running Compose signaling containers" })
    foreach ($state in @("paused", "restarting", "created", "removing")) {
      $driftCases.Add(@{ Name = "signaling $state container"; Mode = "drift-signaling-$state"; Message = "state that cannot be verified safely" })
    }
    $driftCases.Add(@{ Name = "PostgreSQL state inspect failure"; Mode = "drift-inspect-status-failure"; Message = "Could not inspect Compose postgres container state" })
    $driftCases.Add(@{ Name = "PostgreSQL environment inspect failure"; Mode = "drift-inspect-env-failure"; Message = "Could not inspect Compose postgres container configuration" })
    $driftCases.Add(@{ Name = "invalid container environment JSON"; Mode = "drift-inspect-invalid-json"; Message = "Could not read Compose postgres container configuration safely" })
    $driftCases.Add(@{ Name = "empty container environment"; Mode = "drift-inspect-empty-env"; Message = "Running Compose postgres container database settings differ" })
    $driftCases.Add(@{ Name = "missing container environment field"; Mode = "drift-inspect-missing-field"; Message = "Running Compose postgres container database settings differ" })
    $driftCases.Add(@{ Name = "wrong-case container environment field"; Mode = "drift-inspect-wrong-case"; Message = "Running Compose postgres container database settings differ" })
    $driftCases.Add(@{ Name = "duplicate container environment field"; Mode = "drift-inspect-duplicate-field"; Message = "Could not read Compose postgres container configuration safely" })

    function Assert-MaintenanceRuntimeDriftRejected([hashtable]$Case) {
      $backupDirectory = Join-Path $fixtureDirectory ("drift-output-{0}" -f $Case.Mode)
      $backupOutput = Join-Path $backupDirectory "backup.dump"
      $restoreDirectory = Join-Path $fixtureDirectory ("drift-input-{0}" -f $Case.Mode)
      $missingInput = Join-Path $restoreDirectory "missing.dump"
      if ((Test-Path -LiteralPath $backupDirectory) -or (Test-Path -LiteralPath $restoreDirectory)) {
        throw "Refusing to reuse a runtime-drift fixture path for $($Case.Name)."
      }

      foreach ($operation in @("backup", "restore")) {
        [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
        $env:REMOTEASSIST_TEST_DOCKER_MODE = $Case.Mode
        $failure = @{ Caught = $false; Message = "" }
        $output = @(& {
          try {
            if ($operation -eq "backup") {
              & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $backupOutput
            } else {
              & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $missingInput -DatabaseName "remoteassist_restore-v2"
            }
          } catch {
            $failure.Caught = $true
            $failure.Message = $_.Exception.Message
            Write-Output $_.Exception.Message
          }
        } *>&1)
        Assert-NoProcessSecrets -CommandLines @($output | ForEach-Object { [string]$_ }) -Secrets @(
          $postgresPassword, $migrationPassword, $signalingPassword, "postgres://", "postgresql://",
          "not-json-", "inspect environment failure", "inspect status failure"
        )
        if (!$failure.Caught -or $failure.Message.IndexOf([string]$Case.Message, [StringComparison]::Ordinal) -lt 0) {
          throw "$operation did not fail closed for $($Case.Name). Received: $($failure.Message)"
        }
        $events = @(Read-DockerMockEvents $mockEventsPath)
        Assert-OnlyMaintenancePreflight $events
        $eventArguments = @($events | ForEach-Object { @($_.args | ForEach-Object { [string]$_ }) })
        Assert-NoProcessSecrets -CommandLines $eventArguments -Secrets @($postgresPassword, $migrationPassword, $signalingPassword, "postgres://", "postgresql://")
        if ($operation -eq "backup") {
          if ((Test-Path -LiteralPath $backupDirectory) -or (Test-Path -LiteralPath $backupOutput) -or
              (Test-Path -LiteralPath (Join-Path $backupDirectory ".backup.dump.lock"))) {
            throw "Backup created output or a lock before rejecting $($Case.Name)."
          }
        } elseif (Test-Path -LiteralPath $restoreDirectory) {
          throw "Restore created or resolved its missing input directory before rejecting $($Case.Name)."
        }
      }
    }

    foreach ($driftCase in $driftCases) {
      Assert-MaintenanceRuntimeDriftRejected $driftCase
    }

    $preservedDriftBackupPath = Join-Path $fixtureDirectory "drift-preserved-backup.dump"
    $preservedDriftBackup = "existing-synthetic-backup"
    [System.IO.File]::WriteAllText($preservedDriftBackupPath, $preservedDriftBackup, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "drift-postgres-field-POSTGRES_DB"
    $preservedDriftFailure = @{ Caught = $false; Message = "" }
    $preservedDriftOutput = @(& {
      try {
        & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $preservedDriftBackupPath
      } catch {
        $preservedDriftFailure.Caught = $true
        $preservedDriftFailure.Message = $_.Exception.Message
        Write-Output $_.Exception.Message
      }
    } *>&1)
    if (!$preservedDriftFailure.Caught -or
        $preservedDriftFailure.Message -notlike "*Running Compose postgres container database settings differ*" -or
        (Get-Content -LiteralPath $preservedDriftBackupPath -Raw) -cne $preservedDriftBackup -or
        (Test-Path -LiteralPath (Join-Path $fixtureDirectory ".drift-preserved-backup.dump.lock"))) {
      throw "A PostgreSQL config drift changed the prior backup or created its lock."
    }
    Assert-NoProcessSecrets -CommandLines @($preservedDriftOutput | ForEach-Object { [string]$_ }) -Secrets @($postgresPassword, $migrationPassword, $signalingPassword, "postgres://", "postgresql://")
    Assert-OnlyMaintenancePreflight @(Read-DockerMockEvents $mockEventsPath)
    Write-Host "PASS runtime container drift fails before backup/restore side effects with sanitized diagnostics"

    $pinnedBackupPath = Join-Path $fixtureDirectory "inspected-container-backup.dump"
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup"
    $env:REMOTEASSIST_TEST_BACKUP_SENTINEL = "INSPECTED_CONTAINER"
    & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $pinnedBackupPath
    if ($LASTEXITCODE -ne 0 -or !(Test-PostgreSqlCustomArchive $pinnedBackupPath)) {
      throw "Backup did not continue when running container configuration matched Compose."
    }
    Assert-PostgresOperationsPinned @(Read-DockerMockEvents $mockEventsPath) $mockPostgresId
    Write-Host "PASS matching container configuration permits backup with every exec/copy bound to the inspected ID"

    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-signaling-active"
    $beforeActiveDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput } "Refusing to restore the active DATABASE_URL database while the Compose signaling service is running"
    $afterActiveDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    if (!$afterActiveDatabaseRestore.StartsWith($beforeActiveDatabaseRestore, [StringComparison]::Ordinal)) {
      throw "Active-database restore rewrote earlier Docker audit arguments."
    }
    $activeDatabaseRestoreArguments = $afterActiveDatabaseRestore.Substring($beforeActiveDatabaseRestore.Length)
    $activeDatabaseRestoreArguments = $activeDatabaseRestoreArguments.Replace("`r`n", "`n")
    if (!$activeDatabaseRestoreArguments.Contains("ps`n--all`n--quiet`nsignaling") -or
        $activeDatabaseRestoreArguments -match '(?m)^cp$' -or
        $activeDatabaseRestoreArguments.Contains("10-remoteassist-roles.sh") -or
        $activeDatabaseRestoreArguments.Contains("pg_restore --no-password")) {
      throw "Active-database restore did not stop before archive copy, role provisioning or data restore."
    }
    Write-Host "PASS restoring the active signaling database is rejected before restore operations"

    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-current-database"
    $beforeStoppedDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput
    if ($LASTEXITCODE -ne 0) { throw "Restore wrapper rejected the current database after signaling was stopped." }
    $afterStoppedDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    if (!$afterStoppedDatabaseRestore.StartsWith($beforeStoppedDatabaseRestore, [StringComparison]::Ordinal)) {
      throw "Stopped-signaling restore rewrote earlier Docker audit arguments."
    }
    $stoppedDatabaseRestoreArguments = $afterStoppedDatabaseRestore.Substring($beforeStoppedDatabaseRestore.Length).Replace("`r`n", "`n")
    if (!$stoppedDatabaseRestoreArguments.Contains("ps`n--all`n--quiet`nsignaling") -or
        !$stoppedDatabaseRestoreArguments.Contains("RESTORE_DATABASE=remoteassist") -or
        !$stoppedDatabaseRestoreArguments.Contains("--single-transaction")) {
      throw "Stopped-signaling restore did not proceed against the current database transactionally."
    }
    Assert-PostgresOperationsPinned @(Read-DockerMockEvents $mockEventsPath) $mockPostgresId
    Write-Host "PASS current database restore proceeds after signaling has stopped"

    foreach ($stoppedStatus in @("exited", "dead")) {
      $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-current-database-signal-$stoppedStatus"
      [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
      & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist"
      if ($LASTEXITCODE -ne 0) { throw "Restore rejected a signaling service in the safe '$stoppedStatus' stopped state." }
      $stoppedStatusEvents = @(Read-DockerMockEvents $mockEventsPath)
      Assert-PostgresOperationsPinned $stoppedStatusEvents $mockPostgresId
      $archiveValidationEvents = @($stoppedStatusEvents | Where-Object {
        $_.args -contains 'exec pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null "$RESTORE_FILE"'
      })
      if ($archiveValidationEvents.Count -ne 1) {
        throw "Restore did not validate exactly one archive for the '$stoppedStatus' signaling state."
      }
      $signalingEnvironmentInspects = @($stoppedStatusEvents | Where-Object {
        $_.args[-1] -ceq $mockSignalingId -and $_.args -contains "{{json .Config.Env}}"
      })
      if ($signalingEnvironmentInspects.Count -ne 0) {
        throw "Restore read historical signaling credentials while the '$stoppedStatus' container was stopped."
      }
    }
    Write-Host "PASS exited/dead signaling containers count as stopped and their historical environments are not read"

    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-recovery-database-active"
    $env:PATH = "$fallbackRoot;$mockRoot;$previousPath"
    $specificDocker = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $genericDocker = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$specificDocker -or $specificDocker.Source -cne $mockExecutable -or !$genericDocker -or $genericDocker.Source -cne $fallbackCommandPath) {
      throw "Could not isolate distinct docker.exe and docker candidates for the restore preference fixture."
    }
    $beforeRecoveryDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2"
    if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $fallbackSentinelPath)) { throw "Restore wrapper did not prefer docker.exe when both Docker CLI names were available." }
    $env:PATH = "$mockRoot;$previousPath"
    $afterRecoveryDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    if (!$afterRecoveryDatabaseRestore.StartsWith($beforeRecoveryDatabaseRestore, [StringComparison]::Ordinal)) {
      throw "Separate recovery database restore rewrote earlier Docker audit arguments."
    }
    $separateRecoveryArguments = $afterRecoveryDatabaseRestore.Substring($beforeRecoveryDatabaseRestore.Length)
    $separateRecoveryArguments = $separateRecoveryArguments.Replace("`r`n", "`n")
    $recoveryProbeWasLogged = $separateRecoveryArguments.Contains("ps`n--all`n--quiet`nsignaling")
    $recoveryDatabaseWasLogged = $separateRecoveryArguments.Contains("RESTORE_DATABASE=remoteassist_restore-v2")
    if (!$recoveryProbeWasLogged -or !$recoveryDatabaseWasLogged) {
      throw "Restore wrapper did not allow an independent recovery database while probing the running signaling service."
    }
    Write-Host "PASS independent recovery database restores while signaling serves its configured database"
    $restoreArguments = Get-Content -LiteralPath $mockArgumentsPath
    Assert-NoProcessSecrets -CommandLines $restoreArguments -Secrets @($postgresPassword, $migrationPassword, $signalingPassword)
    if ($restoreArguments -notcontains "RESTORE_DATABASE=remoteassist_restore-v2" -or
        !($restoreArguments | Where-Object { $_ -like '*export PGPASSWORD="$MIGRATION_DB_PASSWORD"; exec pg_restore*--single-transaction*--no-owner*--no-acl*--dbname="$RESTORE_DATABASE"*' })) {
      throw "Restore wrapper omitted the restricted migration role, requested database or custom-archive transaction flags."
    }
    $archiveValidationCommands = @($restoreArguments | Where-Object { $_ -like '*exec pg_restore --exit-on-error --no-owner --no-acl --file=/dev/null "$RESTORE_FILE"*' })
    if ($archiveValidationCommands.Count -ne 4) {
      throw "Restore wrapper did not validate all four successful current, exited/dead, and independent-database archives before changes."
    }
    if ($archiveValidationCommands[0].Contains("--dbname") -or
        $archiveValidationCommands[0].Contains("PGPASSWORD") -or
        $archiveValidationCommands[0].Contains("MIGRATION_DB_PASSWORD")) {
      throw "Archive validation unexpectedly connects to PostgreSQL or exposes database credentials."
    }
    if (!($restoreArguments | Where-Object { $_ -like "*refclassid = 'pg_namespace'::regclass*'public'::regnamespace*pg_largeobject_metadata*" })) {
      throw "Restore preflight does not count public schema objects and PostgreSQL large objects."
    }
    Write-Host "PASS custom archive restore rejects psql metacommands and uses a restricted migration role in one transaction"

    $beforeInvalidArchiveRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-invalid-archive"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2" } "custom archive validation failed before database changes"
    $afterInvalidArchiveRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    if (!$afterInvalidArchiveRestore.StartsWith($beforeInvalidArchiveRestore, [StringComparison]::Ordinal)) {
      throw "Invalid archive validation rewrote earlier Docker audit arguments."
    }
    $invalidArchiveArguments = $afterInvalidArchiveRestore.Substring($beforeInvalidArchiveRestore.Length)
    if (!($invalidArchiveArguments | Select-String -SimpleMatch 'pg_restore --exit-on-error --no-owner --no-acl') -or
        $invalidArchiveArguments.Contains("10-remoteassist-roles.sh") -or
        $invalidArchiveArguments.Contains("pg_restore --no-password --exit-on-error")) {
      throw "A structurally invalid archive reached role provisioning or data restore."
    }
    Write-Host "PASS invalid custom archive is rejected before role provisioning or restore"

    $beforeNonemptyRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-nonempty"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2" } "Restore target must be an empty, dedicated RemoteAssist database"
    $afterNonemptyRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    if (!$afterNonemptyRestore.StartsWith($beforeNonemptyRestore, [StringComparison]::Ordinal)) {
      throw "Restore preflight rewrote earlier Docker audit arguments."
    }
    $nonemptyRestoreArguments = $afterNonemptyRestore.Substring($beforeNonemptyRestore.Length)
    if ($nonemptyRestoreArguments.Contains("10-remoteassist-roles.sh") -or $nonemptyRestoreArguments.Contains("pg_restore --no-password") -or $nonemptyRestoreArguments.Contains(" docker`ncp`n")) {
      throw "Nonempty restore target proceeded to role provisioning or archive restore."
    }
    Write-Host "PASS nonempty recovery database is rejected before role or data changes"

    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-failure"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2" } "PostgreSQL archive restore failed and its transaction was rolled back"
    $global:LASTEXITCODE = 0
    Write-Host "PASS pg_restore failure is surfaced as a rolled-back restore"

    $restoreChecksumPath = "$restoreInput.sha256"
    if (Test-Path -LiteralPath $restoreChecksumPath) {
      throw "Legacy restore fixture unexpectedly has a checksum sidecar."
    }
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore"
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2"
    if ($LASTEXITCODE -ne 0) { throw "Legacy backup without a checksum sidecar was rejected." }
    $legacyRestoreEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-RestoreReachedPostgreSql $legacyRestoreEvents "Legacy backup without a checksum sidecar"
    Assert-MaintenanceComposePaths $legacyRestoreEvents ([System.IO.Path]::GetFullPath($temporaryDeployEnv)) ([System.IO.Path]::GetFullPath((Join-Path $projectRoot "deploy\docker-compose.yml"))) "Default restore paths"
    Write-Host "PASS default restore paths stay compatible and legacy custom archive restores without a SHA-256 sidecar"

    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore"
    [System.IO.File]::WriteAllLines($customEnvPath, $restoreSettings, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    $customRestoreProjectName = "ra-db-restore-test"
    & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2" -EnvFile $customEnvPath -ComposeFile $relativeCustomComposePath -ProjectName $customRestoreProjectName
    if ($LASTEXITCODE -ne 0) { throw "Restore wrapper rejected valid absolute env and repository-relative Compose paths." }
    $customRestoreEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-RestoreReachedPostgreSql $customRestoreEvents "Custom configuration paths"
    Assert-MaintenanceComposePaths $customRestoreEvents ([System.IO.Path]::GetFullPath($customEnvPath)) ([System.IO.Path]::GetFullPath($customComposePath)) "Custom restore paths" $customRestoreProjectName
    Write-Host "PASS restore resolves an absolute env file and repository-relative Compose file for validation and runtime target checks"

    $restoreChecksum = (Get-FileHash -LiteralPath $restoreInput -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText($restoreChecksumPath, "$restoreChecksum`n", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
    & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2"
    if ($LASTEXITCODE -ne 0) { throw "Restore rejected a matching SHA-256 sidecar." }
    $matchingChecksumEvents = @(Read-DockerMockEvents $mockEventsPath)
    Assert-RestoreReachedPostgreSql $matchingChecksumEvents "Matching SHA-256 sidecar"
    Write-Host "PASS matching SHA-256 sidecar permits restore"

    $checksumRejectionCases = @(
      @{ Name = "mismatching SHA-256"; Content = ("0" * 64) + "`n" },
      @{ Name = "malformed SHA-256"; Content = "not-a-sha256`n" }
    )
    foreach ($checksumCase in $checksumRejectionCases) {
      [System.IO.File]::WriteAllText($restoreChecksumPath, $checksumCase.Content, [System.Text.UTF8Encoding]::new($false))
      [System.IO.File]::WriteAllText($mockEventsPath, "", [System.Text.UTF8Encoding]::new($false))
      $checksumFailure = @{ Caught = $false; Message = "" }
      & {
        try {
          & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2"
        } catch {
          $checksumFailure.Caught = $true
          $checksumFailure.Message = $_.Exception.Message
        }
      }
      if (!$checksumFailure.Caught -or $checksumFailure.Message -notmatch "(?i)(checksum|sha-256)") {
        throw "Restore did not report a checksum-specific rejection for $($checksumCase.Name)."
      }
      Assert-NoRestoreSideEffects @(Read-DockerMockEvents $mockEventsPath) $checksumCase.Name
    }
    Write-Host "PASS mismatching or malformed SHA-256 sidecar fails before Docker restore operations"

    $invalidProjectNames = @("", " ", "Uppercase", "-leading", "with.dot")
    for ($projectNameCase = 0; $projectNameCase -lt $invalidProjectNames.Count; $projectNameCase++) {
      $invalidProjectName = $invalidProjectNames[$projectNameCase]
      $projectNameLabel = if ([string]::IsNullOrEmpty($invalidProjectName)) { "empty" } elseif ($invalidProjectName -ceq " ") { "whitespace" } else { $invalidProjectName }
      $invalidBackupOutput = Join-Path $fixtureDirectory "invalid-project-name-backup-$projectNameCase.dump"
      Assert-InvalidMaintenanceProjectName "Backup project name '$projectNameLabel'" {
        & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $invalidBackupOutput -ProjectName $invalidProjectName
      } $invalidBackupOutput
      Assert-InvalidMaintenanceProjectName "Restore project name '$projectNameLabel'" {
        & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName "remoteassist_restore-v2" -ProjectName $invalidProjectName
      }
      Assert-InvalidMaintenanceProjectName "Role upgrade project name '$projectNameLabel'" {
        & (Join-Path $roleUpgradeScriptsPath "upgrade-postgres-roles.ps1") -EnvFile $temporaryDeployEnv -ComposeFile $relativeRoleUpgradeComposePath -ProjectName $invalidProjectName
      } "" $roleUpgradeCapturePath
    }
  } finally {
    $env:PATH = $previousPath
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_MODE", $previousMode, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_ARGS", $previousArgumentsPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_EVENTS", $previousEventsPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DEPLOYMENT_ENV", $previousFixtureEnvPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_SECRET_MARKER", $previousDockerSecretMarker, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SENTINEL", $previousDockerBackupSentinel, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE", $previousDockerArchiveCache, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_ROLE_ENV_FILE", $previousRoleUpgradeEnvFile, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_ROLE_COMPOSE_FILE", $previousRoleUpgradeComposeFile, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_ROLE_CAPTURE", $previousRoleUpgradeCapturePath, "Process")
    foreach ($name in $previousComposeEnvironment.Keys) {
      if ($null -eq $previousComposeEnvironment[$name]) {
        Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
      } else {
        [Environment]::SetEnvironmentVariable($name, $previousComposeEnvironment[$name], "Process")
      }
    }
    Remove-Item -LiteralPath $temporaryDeployEnv -Force -ErrorAction SilentlyContinue
    if ($roleUpgradeRoot -and (Test-Path -LiteralPath $roleUpgradeRoot)) {
      $resolvedRoleUpgradeRoot = [System.IO.Path]::GetFullPath($roleUpgradeRoot)
      $resolvedFixtureDirectory = [System.IO.Path]::GetFullPath($fixtureDirectory).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
      if (!$resolvedRoleUpgradeRoot.StartsWith($resolvedFixtureDirectory, [StringComparison]::OrdinalIgnoreCase) -or
          (Split-Path -Leaf $resolvedRoleUpgradeRoot) -notmatch '^\.role-upgrade-root-[0-9a-f]{32}$') {
        throw "Refusing to remove the role-upgrade fixture outside its owned temporary root."
      }
      Remove-Item -LiteralPath $resolvedRoleUpgradeRoot -Recurse -Force
    }
    if ($fallbackRoot -and (Test-Path -LiteralPath $fallbackRoot)) { Remove-Item -LiteralPath $fallbackRoot -Recurse -Force }
  }

  Write-Host "PASS backup/restore preflight leaves existing backup files untouched"
} finally {
  $resolvedFixture = (Resolve-Path -LiteralPath $fixtureDirectory).Path
  $projectLocalRoot = (Resolve-Path -LiteralPath (Join-Path $projectRoot ".local")).Path
  $allowedPrefix = $projectLocalRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (!$resolvedFixture.StartsWith($allowedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "PostgreSQL test fixture escaped the ignored project-local directory: $resolvedFixture"
  }
  Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
  $temporaryDeployEnv = Join-Path $projectRoot "deploy\.env"
  if (Test-Path -LiteralPath $temporaryDeployEnv -PathType Leaf) {
    throw "Temporary PostgreSQL test environment was not removed: $temporaryDeployEnv"
  }
}
