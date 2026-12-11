[CmdletBinding()]
param(
  [string]$EnvFile = "",
  [string]$TemplateFile = "",
  [switch]$FailOnDrift,
  [switch]$Json
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

function Write-EnvComparisonJson(
  [string]$Status,
  [string[]]$TemplateOnlyKeys = @(),
  [string[]]$LocalOnlyKeys = @(),
  [string[]]$DuplicateLocalKeys = @(),
  [string[]]$DuplicateTemplateKeys = @(),
  [object]$ErrorCode = $null
) {
  [ordered]@{
    status = $Status
    templateOnlyKeys = @($TemplateOnlyKeys)
    localOnlyKeys = @($LocalOnlyKeys)
    duplicateLocalKeys = @($DuplicateLocalKeys)
    duplicateTemplateKeys = @($DuplicateTemplateKeys)
    error = $ErrorCode
  } | ConvertTo-Json -Depth 3 -Compress | Write-Output
}

function Stop-EnvComparison([string]$Category, [string]$Message) {
  if ($Json) {
    Write-EnvComparisonJson -Status "ERROR" -ErrorCode $Category
    exit 1
  }
  throw $Message
}

function Resolve-RepoPath([string]$Path, [string]$DefaultRelativePath) {
  if ([string]::IsNullOrWhiteSpace($Path)) { $Path = Join-Path $root $DefaultRelativePath }
  elseif (![System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $root $Path }
  return [System.IO.Path]::GetFullPath($Path)
}

function Read-EnvironmentKeys([string]$Path, [string]$Label, [string]$CategoryPrefix) {
  try {
    $exists = Test-Path -LiteralPath $Path -PathType Leaf -ErrorAction Stop
  } catch {
    Stop-EnvComparison ($CategoryPrefix + "_file_unreadable") "$Label file could not be read."
  }
  if (!$exists) { Stop-EnvComparison ($CategoryPrefix + "_file_not_found") "$Label file not found: $Path" }
  $keys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  $duplicates = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  try {
    foreach ($line in [System.IO.File]::ReadLines($Path)) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=') {
        if (!$keys.Add($Matches[1])) { [void]$duplicates.Add($Matches[1]) }
      }
    }
  } catch {
    Stop-EnvComparison ($CategoryPrefix + "_file_unreadable") "$Label file could not be read."
  }
  return [pscustomobject]@{ Keys = $keys; Duplicates = @($duplicates | Sort-Object -CaseSensitive) }
}

try { $envPath = Resolve-RepoPath $EnvFile "deploy\.env" }
catch { Stop-EnvComparison "env_path_invalid" "Deployment env path is invalid." }
$local = Read-EnvironmentKeys $envPath "Deployment env" "env"
try { $templatePath = Resolve-RepoPath $TemplateFile "deploy\.env.example" }
catch { Stop-EnvComparison "template_path_invalid" "Template env path is invalid." }
$template = Read-EnvironmentKeys $templatePath "Template env" "template"
$templateOnly = @($template.Keys | Where-Object { !$local.Keys.Contains($_) } | Sort-Object -CaseSensitive)
$localOnly = @($local.Keys | Where-Object { !$template.Keys.Contains($_) } | Sort-Object -CaseSensitive)
$hasDrift = $templateOnly.Count -or $localOnly.Count -or $local.Duplicates.Count -or $template.Duplicates.Count

if ($Json) {
  $status = if ($hasDrift) { "DRIFT" } else { "IN_SYNC" }
  $errorCode = if ($hasDrift) { "env_key_drift" } else { $null }
  Write-EnvComparisonJson $status $templateOnly $localOnly $local.Duplicates $template.Duplicates $errorCode
  if ($FailOnDrift -and $hasDrift) { exit 1 }
  return
}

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

if ($FailOnDrift -and $hasDrift) {
  throw "Environment key drift or duplicate names detected; review the names above."
}
