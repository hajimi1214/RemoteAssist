[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$TemplateFile = "",
  [switch]$FailOnDrift
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) { $Path = Join-Path $root $DefaultRelativePath }
  elseif (![System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $root $Path }
  return [System.IO.Path]::GetFullPath($Path)
}

function Read-EnvironmentKeys([string]$Path, [string]$Label) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Label file not found: $Path" }
  $keys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  $duplicates = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  try {
    foreach ($line in [System.IO.File]::ReadLines($Path)) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=') {
        if (!$keys.Add($Matches[1])) { [void]$duplicates.Add($Matches[1]) }
      }
    }
  } catch {
    throw "$Label file could not be read."
  }
  return [pscustomobject]@{ Keys = $keys; Duplicates = @($duplicates | Sort-Object -CaseSensitive) }
}

$local = Read-EnvironmentKeys (Resolve-RepoPath $EnvFile "deploy\.env") "Deployment env"
$template = Read-EnvironmentKeys (Resolve-RepoPath $TemplateFile "deploy\.env.example") "Template env"
$templateOnly = @($template.Keys | Where-Object { !$local.Keys.Contains($_) } | Sort-Object -CaseSensitive)
$localOnly = @($local.Keys | Where-Object { !$template.Keys.Contains($_) } | Sort-Object -CaseSensitive)

Write-Output "Environment key comparison (names only):"
function Write-KeyGroup([string]$Title, [string[]]$Keys) {
  Write-Output ("{0}:" -f $Title)
  if ($Keys.Count) { foreach ($key in $Keys) { Write-Output "  $key" } }
  else { Write-Output "  none" }
}
Write-KeyGroup "Template-only keys (review whether to add)" $templateOnly
Write-KeyGroup "Local-only keys (review whether they are still used)" $localOnly
Write-KeyGroup "Duplicate keys in deployment env" $local.Duplicates
Write-KeyGroup "Duplicate keys in template env" $template.Duplicates

if (!$templateOnly.Count -and !$localOnly.Count) {
  if (!$local.Duplicates.Count -and !$template.Duplicates.Count) { Write-Output "Environment key names are in sync." }
  else { Write-Output "Unique environment key names are in sync; review duplicate keys above." }
}

if ($FailOnDrift -and ($templateOnly.Count -or $localOnly.Count -or $local.Duplicates.Count -or $template.Duplicates.Count)) {
  throw "Environment key drift or duplicate names detected; review the names above."
}
