[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$sourceScript = Join-Path $PSScriptRoot "self-hosted-health.ps1"
if (!(Test-Path -LiteralPath $sourceScript -PathType Leaf)) {
  throw "The shared self-hosted health helper is missing."
}
. $sourceScript
$rolePreflightSource = Join-Path $PSScriptRoot "postgres-role-preflight.ps1"
if (!(Test-Path -LiteralPath $rolePreflightSource -PathType Leaf)) {
  throw "The PostgreSQL role-preflight helper is missing."
}
. $rolePreflightSource

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-docker-arguments-test-" + [Guid]::NewGuid().ToString("N"))
$sourcePath = Join-Path $fixtureRoot "echo-arguments.cs"
$executablePath = Join-Path $fixtureRoot "echo-arguments.exe"
$compilerCandidates = @(
  (Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
  (Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe")
)
$compilerPath = $compilerCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (!$compilerPath) {
  throw "The .NET Framework compiler required for the native argument fixture is unavailable."
}

function Assert-ArgumentFixture([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Invoke-ArgumentEcho([string[]]$Arguments) {
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $executablePath
  # Exercise the legacy ProcessStartInfo.Arguments path explicitly, even when
  # this test itself runs under PowerShell 7 with ArgumentList available.
  $startInfo.Arguments = ConvertTo-WindowsCommandLine $Arguments
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  try {
    if (!$process.Start()) { throw "Could not start the native argument fixture." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $finished = $process.WaitForExit(10000)
    if (!$finished) {
      try { $process.Kill() } catch { }
      throw "The native argument fixture exceeded its 10-second bound."
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    Assert-ArgumentFixture ($process.ExitCode -eq 0) "The native argument fixture exited with $($process.ExitCode): $stderr"
    Assert-ArgumentFixture ([string]::IsNullOrEmpty($stderr)) "The native argument fixture emitted stderr: $stderr"
    $decoded = @(
      $stdout -split "`r?`n" |
        Where-Object { $_ -ne "" } |
        ForEach-Object {
          try {
            if (!$_.StartsWith("A", [System.StringComparison]::Ordinal)) { throw "Missing argument payload prefix." }
            [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_.Substring(1)))
          } catch {
            throw "The native argument fixture emitted invalid base64 output: $_"
          }
        }
    )
    return $decoded
  } finally {
    $process.Dispose()
  }
}

try {
  New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
  $echoSource = @'
using System;
using System.Text;

public static class RemoteAssistArgumentEcho {
  public static int Main(string[] args) {
    foreach (string argument in args) {
      // Prefix the payload so an empty argument is still represented by a nonempty line.
      Console.WriteLine("A" + Convert.ToBase64String(Encoding.UTF8.GetBytes(argument ?? String.Empty)));
    }
    return 0;
  }
}
'@
  [System.IO.File]::WriteAllText($sourcePath, $echoSource, [System.Text.UTF8Encoding]::new($false))
  $compileOutput = @(& $compilerPath /nologo /target:exe ("/out:{0}" -f $executablePath) $sourcePath 2>&1)
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $executablePath -PathType Leaf)) {
    throw ("Could not compile the native argument fixture: " + [string]::Join("`n", [string[]]$compileOutput))
  }

  $arguments = [string[]]@(
    "",
    "plain",
    "with space",
    'quote"inside',
    'slash\"quote',
    'trailing\',
    'two trailing\\',
    'slashes\\before"quote',
    "line-one`nline-two",
    "中文 ��",
    'single''quote and "double" quote'
  )
  $decodedArguments = @(Invoke-ArgumentEcho $arguments)
  Assert-ArgumentFixture ($decodedArguments.Count -eq $arguments.Count) "Argument count changed: expected $($arguments.Count), got $($decodedArguments.Count). Actual=<$([string]::Join('|', $decodedArguments))>."
  for ($index = 0; $index -lt $arguments.Count; $index++) {
    Assert-ArgumentFixture ($decodedArguments[$index] -ceq $arguments[$index]) "Argument $index changed. Expected [$($arguments[$index])], got [$($decodedArguments[$index])]."
  }
  Write-Host ("PASS native ProcessStartInfo.Arguments round-trip for {0} edge-case arguments" -f $arguments.Count)

  $roleScript = Get-PostgresRolePreflightScript
  $roleArguments = [string[]]@("compose", "exec", "-T", "postgres", "sh", "-c", $roleScript)
  $decodedRoleArguments = @(Invoke-ArgumentEcho $roleArguments)
  Assert-ArgumentFixture ($decodedRoleArguments.Count -eq $roleArguments.Count) "Role-preflight argument count changed: expected $($roleArguments.Count), got $($decodedRoleArguments.Count)."
  for ($index = 0; $index -lt $roleArguments.Count; $index++) {
    Assert-ArgumentFixture ($decodedRoleArguments[$index] -ceq $roleArguments[$index]) "Role-preflight argument $index changed during native quoting round-trip."
  }
  Write-Host "PASS PostgreSQL role-preflight shell argument survives native quoting round-trip"
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixtureRoot = [System.IO.Path]::GetFullPath($fixtureRoot)
  if (!$resolvedFixtureRoot.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
      (Split-Path -Leaf $resolvedFixtureRoot) -notmatch '^remoteassist-docker-arguments-test-[0-9a-f]{32}$') {
    throw "Refusing to remove a native argument fixture outside the expected TEMP prefix."
  }
  if (Test-Path -LiteralPath $resolvedFixtureRoot) {
    Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force
  }
}
