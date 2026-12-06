$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$sharedHelpers = Join-Path $PSScriptRoot "postgres-maintenance.ps1"
. $sharedHelpers
$fixtureDirectory = Join-Path $projectRoot ".local\postgres-maintenance-test"
$deploymentEnvPath = Join-Path $fixtureDirectory "deployment.env"
$temporaryDeployEnv = Join-Path $projectRoot "deploy\.env"
$mockRoot = Join-Path $fixtureDirectory "mock-docker"
$mockArchiveCache = Join-Path $fixtureDirectory "mock-postgres-archive.dump"
$backupPath = Join-Path $fixtureDirectory "valid-backup.dump"
$badInputPath = Join-Path $fixtureDirectory "invalid-backup.dump"
$badOutputPath = Join-Path $fixtureDirectory "preserved-backup.sql"
$postgresPassword = "test-only-password"
$migrationPassword = "test-only-migration-password"
$signalingPassword = "test-only-signaling-password"
if (Test-Path -LiteralPath $temporaryDeployEnv -PathType Leaf) {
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

$mockDockerSource = @'
package main

import (
    "fmt"
    "os"
    "strings"
    "time"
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

func main() {
    if logPath := os.Getenv("REMOTEASSIST_TEST_DOCKER_ARGS"); logPath != "" {
        file, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
        if err != nil { os.Exit(74) }
        if _, err := fmt.Fprintln(file, strings.Join(os.Args[1:], "\n")); err != nil { file.Close(); os.Exit(74) }
        file.Close()
    }
    mode := os.Getenv("REMOTEASSIST_TEST_DOCKER_MODE")
    arguments := strings.Join(os.Args[1:], "\n")
    if strings.Contains(arguments, "RESTORE_EMPTY_QUERY=") {
        database := "remoteassist_restore-v2"
        if mode == "restore-current-database" { database = "remoteassist" }
        require("RESTORE_DATABASE=" + database, "restore preflight database")
        if mode == "restore-nonempty" { fmt.Fprintln(os.Stdout, "1") } else { fmt.Fprintln(os.Stdout, "0") }
        return
    }
    if strings.Contains(arguments, "ps\n--quiet\nsignaling") {
        if mode == "restore-signaling-active" || mode == "restore-recovery-database-active" { fmt.Fprintln(os.Stdout, "mock-signaling-container") }
        return
    }
    if strings.Contains(arguments, "ps\n--quiet\npostgres") {
        fmt.Fprintln(os.Stdout, "mock-postgres-container")
        return
    }
    if len(os.Args) > 1 && os.Args[1] == "cp" {
        if len(os.Args) < 4 { os.Exit(64) }
        source, destination := os.Args[len(os.Args)-2], os.Args[len(os.Args)-1]
        if strings.HasPrefix(source, "mock-postgres-container:") {
            if mode == "backup-copy-missing" { return }
            archive, err := os.ReadFile(os.Getenv("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE"))
            if err != nil { os.Exit(74) }
            if err := os.WriteFile(destination, archive, 0600); err != nil { os.Exit(74) }
            return
        }
        archive, err := os.ReadFile(source)
        if err != nil || len(archive) < 5 || string(archive[:5]) != "PGDMP" { os.Exit(65) }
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
        database := "remoteassist_restore-v2"
        if mode == "restore-current-database" { database = "remoteassist" }
        require("REMOTEASSIST_TARGET_DATABASE=" + database, "role provisioning target database environment")
        return
    }
    if mode == "backup" || mode == "backup-failure" || mode == "backup-wait" || mode == "backup-copy-missing" {
        require("BACKUP_DATABASE=remoteassist-backup-db", "backup database environment")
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
    if mode == "restore" || mode == "restore-failure" || mode == "restore-invalid-archive" || mode == "restore-signaling-active" || mode == "restore-current-database" || mode == "restore-recovery-database-active" {
        database := "remoteassist_restore-v2"
        if mode == "restore-current-database" { database = "remoteassist" }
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
    fmt.Fprintln(os.Stderr, "unsupported mock Docker mode")
    os.Exit(64)
}
'@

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

  $settingsWithWrongPassword = @($validSettings[0], $validSettings[1], $validSettings[2], $validSettings[3], $validSettings[4], $validSettings[5], $validSettings[6], $validSettings[7], "DATABASE_URL=postgres://remoteassist_app:wrong-password@postgres:5432/remoteassist")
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
  New-Item -ItemType Directory -Force -Path $mockRoot | Out-Null
  [System.IO.File]::WriteAllText($mockSource, $mockDockerSource, [System.Text.UTF8Encoding]::new($false))

  $previousPath = $env:PATH
  $previousMode = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_MODE", "Process")
  $previousArgumentsPath = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_ARGS", "Process")
  $previousDockerBackupSentinel = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SENTINEL", "Process")
  $previousDockerArchiveCache = [Environment]::GetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE", "Process")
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
    $env:REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE = $mockArchiveCache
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
    & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $mockBackupPath
    if ($LASTEXITCODE -ne 0 -or !(Test-PostgreSqlCustomArchive $mockBackupPath)) {
      throw "Backup wrapper rejected a valid mocked custom archive."
    }
    Assert-NoProcessSecrets -CommandLines (Get-Content -LiteralPath $mockArgumentsPath) -Secrets @($postgresPassword, $migrationPassword, $signalingPassword)
    Write-Host "PASS pg_dump invocation uses the configured database without exposing its password in process arguments"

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
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "backup-failure"
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "backup-postgres.ps1") -Output $mockBackupPath } "backup failed with exit code 9"
    if ((Get-Content -LiteralPath $mockBackupPath -Raw) -ne $oldBackup) { throw "Failed pg_dump replaced the previous backup." }
    $partialPath = Join-Path (Split-Path -Parent $mockBackupPath) (".{0}.{1}.partial" -f (Split-Path -Leaf $mockBackupPath),$PID)
    if (Test-Path -LiteralPath $partialPath) { throw "Failed pg_dump left a partial backup file: $partialPath" }
    Write-Host "PASS failed pg_dump preserves the prior backup and removes its partial file"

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
    $argumentsBeforeInvalidDatabase = Get-Content -LiteralPath $mockArgumentsPath -Raw
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput -DatabaseName 'host=evil' } "DatabaseName must be a PostgreSQL database name, not a libpq connection string"
    if ((Get-Content -LiteralPath $mockArgumentsPath -Raw) -ne $argumentsBeforeInvalidDatabase) {
      throw "Invalid recovery database input reached the Docker process."
    }
    $maliciousPlainSql = Join-Path $fixtureDirectory "malicious-restore.sql"
    [System.IO.File]::WriteAllText($maliciousPlainSql, "-- PostgreSQL database dump`n\! touch /tmp/restore-command-ran", [System.Text.UTF8Encoding]::new($false))
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $maliciousPlainSql -DatabaseName "remoteassist_restore-v2" } "Plain-SQL restore input is not accepted"
    if ((Get-Content -LiteralPath $mockArgumentsPath -Raw) -ne $argumentsBeforeInvalidDatabase) {
      throw "Untrusted plain-SQL restore input reached Docker."
    }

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
    $env:REMOTEASSIST_TEST_DOCKER_MODE = "restore-signaling-active"
    $beforeActiveDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    Assert-ThrowsContaining { & (Join-Path $PSScriptRoot "restore-postgres.ps1") -Input $restoreInput } "Refusing to restore the active DATABASE_URL database while the Compose signaling service is running"
    $afterActiveDatabaseRestore = Get-Content -LiteralPath $mockArgumentsPath -Raw
    if (!$afterActiveDatabaseRestore.StartsWith($beforeActiveDatabaseRestore, [StringComparison]::Ordinal)) {
      throw "Active-database restore rewrote earlier Docker audit arguments."
    }
    $activeDatabaseRestoreArguments = $afterActiveDatabaseRestore.Substring($beforeActiveDatabaseRestore.Length)
    $activeDatabaseRestoreArguments = $activeDatabaseRestoreArguments.Replace("`r`n", "`n")
    if (!$activeDatabaseRestoreArguments.Contains("ps`n--quiet`nsignaling") -or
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
    if (!$stoppedDatabaseRestoreArguments.Contains("ps`n--quiet`nsignaling") -or
        !$stoppedDatabaseRestoreArguments.Contains("RESTORE_DATABASE=remoteassist") -or
        !$stoppedDatabaseRestoreArguments.Contains("--single-transaction")) {
      throw "Stopped-signaling restore did not proceed against the current database transactionally."
    }
    Write-Host "PASS current database restore proceeds after signaling has stopped"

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
    $recoveryProbeWasLogged = $separateRecoveryArguments.Contains("ps`n--quiet`nsignaling")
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
    if ($archiveValidationCommands.Count -ne 2) {
      throw "Restore wrapper did not parse each archive before database changes."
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
  } finally {
    $env:PATH = $previousPath
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_MODE", $previousMode, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_DOCKER_ARGS", $previousArgumentsPath, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_SENTINEL", $previousDockerBackupSentinel, "Process")
    [Environment]::SetEnvironmentVariable("REMOTEASSIST_TEST_BACKUP_ARCHIVE_CACHE", $previousDockerArchiveCache, "Process")
    Remove-Item -LiteralPath $temporaryDeployEnv -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $fallbackRoot) { Remove-Item -LiteralPath $fallbackRoot -Recurse -Force }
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
