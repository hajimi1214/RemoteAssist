# RemoteAssist Self-Hosted Bundle — Start Here

This ZIP contains the RemoteAssist server source, Docker Compose configuration, and Windows PowerShell tools for setup, validation, start, backup, restore, restart, upgrade, status, logs, and stop. It is a deployment bundle, not a Windows application installer. It does not install Docker, open ports, change Windows Firewall, install certificates, or alter other system settings.

The bundle workflow uploads the `RemoteAssist-SelfHosted-Windows-x64` GitHub Actions artifact. Open its latest successful run, select the `self-hosted-bundle` job, and download that artifact. CI artifacts are retained for 14 days. The ZIP is not code-signed. Windows 10/11 x64, Docker Desktop with Compose v2, and a running Docker Engine are required.

For public HTTPS and TURN, prepare a DNS name and public TURN IPv4 address first. Network routing and firewall rules must be arranged by the server operator. The scripts do not make those changes. Follow `docs/public-server-deployment.md` for the full port, TLS, backup, recovery, and upgrade requirements.

## Configure, validate, and operate

Extract the ZIP to a directory where you want the deployment files and database volumes to live. Open PowerShell in the extracted directory and start the menu:

```powershell
.\scripts\manage-self-hosted.ps1
```

Choose **Configure** to enter the public DNS hostname and TURN IPv4 address and create `deploy\.env`. The entry point will not read or overwrite an existing `.env`; review and edit the generated settings before continuing. The initializer validates address formats and creates distinct secrets, but it does not query DNS, open network ports, or prove that the host is reachable.

