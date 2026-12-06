$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$goCommand = Get-Command go -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$go = if ($goCommand) { $goCommand.Source } else { Join-Path ${env:ProgramFiles} "Go\bin\go.exe" }
if (!(Test-Path $go)) { throw "Go not found at $go" }
if ([string]::IsNullOrWhiteSpace($env:MIGRATION_DATABASE_URL)) { throw "MIGRATION_DATABASE_URL is required" }

Push-Location (Join-Path $root "server")
try {
  & $go run ./cmd/migrate
  $migrationExit = $LASTEXITCODE
  if ($migrationExit -ne 0) { throw "Database migration failed (exit $migrationExit)." }
} finally {
  Pop-Location
}
