[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$OutputPath
)

$ErrorActionPreference = "Continue"

function Add-DiagnosticLine([System.Collections.Generic.List[string]]$Lines, [string]$Name, [object]$Value) {
  $text = [string]$Value
  $text = $text -replace '(?i)postgres(?:ql)?://[^\s]+', '<redacted-database-url>'
  $text = $text -replace '(?i)(password|secret|token|private[_-]?key)\s*[=:]\s*[^\s]+', '$1=<redacted>'
  $text = $text -replace '[\r\n]+', ' '
  $Lines.Add("$Name=$text")
}

function Invoke-DiagnosticCommand([System.Collections.Generic.List[string]]$Lines, [string]$Name, [scriptblock]$Command) {
  try {
    $output = @(& $Command 2>&1 | ForEach-Object { [string]$_ })
    if ($output.Count -eq 0) { Add-DiagnosticLine $Lines $Name "(no output)" }
    else {
      for ($index = 0; $index -lt $output.Count; $index++) {
        Add-DiagnosticLine $Lines ("{0}[{1}]" -f $Name, $index) $output[$index]
      }
    }
    Add-DiagnosticLine $Lines "$Name.exitCode" ([int]$LASTEXITCODE)
  } catch {
    Add-DiagnosticLine $Lines "$Name.exception" $_.Exception.GetType().Name
    Add-DiagnosticLine $Lines "$Name.message" $_.Exception.Message
  }
}

$parent = Split-Path -Parent $OutputPath
if (![string]::IsNullOrWhiteSpace($parent)) {
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
}

$lines = [System.Collections.Generic.List[string]]::new()
Add-DiagnosticLine $lines "capturedAtUtc" ([DateTime]::UtcNow.ToString("o"))
Add-DiagnosticLine $lines "github.runId" $env:GITHUB_RUN_ID
Add-DiagnosticLine $lines "github.sha" $env:GITHUB_SHA
Add-DiagnosticLine $lines "github.runnerOs" $env:RUNNER_OS
Add-DiagnosticLine $lines "github.arch" $env:RUNNER_ARCH
Add-DiagnosticLine $lines "powershell.version" $PSVersionTable.PSVersion.ToString()
Add-DiagnosticLine $lines "powershell.edition" $PSVersionTable.PSEdition
Add-DiagnosticLine $lines "os.version" ([Environment]::OSVersion.Version.ToString())

Invoke-DiagnosticCommand $lines "docker.command" { Get-Command docker -ErrorAction Stop | Select-Object -ExpandProperty Source }
Invoke-DiagnosticCommand $lines "docker.composeVersion" { docker compose version }
Invoke-DiagnosticCommand $lines "docker.serverVersion" { docker version --format 'client={{.Client.Version}} server={{.Server.Version}}' }
Invoke-DiagnosticCommand $lines "docker.context" { docker context show }
Invoke-DiagnosticCommand $lines "go.version" { go version }

foreach ($relativePath in @(
  ".github/workflows/ci.yml",
  "deploy/docker-compose.yml",
  "deploy/docker-compose.ci.yml",
  "scripts/test-deploy-config.ps1",
  "scripts/test-new-self-hosted-env.ps1",
  "scripts/test-postgres-maintenance.ps1"
)) {
  $path = Join-Path (Get-Location).Path ($relativePath -replace '/', [IO.Path]::DirectorySeparatorChar)
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    try {
      $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
      Add-DiagnosticLine $lines ("sha256.{0}" -f $relativePath) $hash
    } catch {
      Add-DiagnosticLine $lines ("sha256.{0}.error" -f $relativePath) $_.Exception.Message
    }
  } else {
    Add-DiagnosticLine $lines ("sha256.{0}" -f $relativePath) "missing"
  }
}

try {
  [IO.File]::WriteAllLines($OutputPath, [string[]]$lines, [Text.UTF8Encoding]::new($false))
} catch {
  $fallback = "diagnostic_write_failed=$($_.Exception.GetType().Name): $($_.Exception.Message)"
  try { [Console]::Error.WriteLine($fallback) } catch {}
  throw
}

Write-Output "Wrote deployment validation diagnostics to $OutputPath"