Before starting a public deployment, choose **Check public DNS** and enter the hostname plus an optional comma-separated set of expected IPv4/IPv6 addresses. This is a read-only snapshot from the system DNS resolver: it does not call Docker or change DNS, and a match does not prove public reachability, open ports, working TLS, or certificate readiness. See the [source-tree DNS guide](../docs/public-server-deployment.md#domain-and-tls), or in the ZIP open [Domain and TLS](docs/public-server-deployment.md#domain-and-tls).

The menu offers **Configure**, **Validate**, **Start**, **Start selected services**, **Status**, **Logs**, **Diagnose deployment** (option 14), **Backup**, **Restore**, **Restart signaling**, **Upgrade signaling**, **Reconcile PostgreSQL roles only** (option 17), and **Promote an existing account to administrator** (option 18). Diagnose is read-only: it runs Status followed by Logs, and still collects Logs if Status fails. It reports host-side deployment state only; it does not prove remote client connectivity. It does not start or stop services. The menu defaults to `deploy\.env` and `deploy\docker-compose.yml`. To use another deployment, pass both paths; every menu action will use them:

```powershell
.\scripts\manage-self-hosted.ps1 -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml
```

Option 18 requires `ADMIN_DATABASE_URL` to already be set in the current process, asks for an existing username and exact `PROMOTE_ADMIN` confirmation, and invokes the explicit administrator provisioning command without printing the private URL or changing services. The bundle uses local Go when available and otherwise runs the isolated `signaling-admin` Compose maintenance profile; that profile is never started during normal deployment. Public registration remains a regular `user`; the command never creates an account or changes its password.

On Windows, **Validate** checks that `.env` is restricted to the current user before calling Docker Compose. **Start** revalidates configuration, orders database initialization and migrations, then waits for container health checks; use it after Docker Desktop reports a running Engine. A healthy container reports service health only. It does not prove that another computer can sign in, establish a P2P path, allocate a TURN relay, or send media.

After configuring the deployment, choose **15. Show the client HTTPS address**, or run `scripts/manage-self-hosted.ps1 -Action ClientAddress`. It reads only the selected environment file, validates `PUBLIC_BASE_URL`, and displays the HTTPS origin to enter on both clients plus the `/healthz` URL for health checks. Invalid values are not displayed. This action does not call Docker or the network, so it does not prove reachability or certificate trust. In the combined Windows kit, select **0. Exit** to return to the first-use menu before choosing the client launch option.

When you choose **Start** in the menu, it asks for an optional HTTPS `/healthz` URL. Press Enter to keep Compose-only health checks. If supplied, the probe uses normal TLS certificate validation, rejects redirects, and has an eight-second total deadline. Start failures can leave some services running; there is no automatic retry, stop, or rollback. After the failure message, enter **D** to immediately run read-only Diagnose (Status followed by Logs); Logs is still attempted if Status fails. Any other input returns to the main menu. The results describe host-side deployment state only and do not prove remote client connectivity. To preconfigure the URL without a prompt, use `-Action Start -HealthCheckUrl "https://assist.example.com/healthz"`.

Choose **Start selected services** when you only need to start part of an existing deployment. Enter one or more comma-separated names: `postgres`, `signaling`, `coturn`, or `caddy` (for example, `signaling, caddy`). The helper starts only existing containers; stopped containers count as existing. It checks that every selected service has a container before starting anything. If one is missing or its status cannot be checked, it reports the problem and starts none; use **Start** to create and initialize a first deployment. Selected-service start does not create containers, build images, or run migrations.

Once the Compose start request begins, a start error or health-wait failure may leave some selected services running. An optional HTTPS `/healthz` probe runs only after Compose reports the selected services healthy; if that probe fails, those services remain started. The helper and menu do not automatically retry, stop, or roll back. If **Start selected services** fails in the interactive management menu, enter **D** at the prompt to run read-only Diagnose immediately; any other input returns to the main menu. Diagnose runs Status followed by Logs and still attempts Logs if Status fails. Review the results and decide whether to retry. Status and Logs report host-side deployment state and output only; they do not prove remote client connectivity, sign-in, or media exchange.

After Diagnose, the menu reports **COMPLETE** only when both read-only checks return; this means collection completed, not that the deployment is healthy. If either check fails, it reports **INCOMPLETE** and suggests checking Docker Engine and the selected environment/Compose files before running Diagnose again. When collection completes, review the output, correct the cause, and explicitly choose **Start** or **Start selected services** to retry; Diagnose never changes service state.

**Status** also offers an optional HTTPS health URL, such as `https://assist.example.com/healthz`. Leave it empty to inspect containers only. Once DNS and the certificate are ready, enter the URL to include a request with normal TLS certificate validation. For repeated use, pass `-HealthCheckUrl` when opening the menu or running `-Action Status`.

To include the age and validity of a recent PostgreSQL backup, run `./scripts/status-self-hosted.ps1 -IncludeBackupFreshness -BackupMaxAgeHours 24 -Json`. Without `-IncludeBackupFreshness`, the status command does not inspect backups. When enabled, it checks `.local` by default, or a directory you select with `-BackupDirectory`. A missing or stale backup appears as a recovery warning and does not change service health or `-RequireHealthy` behavior; this check does not prove that a backup can be fully restored.

Choose **Backup** to create a PostgreSQL custom-format archive and its adjacent SHA-256 sidecar. Leave the optional output path empty to use a unique timestamped archive under `.local`, or enter a path for a different destination. If the target archive or its `.sha256` sidecar already exists, the menu asks you to type `OVERWRITE`; cancelling preserves the existing file(s). The archive contains account and device records, refresh-token hashes, and session and audit records; stored one-time connection-code values may be present in session records. Treat both files as sensitive: limit access and store them encrypted. The checksum detects changes to the archive but does not authenticate its source or prove that a full restore will succeed. No database restore is performed by this menu action.

Choose **Restore** to use the latest timestamped archive in `.local`, or enter a specific archive path. The selected archive must have a valid adjacent `.sha256` sidecar, and it must come from a trusted source: the sidecar checks SHA-256 integrity but does not authenticate provenance. Before the menu delegates, it requires the exact confirmation `RESTORE`; cancelling makes no restore call. Set the selected `.env` and Compose files to the intended database first. The target must be an empty, dedicated RemoteAssist database; the restore script does not create a database, drop an existing one, or clean its contents. If the target is the active `DATABASE_URL` database, stop signaling yourself before restoring; the menu does not stop services. The script restores data in one transaction, then separately reapplies role ownership and grants. If role synchronization fails after the data transaction succeeds, it reports that state and instructs you to rerun role provisioning; follow the [restore recovery details](database.md#restore). A successful archive check does not prove the database can be fully restored. The new menu wiring has not been validated against a live deployment; prior script-level evidence is in the [verification matrix](verification-matrix.md).

Choose **Reconcile PostgreSQL roles only** (option 17) only for that specific post-restore state where data committed but role ownership/grants did not. Do not use it for an ordinary restore failure and do not replay the archive. Confirm that both `signaling` and `signaling-migrate` are already stopped; the menu does not stop them. It then asks for the dedicated recovery database name twice and an explicit `RECONCILE` confirmation before invoking the existing guarded reconciler. This may update migration/signaling role passwords and grants from the selected `.env`; it does not read archives, replay data, run migrations, or start/stop services. A **PASS** result means the provisioner's transactional role/ownership/grant checks succeeded for the confirmed target; it does not prove migrations or service health. A **NOT VERIFIED** result exposes no raw error and leaves a manual retry entry at option 17 after you inspect the cause; there is no automatic retry. Follow `docs/database.md`, verify recovery, and explicitly start services when ready. Docker/PostgreSQL live recovery is not established by the synthetic menu fixture.

Choose **Logs** to inspect the deployment. The helper redacts common credential fields, but review output before sharing it. The menu's **Stop** action warns that active sessions will be interrupted and requires you to type `STOP`; cancelling makes no service changes. The stop script also warns that database-dependent signaling requests and health checks may be temporarily unavailable whenever the stop includes PostgreSQL. Using the underlying script to stop PostgreSQL alone does not necessarily end active sessions. Stopping leaves the PostgreSQL data volume in place.

Choose **Restart signaling** to restart only the signaling service when it needs recovery. It requires you to type `RESTART`; cancelling makes no service changes. A restart interrupts active sessions, and clients must create or join a new session afterward. The existing restart command waits for the selected service's health check and can optionally verify an HTTPS `/healthz` endpoint; it does not rebuild images or run database migrations.

Choose **Upgrade signaling** only when you intend to apply an upgrade. Before it proceeds, type `UPGRADE`; cancelling makes no service changes. The existing upgrade script validates the deployment, creates and verifies a PostgreSQL backup, checks database roles, builds the signaling image, stops signaling (interrupting active sessions), applies migrations, and starts services with Compose health checks. A migration failure leaves signaling stopped and does not automatically roll back the database; keep the verified backup and follow the documented restore procedure if recovery is needed. An external HTTPS `/healthz` request runs only when you explicitly provide `-HealthCheckUrl`, for example:

```powershell
.\scripts\manage-self-hosted.ps1 -Action Upgrade -HealthCheckUrl "https://assist.example.com/healthz"
```

This command still asks you to type `UPGRADE` before it calls the upgrade script.

The underlying wrappers remain available for automation:

```powershell
.\scripts\status-self-hosted.ps1 -Json
.\scripts\logs-self-hosted.ps1 -Service signaling -Since 30m -Tail 200
.\scripts\manage-self-hosted.ps1 -Action Restart -HealthCheckUrl "https://assist.example.com/healthz"
.\scripts\stop-self-hosted.ps1
```

An intentionally stopped deployment reports runtime state `STOPPED`; its health classification remains `DEGRADED` because the services are not running.

## Before using a client

The separate Windows client test installer is unsigned and is not a formal release. After the server is ready, set the client's **Settings → Connection service** address to this deployment's HTTPS domain. Use the certificate-validated LAN guide for a trusted-LAN setup; do not substitute HTTP or disable TLS verification. Public DNS, certificate issuance, firewall reachability, TURN relay, and two-computer connectivity remain environment-specific and must be tested on the actual deployment.
