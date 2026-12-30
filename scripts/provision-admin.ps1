[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Username,
  [Parameter(Mandatory = $true)]
  [string]$Confirm
)

$ErrorActionPreference = "Stop"
if ($Confirm -cne "PROMOTE_ADMIN") { throw "Exact confirmation PROMOTE_ADMIN is required." }
if ([string]::IsNullOrWhiteSpace($env:ADMIN_DATABASE_URL)) { throw "ADMIN_DATABASE_URL is required and was not printed or read from a file." }
if ($Username -notmatch "^[A-Za-z0-9_.-]{3,40}$") { throw "Username must contain 3-40 ASCII letters, digits, dot, underscore or hyphen." }

$serverRoot = [System.IO.Path]::GetFullPath((Join-Path (Join-Path $PSScriptRoot "..") "server"))
$go = Get-Command go -ErrorAction Stop
& $go.Source -C $serverRoot run ./cmd/provision-admin -username $Username -confirm $Confirm
if ($LASTEXITCODE -ne 0) { throw "Administrator provisioning command failed (exit $LASTEXITCODE)." }
