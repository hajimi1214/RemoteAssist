# RemoteAssist Self-Hosted Bundle — Start Here

This ZIP contains the RemoteAssist server source, Docker Compose configuration, and Windows PowerShell tools for setup, validation, start, status, logs, and stop. It is a deployment bundle, not a Windows application installer. It does not install Docker, open ports, change Windows Firewall, install certificates, or alter other system settings.

The bundle workflow uploads the `RemoteAssist-SelfHosted-Windows-x64` GitHub Actions artifact. Open its latest successful run, select the `self-hosted-bundle` job, and download that artifact. CI artifacts are retained for 14 days. The ZIP is not code-signed. Windows 10/11 x64, Docker Desktop with Compose v2, and a running Docker Engine are required.

For public HTTPS and TURN, prepare a DNS name and public TURN IPv4 address first. Network routing and firewall rules must be arranged by the server operator. The scripts do not make those changes. Follow `docs/public-server-deployment.md` for the full port, TLS, backup, recovery, and upgrade requirements.

## Configure and validate

Extract the ZIP to a directory where you want the deployment files and database volumes to live. Open PowerShell in the extracted directory, enter your domain and public TURN IPv4 address, then initialize a new private `.env` file. The initializer validates their format, generates distinct secrets, and refuses to overwrite an existing `.env`:

```powershell
$publicDomain = Read-Host "Public DNS hostname"
$turnExternalIp = Read-Host "Public TURN IPv4 address"
.\scripts\new-self-hosted-env.ps1 -PublicDomain $publicDomain -TurnExternalIp $turnExternalIp
```

Edit `deploy\.env` and review the generated settings before continuing. If the file already exists, keep its current values and do not rerun the initializer. The initializer does not query DNS, open network ports, or prove that the host is reachable.

Validate the effective configuration. On Windows, the verifier checks that the `.env` file is restricted to the current user before it calls Docker Compose:

```powershell
$envFile = "deploy/.env"
$composeFile = "deploy/docker-compose.yml"
.\scripts\verify-deploy-config.ps1 -EnvFile $envFile -ComposeFile $composeFile
```

## Start and check status

Start the services after Docker Desktop reports that its Engine is running. The script revalidates the configuration, orders database initialization and migrations, starts the services, and waits for their container health checks:

```powershell
.\scripts\start-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Json -RequireHealthy
```

Once DNS points to this host and Caddy has obtained a valid certificate, the status check can also probe the public HTTPS endpoint with normal certificate validation:

```powershell
$healthCheckUrl = "https://$publicDomain/healthz"
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -HealthCheckUrl $healthCheckUrl -Json -RequireHealthy
```

A healthy container or `/healthz` result confirms service health only. It does not prove that another computer can sign in, establish a P2P path, allocate a TURN relay, or send media.

## Diagnose and stop

If status is `DEGRADED` or `ERROR`, inspect the selected service logs. The helper redacts common credential fields, but review output before sharing it:

```powershell
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Json
.\scripts\logs-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Service signaling -Since 30m -Tail 200
```

To stop the deployment deliberately, use the stop command and then confirm its state:

```powershell
.\scripts\stop-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Json
```

Stopping signaling interrupts active RemoteAssist sessions. The stop command leaves the PostgreSQL data volume in place. An intentionally stopped deployment reports runtime state `STOPPED`; its health classification remains `DEGRADED` because the services are not running.

## Before using a client

The separate Windows client test installer is unsigned and is not a formal release. After the server is ready, set the client's **Settings → Connection service** address to this deployment's HTTPS domain. Use the certificate-validated LAN guide for a trusted-LAN setup; do not substitute HTTP or disable TLS verification. Public DNS, certificate issuance, firewall reachability, TURN relay, and two-computer connectivity remain environment-specific and must be tested on the actual deployment.
