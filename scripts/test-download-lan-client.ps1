$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$downloadScript = Join-Path $PSScriptRoot "download-lan-client.ps1"
if (!(Test-Path -LiteralPath $downloadScript -PathType Leaf)) {
  throw "LAN client download script is missing: $downloadScript"
}

function Assert-LanClientDownload([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Get-Sha256Hex([byte[]]$Bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    return [System.BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

$source = Get-Content -LiteralPath $downloadScript -Raw
foreach ($forbidden in @(
  '(?i)\b(?:Import-Certificate|Import-PfxCertificate|Add-Certificate|Remove-Certificate)\b',
  '(?i)Cert:\\(?:CurrentUser|LocalMachine)',
  '(?i)\bStart-Process\b',
  '(?im)(?:manifest\.json|["''][^"''\r\n]*\.sha256["''])'
)) {
  Assert-LanClientDownload ($source -notmatch $forbidden) "The downloader must not install trust, access a certificate store, launch the installer, or use same-origin metadata as its trust source (matched $forbidden)."
}
Assert-LanClientDownload ($source -match '(?i)AllowAutoRedirect\s*=\s*\$false') "The HTTP handler must explicitly disable redirects."
Assert-LanClientDownload ($source -match '(?i)UseDefaultCredentials\s*=\s*\$false' -and $source -match '(?i)UseCookies\s*=\s*\$false') "The HTTP handler must remain anonymous and stateless."
Assert-LanClientDownload ($source -match '(?i)CancelAfter\s*\(' -and $source -match '(?i)timeout') "HTTP reads must have a finite timeout."
Write-Host "PASS source contract excludes trust-store writes, installer execution, same-origin hash metadata, redirects, and unbounded requests"

$installerName = "RemoteAssist_test_x64-setup.exe"
$certificateName = "ca.cert.cer"
$installerBytes = [System.Text.Encoding]::UTF8.GetBytes("synthetic installer bytes; never executed")
$certificateBytes = [byte[]]@(0x30, 0x82, 0x01, 0x02, 0x03, 0x04, 0x05)
$installerHash = Get-Sha256Hex $installerBytes
$certificateHash = Get-Sha256Hex $certificateBytes

# Bind only to the local WSL virtual adapter. The fixture must never expose a listener
# on Wi-Fi/Ethernet or reach a real LAN host; it skips live transport cases if absent.
$virtualAddress = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.InterfaceAlias -match '^vEthernet \(WSL' -and $_.AddressState -eq "Preferred" } |
  Select-Object -First 1 -ExpandProperty IPAddress

$fixtureTemp = Join-Path ([System.IO.Path]::GetTempPath()) ("remoteassist-download-lan-client-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $fixtureTemp -Force | Out-Null
$serverTypeAdded = $false

try {
  if ($virtualAddress) {
    $serverCode = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace RemoteAssistSynthetic
{
  public sealed class LanDownloadHttpServer : IDisposable
  {
    private readonly TcpListener listener;
    private readonly Thread acceptThread;
    private readonly object sync = new object();
    private readonly List<string> requests = new List<string>();
    private readonly List<TcpClient> clients = new List<TcpClient>();
    private volatile bool stopping;
    private readonly string scenario;
    private readonly byte[] installer;
    private readonly byte[] certificate;
    private readonly int delayMilliseconds;
    public int Port { get; private set; }

    public LanDownloadHttpServer(string address, string selectedScenario, byte[] installerBytes, byte[] certificateBytes, int delayMs)
    {
      scenario = selectedScenario;
      installer = installerBytes;
      certificate = certificateBytes;
      delayMilliseconds = delayMs;
      listener = new TcpListener(IPAddress.Parse(address), 0);
      listener.Start();
      Port = ((IPEndPoint)listener.LocalEndpoint).Port;
      acceptThread = new Thread(AcceptLoop);
      acceptThread.IsBackground = true;
      acceptThread.Start();
    }

    public string[] GetRequests()
    {
      lock (sync) { return requests.ToArray(); }
    }

    private void AcceptLoop()
    {
      while (!stopping)
      {
        try
        {
          TcpClient client = listener.AcceptTcpClient();
          lock (sync) { clients.Add(client); }
          ThreadPool.QueueUserWorkItem(ProcessRequest, client);
        }
        catch (SocketException) { if (!stopping) throw; }
        catch (ObjectDisposedException) { break; }
      }
    }

    private void ProcessRequest(object state)
    {
      TcpClient client = (TcpClient)state;
      try
      {
        client.ReceiveTimeout = 3000;
        NetworkStream stream = client.GetStream();
        MemoryStream requestBytes = new MemoryStream();
        int previous = -1, current;
        while ((current = stream.ReadByte()) >= 0)
        {
          requestBytes.WriteByte((byte)current);
          if (previous == 13 && current == 10 && requestBytes.Length >= 4)
          {
            byte[] raw = requestBytes.ToArray();
            int length = raw.Length;
            if (raw[length - 4] == 13 && raw[length - 3] == 10) break;
          }
          previous = current;
          if (requestBytes.Length > 32768) return;
        }
        string headerText = Encoding.ASCII.GetString(requestBytes.ToArray());
        string requestLine = headerText.Split(new string[] { "\r\n" }, StringSplitOptions.None)[0];
        string[] requestParts = requestLine.Split(' ');
        if (requestParts.Length < 2) return;
        string path = requestParts[1];
        lock (sync) { requests.Add(path); }

        if (scenario == "timeout" && path.EndsWith("/" + GetInstallerFileName(), StringComparison.Ordinal))
        {
          Thread.Sleep(delayMilliseconds);
          return;
        }

        int status = 200;
        string reason = "OK";
        byte[] body = path.EndsWith("/" + GetInstallerFileName(), StringComparison.Ordinal) ? installer : certificate;
        string extra = "";
        if ((scenario == "installer-503" || scenario == "redirect") && path.EndsWith("/" + GetInstallerFileName(), StringComparison.Ordinal))
        {
          status = scenario == "redirect" ? 302 : 503;
          reason = status == 302 ? "Found" : "Service Unavailable";
          body = new byte[0];
          if (status == 302) extra = "Location: /redirected.exe\r\n";
        }
        if (scenario == "certificate-503" && path.EndsWith("/" + GetCertificateFileName(), StringComparison.Ordinal))
        {
          status = 503;
          reason = "Service Unavailable";
          body = new byte[0];
        }
        string responseHeaders = "HTTP/1.1 " + status + " " + reason + "\r\nContent-Length: " + body.Length + "\r\nContent-Type: application/octet-stream\r\n" + extra + "Connection: close\r\n\r\n";
        byte[] headerBytes = Encoding.ASCII.GetBytes(responseHeaders);
        stream.Write(headerBytes, 0, headerBytes.Length);
        if (body.Length > 0) stream.Write(body, 0, body.Length);
        stream.Flush();
      }
      catch (IOException) { }
      catch (ObjectDisposedException) { }
      finally { try { client.Close(); } catch { } }
    }

    private string GetInstallerFileName() { return "RemoteAssist_test_x64-setup.exe"; }
    private string GetCertificateFileName() { return "ca.cert.cer"; }

    public void Dispose()
    {
      stopping = true;
      try { listener.Stop(); } catch { }
      lock (sync) { foreach (TcpClient client in clients) { try { client.Close(); } catch { } } }
      try { acceptThread.Join(1000); } catch { }
    }
  }
}
'@
    Add-Type -TypeDefinition $serverCode -ErrorAction Stop
    $serverTypeAdded = $true

    function Invoke-DownloadCase([string]$Scenario, [string]$CaseName, [string]$ExpectedInstallerHash, [string]$ExpectedCertificateHash, [int]$TimeoutSeconds = 5) {
      $destination = Join-Path $fixtureTemp $CaseName
      $server = [RemoteAssistSynthetic.LanDownloadHttpServer]::new($virtualAddress, $Scenario, $installerBytes, $certificateBytes, ($TimeoutSeconds + 2) * 1000)
      try {
        $url = "http://$virtualAddress`:$($server.Port)/"
        $output = @()
        $failure = $null
        try {
          $output = @(& $downloadScript -DownloadUrl $url -InstallerName $installerName -InstallerSha256 $ExpectedInstallerHash -CertificateName $certificateName -CertificateSha256 $ExpectedCertificateHash -OutputDirectory $destination -TimeoutSeconds $TimeoutSeconds *>&1)
        } catch { $failure = $_.Exception.Message }
        return [pscustomobject]@{ Destination = $destination; Output = (($output | ForEach-Object { [string]$_ }) -join "`n"); Failure = $failure; Requests = @($server.GetRequests()) }
      } finally { $server.Dispose() }
    }

    $success = Invoke-DownloadCase "success" "success" $installerHash $certificateHash
    Assert-LanClientDownload ($null -eq $success.Failure) "Valid independently hashed files should download successfully. $($success.Failure) $($success.Output)"
    Assert-LanClientDownload ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes((Join-Path $success.Destination $installerName))) -ceq [Convert]::ToBase64String($installerBytes)) "The downloaded installer bytes differ from the synthetic source."
    Assert-LanClientDownload ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes((Join-Path $success.Destination $certificateName))) -ceq [Convert]::ToBase64String($certificateBytes)) "The downloaded CA bytes differ from the synthetic source."
    Assert-LanClientDownload ($success.Requests.Count -eq 2 -and $success.Requests[0] -ceq "/$installerName" -and $success.Requests[1] -ceq "/$certificateName") "Successful download must request only the installer and CA files, not same-origin metadata. Requests=$($success.Requests -join ', ')"
    Write-Host "PASS synthetic local HTTP download saves both exact files only after independent SHA-256 verification"

    foreach ($case in @(
      @{ Name = "installer-hash-mismatch"; InstallerHash = ("0" * 64); CertificateHash = $certificateHash },
      @{ Name = "ca-hash-mismatch"; InstallerHash = $installerHash; CertificateHash = ("0" * 64) }
    )) {
      $result = Invoke-DownloadCase "success" $case.Name $case.InstallerHash $case.CertificateHash
      Assert-LanClientDownload ($null -ne $result.Failure) "$($case.Name) must fail."
      Assert-LanClientDownload (!(Test-Path -LiteralPath $result.Destination -PathType Container)) "$($case.Name) left unverified output or temporary files behind."
      Write-Host "PASS $($case.Name) leaves no output directory or unverified files"
    }

    foreach ($case in @(
      @{ Name = "installer-http-error"; Scenario = "installer-503"; Expected = "HTTP 503" },
      @{ Name = "ca-http-error"; Scenario = "certificate-503"; Expected = "HTTP 503" },
      @{ Name = "redirect"; Scenario = "redirect"; Expected = "HTTP 302" }
    )) {
      $result = Invoke-DownloadCase $case.Scenario $case.Name $installerHash $certificateHash
      Assert-LanClientDownload ($null -ne $result.Failure -and $result.Failure -match $case.Expected) "$($case.Name) should fail with $($case.Expected). Actual: $($result.Failure)"
      Assert-LanClientDownload (!(Test-Path -LiteralPath $result.Destination -PathType Container)) "$($case.Name) left unverified output or temporary files behind."
      if ($case.Scenario -eq "redirect") {
        Assert-LanClientDownload ($result.Requests.Count -eq 1 -and $result.Requests[0] -ceq "/$installerName") "The HTTP client followed a redirect target. Requests=$($result.Requests -join ', ')"
      }
      Write-Host "PASS $($case.Name) fails without publishing unverified files"
    }

    $timeout = Invoke-DownloadCase "timeout" "timeout" $installerHash $certificateHash 1
    Assert-LanClientDownload ($null -ne $timeout.Failure -and $timeout.Failure -match "(?i)timed out") "A stalled response must fail as a timeout. Actual: $($timeout.Failure)"
    Assert-LanClientDownload (!(Test-Path -LiteralPath $timeout.Destination -PathType Container)) "The timeout case left unverified output or temporary files behind."
    Write-Host "PASS stalled local response times out and leaves no unverified files"
  } else {
    Write-Host "SKIP live transport cases: no local-only WSL virtual adapter is available; no LAN interface will be used."
  }

  foreach ($case in @(
    @{ Name = "public HTTP"; Url = "http://8.8.8.8:19090/" },
    @{ Name = "public HTTPS"; Url = "https://8.8.8.8:19090/" },
    @{ Name = "path"; Url = "http://192.168.50.25:19090/nested" },
    @{ Name = "query"; Url = "http://192.168.50.25:19090/?token=synthetic" },
    @{ Name = "credentials"; Url = "http://user@192.168.50.25:19090/" }
  )) {
    $destination = Join-Path $fixtureTemp ("invalid-" + ($case.Name -replace '\W+', '-'))
    $failure = $null
    try {
      & $downloadScript -DownloadUrl $case.Url -InstallerName $installerName -InstallerSha256 $installerHash -CertificateName $certificateName -CertificateSha256 $certificateHash -OutputDirectory $destination | Out-Null
    } catch { $failure = $_.Exception.Message }
    Assert-LanClientDownload ($null -ne $failure) "$($case.Name) URL must be rejected before network access."
    Assert-LanClientDownload (!(Test-Path -LiteralPath $destination)) "$($case.Name) validation failure created output files."
    Write-Host "PASS $($case.Name) URL is rejected before creating output"
  }

  foreach ($case in @(
    @{ Name = "invalid installer SHA-256"; InstallerHash = "not-a-sha"; CertificateHash = $certificateHash },
    @{ Name = "invalid CA SHA-256"; InstallerHash = $installerHash; CertificateHash = "" }
  )) {
    $destination = Join-Path $fixtureTemp ("invalid-hash-" + ($case.Name -replace '\W+', '-'))
    $failure = $null
    try {
      & $downloadScript -DownloadUrl "http://192.168.50.25:19090/" -InstallerName $installerName -InstallerSha256 $case.InstallerHash -CertificateName $certificateName -CertificateSha256 $case.CertificateHash -OutputDirectory $destination | Out-Null
    } catch { $failure = $_.Exception.Message }
    Assert-LanClientDownload ($null -ne $failure) "$($case.Name) must be rejected before network access."
    Assert-LanClientDownload (!(Test-Path -LiteralPath $destination)) "$($case.Name) validation failure created output files."
    Write-Host "PASS $($case.Name) is rejected before creating output"
  }
} finally {
  $resolvedTemp = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedFixture = [System.IO.Path]::GetFullPath($fixtureTemp)
  if ($resolvedFixture.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase) -and $resolvedFixture.Contains("remoteassist-download-lan-client-")) {
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force -ErrorAction SilentlyContinue
  }
}
