$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$migrationScript = Join-Path $PSScriptRoot "migrate-db.ps1"
$goCommand = Get-Command go -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$goExecutable = if ($goCommand) { $goCommand.Source } else { Join-Path ${env:ProgramFiles} "Go\bin\go.exe" }
if (!(Test-Path -LiteralPath $goExecutable -PathType Leaf)) { throw "The migration fixture requires a Go executable on PATH or in the default Windows installation directory." }
$pwshExecutable = (Get-Command pwsh -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$environmentNames = @("MIGRATION_DATABASE_URL", "SIGNALING_DB_USER", "GOPROXY", "GOSUMDB", "GOTOOLCHAIN")
$previousEnvironment = @{}
foreach ($name in $environmentNames) {
  $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$previousLastExitCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue
$expectedError = "Database migration failed (exit 1)."

function Assert-MigrationFailure([scriptblock]$Action, [string]$Name) {
  $callerDirectory = (Get-Location).Path
  $caught = $false
  try {
    & $Action *> $null
  } catch {
    if ($_.Exception.Message -cne $expectedError) {
      throw "The migration fixture received an unexpected failure for $Name."
    }
    $caught = $true
  }
  if ((Get-Location).Path -cne $callerDirectory) { throw "Migration failure changed the caller directory for $Name." }
  if (!$caught) { throw "Migration failure did not throw for $Name." }
  Write-Host "PASS migration failure throws a sanitized error and restores the caller directory for $Name"
}

try {
  # URL parsing fails before opening a database connection. Keep build/toolchain
  # resolution offline as well; the local Go toolchain and modules must be ready.
  $env:MIGRATION_DATABASE_URL = "postgres://%"
  $env:SIGNALING_DB_USER = "synthetic_runtime"
  $env:GOPROXY = "off"
  $env:GOSUMDB = "off"
  $env:GOTOOLCHAIN = "local"

  Push-Location (Join-Path (Split-Path -Parent $PSScriptRoot) "server")
  try {
    & $goExecutable test ./cmd/migrate *> $null
    if ($LASTEXITCODE -ne 0) { throw "The migration fixture requires a working local Go toolchain and cached module dependencies." }
  } finally {
    Pop-Location
  }

  Assert-MigrationFailure { & $migrationScript } "script invocation"
  Assert-MigrationFailure { . $migrationScript } "dot sourcing"

  $callerDirectory = (Get-Location).Path
  & $pwshExecutable -NoLogo -NoProfile -NonInteractive -File $migrationScript *> $null
  $processExit = $LASTEXITCODE
  if ($processExit -eq 0) { throw "Migration failure returned a successful pwsh -File process exit." }
  if ((Get-Location).Path -cne $callerDirectory) { throw "The migration child process changed the caller directory." }
  Write-Host "PASS migration failure returns a nonzero pwsh -File process exit"
} finally {
  foreach ($name in $environmentNames) {
    if ($null -eq $previousEnvironment[$name]) {
      Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    } else {
      [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], "Process")
    }
  }
  $global:LASTEXITCODE = $previousLastExitCode
}
