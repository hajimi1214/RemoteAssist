[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Username,
  [Parameter(Mandatory = $true)]
  [string]$Confirm,
  [string]$EnvFile = "",
  [string]$ComposeFile = ""
)

$ErrorActionPreference = "Stop"
if ($Confirm -cne "PROMOTE_ADMIN") { throw "Exact confirmation PROMOTE_ADMIN is required." }
if ([string]::IsNullOrWhiteSpace($env:ADMIN_DATABASE_URL)) { throw "ADMIN_DATABASE_URL is required and was not printed or read from a file." }
if ($Username -notmatch "^[A-Za-z0-9_.-]{3,40}$") { throw "Username must contain 3-40 ASCII letters, digits, dot, underscore or hyphen." }

$bundleRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$serverRoot = [System.IO.Path]::GetFullPath((Join-Path $bundleRoot "server"))
$go = Get-Command go -ErrorAction SilentlyContinue
if ($null -ne $go) {
  & $go.Source -C $serverRoot run ./cmd/provision-admin -username $Username -confirm $Confirm
  if ($LASTEXITCODE -ne 0) { throw "Administrator provisioning command failed (exit $LASTEXITCODE)." }
  return
}

$docker = Get-Command docker -ErrorAction Stop
function Resolve-ProvisionPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) { $Path = Join-Path $bundleRoot $DefaultRelativePath }
  elseif (![System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $bundleRoot $Path }
  return [System.IO.Path]::GetFullPath($Path)
}
$resolvedEnvFile = Resolve-ProvisionPath $EnvFile "deploy\.env"
$resolvedComposeFile = Resolve-ProvisionPath $ComposeFile "deploy\docker-compose.yml"
& $docker.Source compose --project-directory (Join-Path $bundleRoot "deploy") --env-file $resolvedEnvFile -f $resolvedComposeFile --profile maintenance run --rm --no-deps signaling-admin -username $Username -confirm $Confirm
if ($LASTEXITCODE -ne 0) { throw "Administrator provisioning container failed (exit $LASTEXITCODE)." }
