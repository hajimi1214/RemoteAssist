# Public Server Deployment

## End-to-end deployment workflow

Run these commands from the repository root in PowerShell. This is the recommended path for a first deployment; for an existing deployment, keep its current `.env` and skip initialization. Complete the [Domain and TLS](#domain-and-tls) and [Ports](#ports) prerequisites before expecting public HTTPS or TURN access.

```powershell
$envFile = "deploy/.env"
$composeFile = "deploy/docker-compose.yml"

if (!(Test-Path -LiteralPath $envFile)) {
  $publicDomain = Read-Host "Enter the deployment's public DNS hostname"
  $turnExternalIp = Read-Host "Enter the TURN server's public IPv4 address"
  .\scripts\new-self-hosted-env.ps1 -OutputFile $envFile -PublicDomain $publicDomain -TurnExternalIp $turnExternalIp
}
```

The initializer derives the HTTPS base URL, TURN realm and UDP/TCP TURN URLs from that hostname, and creates distinct random credentials without printing them. It refuses to overwrite an existing environment file. If this deployment needs other settings, edit `$envFile` before continuing; for an existing deployment, keep its current file and credentials.

### Interactive first run

If you prefer the management menu, run:

```powershell
.\scripts\manage-self-hosted.ps1
```

Use the menu in this order for a new deployment:

1. **Configure** creates `deploy/.env` from the entered public DNS hostname and TURN IPv4 address. It does not start services or print generated secrets. After it returns to the menu, continue with **Validate**.
2. **Validate** performs the read-only configuration check. It must pass before **Start**; a successful check does not change services.
3. **Start** runs the normal startup sequence. After it succeeds, choose **Status** to confirm health or **Copy client address** to obtain the validated HTTPS root address for users. The menu does not run either action automatically.

If startup fails, some services may already be running. There is no automatic retry, stop, or rollback. At the failure prompt, enter **D** to immediately run read-only Diagnose (Status followed by Logs); Logs is still attempted if Status fails. Any other input returns to the main menu. Status and Logs report host-side deployment state and output only; they do not prove remote client connectivity. Real Docker, DNS, TLS and client connectivity still require verification in the target environment.

After configuration is ready:

```powershell
.\scripts\verify-deploy-config.ps1 -EnvFile $envFile -ComposeFile $composeFile
.\scripts\start-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Json -RequireHealthy
```

`start-self-hosted.ps1` validates the same configuration again, starts the required services in order, applies migrations, and waits for container health. The `manage-self-hosted.ps1` interactive Start action also asks for an optional HTTPS `/healthz` URL; press Enter to skip it and use only Compose health checks. If DNS and TLS are ready, provide the URL or add `-HealthCheckUrl "https://assist.example.com/healthz"` to the start or status command, replacing the example host with your domain. The probe preserves normal TLS certificate validation, rejects redirects, and has an eight-second total deadline. If Start fails, some services may already be running; there is no automatic retry, stop, or rollback. At the failure prompt, enter **D** to immediately run read-only Diagnose (Status followed by Logs); Logs is still attempted if Status fails. Any other input returns to the main menu. Diagnose reports host-side state only and does not prove remote client connectivity.

When a health check fails or returns `DEGRADED`, inspect status and then the relevant service logs; resource data is a separate read-only snapshot:

```powershell
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Json
.\scripts\logs-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Service signaling -Since 30m -Tail 200
.\scripts\report-self-hosted-resources.ps1 -EnvFile $envFile -ComposeFile $composeFile
```

After correcting the reported issue, rerun the healthy status check. To stop the deployment for maintenance, run this explicitly; stopping signaling interrupts active sessions, while PostgreSQL data volumes are preserved:

```powershell
.\scripts\stop-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Json
```

When all required services are stopped, status reports runtime state `STOPPED` while the health result remains `DEGRADED`; this distinguishes an intentional shutdown from a healthy deployment.

Use the same `-EnvFile`, `-ComposeFile`, and, when applicable, `-ProjectName` values for every command when managing a non-default deployment. Do not use the first-start command as an upgrade procedure: when signaling is already running it stops before changing services; follow [Upgrade](#upgrade) instead.

## Environment Variables

Use `deploy/.env.example` as the template. Replace the PostgreSQL bootstrap, migration and signaling role passwords and URLs, plus `PUBLIC_DOMAIN`, `PUBLIC_BASE_URL`, `JWT_SECRET`, `REFRESH_TOKEN_SECRET`, `TURN_REALM`, `TURN_EXTERNAL_IP`, `TURN_URLS`, and `TURN_SECRET` before deployment. Use distinct random passwords for the three PostgreSQL roles and distinct values of at least 32 characters for the token-signing and TURN secrets. Keep every `TRUSTED_PROXY_CIDRS` entry fully inside an RFC1918 IPv4 range or the IPv6 unique-local range (`fc00::/7`) actually used by your reverse proxy. The verifier and signaling startup reject public, link-local, broad, or mixed trusted-proxy ranges because those ranges control whether `X-Forwarded-For` can affect IP-based rate limits. Keep `APP_ORIGINS` limited to the installed desktop app origins.

For a first-time deployment, initialize the ignored `deploy/.env` file with distinct random credentials:

```powershell
.\scripts\new-self-hosted-env.ps1
```

To configure the public endpoints during initialization, pass `-PublicDomain` and `-TurnExternalIp` together. The first is a DNS hostname without a scheme, port or path; the second is a canonical dotted IPv4 address. The initializer keeps the domain, HTTPS base URL, TURN realm and TURN URLs consistent. The deployment verifier remains responsible for checking that the selected address and the complete effective configuration are suitable for public deployment; initialization does not query DNS or contact the supplied endpoints.

The initializer defaults to `deploy/.env.example` and `deploy/.env`, refuses to overwrite an existing output file, and does not print generated secrets. Without the public-endpoint parameters, it leaves values such as `PUBLIC_DOMAIN`, `PUBLIC_BASE_URL`, `TURN_REALM`, `TURN_EXTERNAL_IP`, and `TURN_URLS` for the operator to configure. In that mode, update `TURN_URLS` to use the public host in `TURN_REALM` and edit the public values in `deploy/.env`. In either mode, run the deployment verifier before starting services. On Unix, the file is created with mode `0600`. On Windows, the initializer creates an empty file, removes inherited access with `icacls`, grants the current user read/write access, and verifies that the current user owns the file and is its sole explicit access rule before writing any secrets; if that check fails, it deletes the new file. The empty file briefly exists with inherited permissions while its ACL is being restricted. The verifier also reads the selected `.env` DACL without changing it; inherited permissions or access granted to another principal stop validation before Docker or Compose is called. It never repairs an existing file's ACL or prints environment values. To repair an existing Windows file manually, open its **Properties → Security → Advanced**, set the owner to the deployment's current Windows user, disable inheritance, remove other access entries, and leave only that user's explicit read/write rule; then rerun the verifier. For an existing deployment, keep its current environment file and credentials; do not run a first-time initializer over it.

`POSTGRES_USER`/`POSTGRES_PASSWORD` are the bootstrap administrator created by the official PostgreSQL image. Keep this identity for backup, restore and role maintenance; do not put its connection URL in the signaling service. `MIGRATION_DB_USER` is a non-superuser schema migration role, and its `MIGRATION_DATABASE_URL` is supplied only to the one-shot `signaling-migrate` service. `SIGNALING_DB_USER` is a separate non-superuser runtime role in `DATABASE_URL`. It cannot create or alter schema objects and receives only the current API's required table and column privileges. These three role names must be different. To promote an existing enabled application account, use the explicit procedure in [Database administration](database.md#explicit-administrator-provisioning) or option 18 in the self-hosted management menu; neither path creates accounts, changes passwords, starts services or changes the client address.

The deployment checker reads `deploy/.env`, refuses template values, and runs Compose validation without printing resolved secrets. On Windows it first checks that the selected file has a protected DACL owned by the current user with access limited to that user; this check is read-only, and an ACL failure stops before Docker is called:

```powershell
.\scripts\verify-deploy-config.ps1
```

Compose configuration rendering has a 15-second operation timeout by default. Run the verifier with `-DockerTimeoutSeconds 30` to choose another bound from 1 through 300 seconds. A timeout returns the fixed `compose_config_query_timeout` category without displaying rendered configuration or Docker diagnostics; configuration validation has not completed, so the calling wrapper does not continue to service changes. Process cleanup is separately bounded.

### Compose project selection

When several deployments share one Compose file or working directory, pass the same `-ProjectName` to each command so validation, service operations, backup, restore and upgrade target the same Compose project. The name must match `^[a-z0-9][a-z0-9_-]*$` (lowercase letters and digits, with hyphens or underscores after the first character). The verifier, status/logs/start/stop/restart helpers, PostgreSQL backup/restore, and upgrade scripts accept this option.

Do not set a fixed Compose `container_name`; let Compose derive container names from the project name. The verifier rejects fixed container names because they can collide between deployments and bypass project-level isolation.

If `-ProjectName` is omitted, the scripts do not add a Compose project-name override; Docker Compose keeps resolving the project as before, including `COMPOSE_PROJECT_NAME`, the Compose `name:` setting, and the existing project-directory behavior. For example, use one explicit name consistently for a staging deployment:

```powershell
$projectName = "staging_one"
$envFile = ".\tenants\staging\.env"
$composeFile = ".\tenants\staging\docker-compose.yml"
.\scripts\verify-deploy-config.ps1 -EnvFile $envFile -ComposeFile $composeFile -ProjectName $projectName
.\scripts\status-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -ProjectName $projectName
.\scripts\logs-self-hosted.ps1 -EnvFile $envFile -ComposeFile $composeFile -Service signaling -ProjectName $projectName
.\scripts\backup-postgres.ps1 -EnvFile $envFile -ComposeFile $composeFile -Output .\staging-backup.dump -ProjectName $projectName
```

## Domain and TLS

The signaling container runs as an unprivileged user with a read-only root filesystem, no Linux capabilities, and no privilege escalation. Its temporary directory is an in-memory 64 MiB mount; it has a 512 MiB memory limit and a 128-process limit. These are single-instance starting limits. Monitor resource use during concurrent sign-ins and sessions before raising concurrency or changing the limits.

The Compose services and signaling Dockerfile base images are pinned to multi-platform OCI index digests. This makes a deployment reproducible across tag movement while selecting the matching platform manifest. To upgrade an upstream image, deliberately change both its reviewed tag and digest, refresh the component inventory, and regenerate/review its SBOM before deployment. Verify the resulting Compose configuration before applying it.

The production Compose topology terminates public HTTPS at Caddy, which must publish exactly TCP `80:80` and `443:443`; the verifier rejects missing, mismatched, extra, or non-TCP Caddy port mappings. You may bind those host ports to the deployment's chosen host address. The effective Compose configuration must also give Caddy exactly one writable persistent mount at `/data` (a named volume or bind mount) to retain ACME/TLS certificate state across container recreation; the verifier rejects missing, temporary, read-only, or duplicate `/data` mounts. Go signaling listens on port 8080 inside the proxy network and is not published directly; its Compose `expose: 8080` only advertises the container port to attached services, while the deployment verifier rejects host-published `ports` for signaling. PostgreSQL is attached only to the internal `database` network shared with signaling and the one-shot migration service, and the verifier rejects host-published PostgreSQL ports. Caddy cannot connect directly to PostgreSQL, and the migration service is not attached to the proxy network. Coturn remains on its separate TURN network and publishes the configured TURN listener and relay ports. Signaling uses the directly connected proxy and database subnets and currently has no configured external-provider dependency. The deployment guide supports Docker Compose v2 without a narrower minimum. Compose `gw_priority` requires version 2.33.1 or newer, so this configuration leaves signaling's default gateway unspecified. If signaling gains an external egress dependency, update the Compose minimum and verify the selected route. Do not mount a development LAN certificate into the public deployment by setting `TLS_CERT_FILE` or `TLS_KEY_FILE` unless you also redesign and review the Caddy-to-signaling transport. For a standalone trusted-LAN test only, `scripts/dev-lan.ps1` can start the Go listener with an IP-SAN certificate and matching `PUBLIC_BASE_URL`; follow the certificate creation, per-user trust, key protection, fingerprint verification and trust-removal steps in the [LAN two-PC runbook](lan-two-pc-runbook.md). This direct LAN mode is separate from the production Caddy deployment.

Point the domain A/AAAA record to the server. Before starting Caddy or relying on automatic ACME issuance, query the domain with the read-only DNS preflight:

```powershell
.\scripts\check-public-server-dns.ps1 -Domain assist.example.com -ExpectedAddress 203.0.113.10
```

The management entry point supports the same read-only check without interactive prompts when both values are supplied:

```powershell
.\scripts\manage-self-hosted.ps1 -Action CheckDns -Domain assist.example.com -ExpectedAddress 203.0.113.10,2001:db8::10
```

To compare a known resolver without changing system DNS, add its IPv4 or IPv6 address:

```powershell
.\scripts\manage-self-hosted.ps1 -Action CheckDns -Domain assist.example.com -DnsServer 1.1.1.1
```

To include the DNS snapshot in the same read-only deployment diagnosis, provide the domain to `Diagnose`; status and logs are collected first, and no service is started or retried:

```powershell
.\scripts\manage-self-hosted.ps1 -Action Diagnose -Domain assist.example.com -ExpectedAddress 203.0.113.10 -DnsServer 1.1.1.1
```

This remains a resolver snapshot only; it does not change services or verify public reachability, TCP, TLS, or certificate readiness.

If the service is expected to answer on both IPv4 and IPv6, provide the complete expected address set; the script compares the DNS A/AAAA answer set with the supplied addresses:

```powershell
.\scripts\check-public-server-dns.ps1 -Domain assist.example.com -ExpectedAddress 203.0.113.10,2001:db8::10 -Json
```

By default, the query uses the system resolver and reports `dnsServer: system_default`; it does not read or display the machine's DNS configuration. To query a specific recursive resolver, pass an IPv4 or IPv6 address literal with `-DnsServer`:

```powershell
.\scripts\check-public-server-dns.ps1 -Domain assist.example.com -DnsServer 1.1.1.1 -ExpectedAddress 203.0.113.10 -Json
```

The option accepts IP addresses, not resolver hostnames or scoped IPv6 addresses. The checker normalizes an explicit address, passes it to the same single A/AAAA query, and reports it in the text output and JSON `dnsServer` field. The result is only the selected resolver's current snapshot; a match does not prove that DNS has propagated to every recursive resolver, that the records are authoritative, that public TCP/TLS traffic can reach the server, or that Caddy can obtain a certificate. The script does not modify DNS or read `.env` files. Caddy listens on TCP `80` and `443` and obtains TLS certificates automatically when the public deployment and ACME prerequisites are met.

The same query reports `Minimum resolver TTL` in text and `minimumTtlSeconds` in JSON. It uses the smallest TTL across A/AAAA records; `0` is valid, and CNAME TTLs are ignored. If any A/AAAA record has a missing or invalid TTL, the result is `unknown` in text or `null` in JSON without changing address matching or the exit status. This is the current resolver response's TTL, not an authoritative TTL or proof of DNS propagation or public reachability.

## Ports

- TCP `80`: HTTP ACME challenge and redirect.
- TCP `443`: HTTPS and WebSocket signaling.
- TCP/UDP `3478`: TURN.
- UDP `49152-49200`: TURN relay range by default.

The ICE configuration endpoint requires a valid access token. `STUN_URLS` is optional and empty by default, so clients do not contact a public STUN provider unless the server operator explicitly configures one. Without STUN, peers can still use local candidates on a shared LAN. TURN uses short-lived REST credentials generated by the signaling service and validated by Coturn through the shared `TURN_SECRET`. Configure `TURN_URLS` as comma-separated `turn:<host>:3478?transport=udp` and optional `turn:<host>:3478?transport=tcp` entries. A URL without a transport query defaults to UDP. The deployment verifier checks every entry and requires at least one UDP URL. Signaling startup validates generic `turn:`/`turns:` URI syntax, lowercase `transport=udp|tcp` query parameters, TLS/TCP compatibility, and separation of token-signing and TURN secrets so direct Go launches fail early on malformed values. Only the bundled Compose Coturn service is limited to plain TURN over UDP/TCP 3478; TURN-over-TLS is not enabled in that Compose service.

## Start

```powershell
.\scripts\start-self-hosted.ps1 -PreflightOnly
.\scripts\start-self-hosted.ps1
```

This is the normal startup entry point. It validates configuration, starts PostgreSQL, checks the database roles, builds signaling, runs migrations, then starts and waits for the services. Before the first mutating startup phase, it checks the configured host bindings: TCP 80, 443, and 3478; UDP 3478; and the configured UDP TURN relay range (`TURN_MIN_PORT`–`TURN_MAX_PORT`, default `49152`–`49200`). If a port is occupied, it reports the protocol, port, and available process name/PID, then exits before starting PostgreSQL, building signaling, or running migrations. If it cannot inspect the listeners, it fails closed without changing services. Stop or reconfigure the conflicting host service, then retry. This preflight applies to `start-self-hosted.ps1`; manual Compose commands do not run it. Add `-HealthCheckUrl https://assist.example.com/healthz` after replacing the example host to also verify the public HTTPS endpoint.
Use `-PreflightOnly` to run only the read-only configuration, Docker Engine, existing-signaling, and host-port checks. It prints a success summary and returns before PostgreSQL startup, role checks, image builds, migrations, service startup, or any health endpoint request; it never changes services. Do not combine it with `-HealthCheckUrl`. A successful preflight is host-side readiness evidence only and does not prove database roles, HTTPS reachability, client sign-in, WebRTC media, or two-computer operation.

For the complete first-deployment command sequence and failure-diagnosis path, use the [end-to-end workflow](#end-to-end-deployment-workflow) above.

For an intentional manual phase-by-phase startup only, the equivalent low-level Compose operations are:

```powershell
notepad deploy/.env
.\scripts\verify-deploy-config.ps1
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --wait-timeout 60 postgres
docker compose --env-file deploy/.env -f deploy/docker-compose.yml build signaling
docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps signaling-migrate
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --wait-timeout 60 --no-build
```

The PostgreSQL initialization hook creates the migration and runtime roles only when a new data volume is initialized. The one-shot migrator runs embedded migrations and applies the runtime ACLs. Signaling only verifies the applied migration versions at startup and refuses to serve if they are incomplete.

If you use `scripts/start-self-hosted.ps1` to start the deployment, it validates the configuration first and then runs the read-only `docker info` check before starting PostgreSQL or any other service. It also checks for a running signaling container with the selected Compose configuration before startup changes; if signaling is running, or its status cannot be determined, the command stops before changing services. Back up the database and use `scripts/upgrade-self-hosted.ps1` for an intentional upgrade. Each Compose health-wait stage has a 60-second limit by default; set `-HealthTimeoutSeconds` to a value from 1 through 300 to change that limit, for example `start-self-hosted.ps1 -HealthTimeoutSeconds 120`. If a stage times out or fails, later startup steps do not run. Some services may already be running after a partial startup; the wrapper does not stop or roll back services automatically. A successful Compose wait reports container health only. To also check the configured HTTPS endpoint after Compose reports the services healthy, pass `-HealthCheckUrl https://remoteassist.example.com/healthz`. This optional probe is an anonymous GET, uses normal TLS certificate validation, rejects redirects, and accepts only HTTP 200 with JSON `{"status":"ok"}`. The URL is validated before startup begins. If the endpoint check fails, the command exits nonzero, but services may already be running and are not stopped or rolled back; omit `-HealthCheckUrl` to keep the existing Compose-only behavior. If Docker Engine is unavailable, the wrapper asks you to start Docker Desktop or check the active Docker context; it does not display Docker's raw error output or remove deployment resources.

After deployment configuration validation, each Docker Engine, Compose status, role-preflight, build, migration and service-start command has a 15-second operation timeout by default. Set `-DockerTimeoutSeconds` from 1 through 300 to change it. Process cleanup is separately bounded. On a timeout, later startup steps do not run and the wrapper does not automatically stop or roll back services; earlier completed phases may already have changed the deployment. The verifier's own Compose render is separately bounded by its 15-second default and `-DockerTimeoutSeconds` setting.

## Stop

```powershell
.\scripts\stop-self-hosted.ps1
```

By default, the wrapper stops all services in the selected Compose project. To stop only one service—for example, stop signaling before database maintenance—use `-Service`:

```powershell
.\scripts\stop-self-hosted.ps1 -Service signaling
```

You can select multiple services with a comma-separated list. Supported runtime services are `postgres`, `signaling`, `coturn`, and `caddy`:

```powershell
.\scripts\stop-self-hosted.ps1 -Service signaling,coturn
```

Stopping all services or selecting `signaling` warns before contacting Docker because active RemoteAssist sessions will be interrupted; clients must create or join a new session after signaling is available again. Stopping only other services does not end signaling sessions. PostgreSQL data volumes are preserved.

The wrapper defaults to `deploy/.env` and `deploy/docker-compose.yml`. To stop services in another deployment, pass its paths; relative paths are resolved from the repository root:

```powershell
.\scripts\stop-self-hosted.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml
```

Before stopping anything, the wrapper silently validates the effective configuration for the selected env and Compose files; if validation fails, it stops before service changes. Compose rendering in the verifier has its own 15-second timeout. Docker Engine and Compose failure messages are sanitized so raw Docker output and credentials are not echoed. Both modes only stop the selected Compose services. They do not remove containers, networks, or PostgreSQL data volumes. Keep the selected env and Compose files available so the same deployment can be started again.

After configuration validation, the Docker Engine preflight and Compose stop each have a 15-second operation timeout by default. Set `-DockerTimeoutSeconds` from 1 through 300 to change it. Process cleanup is separately bounded. If the stop times out, selected services may be partially stopped; the wrapper does not retry or roll back. The verifier's own Compose render is separately bounded by its 15-second default and `-DockerTimeoutSeconds` setting.

## Restart selected services

Restart one or more runtime services without rebuilding images or running migrations. For example:

```powershell
.\scripts\restart-self-hosted.ps1 -Service signaling
```

Supported services are `postgres`, `signaling`, `coturn`, and `caddy`. The helper uses `deploy/.env` and `deploy/docker-compose.yml` by default; pass `-EnvFile` and `-ComposeFile` to select another deployment, with relative paths resolved from the repository root. Restarting `signaling` interrupts active sessions, and clients must create or join a new session. After Compose accepts the restart, the helper checks the selected containers until each reports `running` and `healthy`, up to 60 seconds by default. Set `-HealthTimeoutSeconds` to a value from 1 through 300 to change the deadline. If the deadline expires or Compose cannot return status, the command fails and reports a safe state summary or that readiness could not be checked. To also check the external HTTPS entry point after the selected containers pass their Compose health checks, pass `-HealthCheckUrl https://remoteassist.example.com/healthz`. This optional anonymous probe uses normal TLS certificate validation, rejects redirects, and accepts only HTTP 200 with JSON `{"status":"ok"}`; the URL is validated before Docker is called. The probe has an eight-second total deadline. If it fails, the restart command exits nonzero but does not stop or roll back services. Without the option, the existing Compose-only behavior is unchanged. Neither check proves client connectivity or end-to-end service behavior.

After deployment configuration validation, the Docker Engine preflight and selected Compose restart each have a 15-second operation timeout by default. Set `-DockerTimeoutSeconds` from 1 through 300 to change it. Process cleanup is separately bounded. A timeout stops further checks and does not stop or roll back services; Compose may have partially restarted the selected services. The verifier's own Compose render is separately bounded by its 15-second default and `-DockerTimeoutSeconds` setting.

## Start selected services

Start existing stopped containers without creating missing containers, building images, or running migrations:

```powershell
.\scripts\start-selected-self-hosted.ps1 -Service postgres,signaling
```

Supported services are `postgres`, `signaling`, `coturn`, and `caddy`. The helper starts only the selected existing containers; it does not create missing containers, build images, or run migrations. Before starting any container, it queries the selected deployment and confirms that every requested service has a container, including stopped containers. Missing containers or an unsuccessful status query stop the command before `start`; use `start-self-hosted.ps1` for a first deployment. This check is a snapshot, so later concurrent changes or startup failures can still cause partial startup. It uses `deploy/.env` and `deploy/docker-compose.yml` by default; pass `-EnvFile` and `-ComposeFile` for another deployment. After Compose accepts the start request, the helper checks the selected containers until each reports `running` and `healthy`, for up to 60 seconds by default. Set `-HealthTimeoutSeconds` to a value from 1 through 300 to change the deadline. If the deadline expires or Compose cannot return status, the command fails without rolling back the start; containers may already be running while readiness remains unconfirmed. To also verify the external HTTPS entry point after the selected containers pass their Compose health checks, pass `-HealthCheckUrl https://remoteassist.example.com/healthz`. This optional anonymous probe uses normal TLS certificate validation, rejects redirects, accepts only HTTP 200 with JSON `{"status":"ok"}`, and has an eight-second total deadline; the URL is validated before Docker is called. If the probe fails, the command exits nonzero but does not stop or roll back the started services. Without the option, the existing Compose-only behavior is unchanged. Starting `signaling` can restore the service, but it cannot recover sessions that ended when signaling was stopped. Neither check proves client connectivity or end-to-end service behavior.

After deployment configuration validation, the Docker Engine preflight, container-existence query, and selected Compose start each have a 15-second operation timeout by default. Set `-DockerTimeoutSeconds` from 1 through 300 to change it. Process cleanup is separately bounded. A timeout stops later steps and does not stop or roll back services; a timeout during `start` can leave selected containers starting. The verifier's own Compose render is separately bounded by its 15-second default and `-DockerTimeoutSeconds` setting.

If the Compose start request has begun, a start error, health-wait timeout, or status-query failure may leave selected services running. The optional HTTPS probe runs only after Compose health checks pass; if it fails, the selected services remain started. The helper and menu do not automatically retry, stop, or roll back. If **Start selected services** fails in the interactive management menu, enter **D** at the prompt to run read-only Diagnose immediately; any other input returns to the main menu. Diagnose runs Status followed by Logs and still attempts Logs if Status fails. Review the results and decide whether to retry. Status and Logs report host-side deployment state and output only; they do not prove remote client connectivity, sign-in, or media exchange.

## Upgrade

Before upgrading, compare the variable names in the selected env file with the current template. The read-only helper reports added, removed, and duplicate key names only; it does not display values or migrate the file. Review every reported change manually, preserve the deployment's existing credentials, and add required settings deliberately. By default, differences are reported for review without failing the command. Add `-FailOnDrift` in automation to raise an error when key names differ or either file contains duplicate keys. With the default deployment files, run:

```powershell
.\scripts\compare-deploy-env.ps1
```

For another deployment, select its env file and compare it with the current template. Append `-FailOnDrift` when the comparison must fail on differences:

```powershell
.\scripts\compare-deploy-env.ps1 -EnvFile .\tenants\legacy\.env -TemplateFile .\deploy\.env.example
.\scripts\compare-deploy-env.ps1 -EnvFile .\tenants\legacy\.env -TemplateFile .\deploy\.env.example -FailOnDrift
```

Automation can request a single JSON result and combine it with `-FailOnDrift` to make differences fail the command:

```powershell
.\scripts\compare-deploy-env.ps1 -EnvFile .\tenants\legacy\.env -TemplateFile .\deploy\.env.example -Json -FailOnDrift
```

The JSON object reports `status` (`IN_SYNC`, `DRIFT`, or `ERROR`), sorted key-name arrays (`templateOnlyKeys`, `localOnlyKeys`, `duplicateLocalKeys`, and `duplicateTemplateKeys`), and a fixed `error` category. `env_key_drift` identifies differences; file/path failures use `env_path_invalid`, `env_file_not_found`, `env_file_unreadable`, `template_path_invalid`, `template_file_not_found`, or `template_file_unreadable`. Key values, file paths, file contents, and raw exceptions are not included. A drift result exits successfully unless `-FailOnDrift` is supplied; file or path errors return `ERROR` and a nonzero exit.

To check whether running containers use the images selected by the current Compose files and local image tags, run the read-only image check before an upgrade:

```powershell
.\scripts\check-self-hosted-image-drift.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml -ProjectName legacy -Json
```

It compares Compose's configured image references with `.Config.Image` on running project containers. When those references match, it also compares each container's image ID with the ID currently resolved by the corresponding local image reference. This detects a container still using an older image after a mutable tag such as `latest` has been updated locally. `MATCH` means both references and local image IDs match; either mismatch returns `DRIFT` with `image_drift`. `UNKNOWN` means the check could not complete or there are no running containers. Local-image lookup failures, timeouts, and invalid output use the fixed categories `local_image_inspect_failed`, `local_image_inspect_timeout`, and `local_image_inspect_invalid`.

JSON reports counts and a fixed error code without printing image references, image IDs, or raw Docker diagnostics. All Docker queries, including local-image inspection, share a 15-second budget by default; set `-QueryTimeoutSeconds` from 1 to 300 seconds to change it. The check does not pull images or change containers or services. It checks local Docker state only; it does not query a registry or verify image contents, registry freshness, or provenance.

Before changing the deployed version, retain the current `.env`/Compose files and tag the current signaling image if you may need an image rollback. Keep a single signaling replica because active sessions are held in memory. Stopping signaling during an upgrade ends active sessions. Update both clients when the signaling or input protocol changes.

```powershell
$envFile = "deploy/.env"
$composeFile = "deploy/docker-compose.yml"
$previousImageId = docker compose --project-directory deploy --env-file $envFile -f $composeFile images -q signaling | Select-Object -First 1
if (!$previousImageId) { throw "No current signaling image was found to retain for rollback." }
docker tag $previousImageId remoteassist-signaling:previous
notepad deploy/.env
```

Set `REMOTEASSIST_VERSION` to the new version in the selected env file and add any required environment keys. After signing in, the client Settings page displays the server version label compiled into the signaling binary from this value; it defaults to `local` when unset and is a declared build label, not a source SHA or proof of image provenance. The upgrade wrapper validates the effective configuration, creates and checks a PostgreSQL backup, then runs a read-only preflight to confirm the configured migration and runtime roles exist and can connect. A failed preflight makes no role or database changes and stops before building or stopping services; if a role is missing, complete the [existing-volume upgrade](#upgrade-an-existing-postgresql-volume) before retrying. After validation, backup and role preflight succeed, the wrapper builds the signaling image and warns immediately before stopping signaling that active sessions will be interrupted; clients must create or join a new session after signaling is available again. It then runs the one-shot migrator, starts services and waits for their health checks. That final Compose health wait defaults to 60 seconds; set `-HealthTimeoutSeconds` to a value from 1 through 300 to change the limit. If startup times out or fails, the upgrade stops at that stage and retains the verified backup, but services may already be partially running. You can add `-HealthCheckUrl https://remoteassist.example.com/healthz` to run an anonymous end-to-end HTTPS check after Compose health checks pass. The optional URL is validated before backup or service changes; the check uses normal TLS certificate validation, rejects redirects, and accepts only HTTP 200 with JSON `{"status":"ok"}`. If it fails, the command exits nonzero, retains the verified backup, and leaves any started services in place without automatic stop or rollback. Omitting `-HealthCheckUrl` preserves the existing Compose-only behavior. Migrations run in sorted filename order inside one PostgreSQL transaction; there are no automatic down-migrations. The default backup is written under `.local` with a unique name; it contains account, device and audit metadata, so restrict access and encrypt it for storage.

Use `-Plan` to preview the upgrade order and resolved backup target before starting. For example:

```powershell
.\scripts\upgrade-self-hosted.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml -BackupPath .\.local\legacy-pre-upgrade.dump -HealthTimeoutSeconds 120 -HealthCheckUrl https://assist.example.com/healthz -Plan
```

Plan mode lists configuration validation, backup and verification, the read-only PostgreSQL role preflight, image build, signaling stop, migrations, service startup and health wait, plus the optional HTTPS `/healthz` check when a URL is supplied. It resolves and displays the selected file paths and backup destination, but does not read environment-file contents or validate the effective Compose configuration; that validation runs only during a normal upgrade. It creates no backup, does not query Docker, changes no service or database, and sends no health request. The selected env and Compose files must exist, and an optional health-check URL must have valid syntax, for the plan to be displayed. The plan is informational and does not guarantee that the later upgrade will succeed.

Each Docker command in a normal upgrade has its own timeout. The default is 300 seconds; use `-DockerTimeoutSeconds` to select a value from 1 through 300 seconds. For example, preview an upgrade configured with 180-second Docker command limits and a 90-second health wait:

```powershell
.\scripts\upgrade-self-hosted.ps1 -DockerTimeoutSeconds 180 -HealthTimeoutSeconds 90 -Plan
```

The limit applies separately to the Docker Engine `info` check, PostgreSQL role preflight, signaling image build, signaling stop, database migration, and service start. A timeout stops the remaining upgrade stages and reports a fixed stage category: `docker_engine_query_timeout`, `postgres_role_preflight_timeout`, `signaling_image_build_timeout`, `signaling_stop_timeout`, `database_migration_timeout`, or `service_start_timeout`. The deployment-config verifier runs before these stages and has a separate 15-second Compose-render timeout. `-HealthTimeoutSeconds` controls only the final Compose health wait (60 seconds by default; range 1–300), independently of Docker command timeouts. Once the wrapper has created and verified a backup, later Docker timeouts retain that backup. The wrapper does not issue a compensating stop or automatically roll back migrations; depending on the timed-out stage, signaling may be partially stopped or services may be partially upgraded or running. The Engine `info` timeout occurs before the backup is created; role-preflight timeout occurs after backup verification but before build or service changes.

```powershell
.\scripts\upgrade-self-hosted.ps1
```

To allow up to 120 seconds for the final health wait:

```powershell
./scripts/upgrade-self-hosted.ps1 -HealthTimeoutSeconds 120
```

For another deployment, pass the same env and Compose files to the entire upgrade. Relative env/Compose paths are resolved from the repository root. `-BackupPath` optionally selects a backup destination; without it, the wrapper creates a timestamped file under `.local`.

```powershell
.\scripts\upgrade-self-hosted.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml -BackupPath .\.local\legacy-pre-upgrade.dump
```

If validation, backup, or role preflight fails, no service is stopped. If a later stage fails, follow the stage-specific recovery guidance, inspect the selected Compose project, and keep the verified backup. After migrations have run, use the documented [rollback and restore procedure](#rollback) appropriate to the target schema; migrations have no automatic down-migrations. The wrapper does not claim to have verified a real Docker upgrade on your host.

The upgrade above assumes the data volume already has the separate bootstrap, migration and runtime roles. An initialized volume from an older release still has its original `POSTGRES_USER` as the superuser and does not run the new image's initialization hook. Use the dedicated [existing-volume upgrade](#upgrade-an-existing-postgresql-volume) before starting the new signaling image.

### Upgrade an existing PostgreSQL volume

If you need to authenticate a received backup against a checksum obtained through an independent trusted channel, pass that 64-character SHA-256 to the verifier. Replace the placeholder with the separately supplied value; a digest copied from the same untrusted archive or sidecar does not establish independent trust:

```powershell
$backupArchive = "D:\EncryptedBackups\remoteassist-received.dump"
$trustedSha256 = "<64-hex SHA-256 from a separate trusted channel>"
.\scripts\verify-postgres-backup.ps1 -Archive $backupArchive -ExpectedSha256 $trustedSha256 -CheckArchiveContents
```

The verifier checks that the archive hash matches both its `.sha256` sidecar and the supplied fingerprint before running `pg_restore --list`. An invalid fingerprint or mismatch returns a fixed error and prevents the `pg_restore` check. Passing this check confirms the checksum match and, when requested, that the archive table of contents can be parsed; it does not prove that a full restore will succeed.

The PostgreSQL image's initialization scripts run only for an empty data directory. Changing `POSTGRES_USER`, `POSTGRES_PASSWORD`, or adding a role hook does not update an existing volume. Keep the existing `POSTGRES_USER` and `POSTGRES_PASSWORD` values unchanged: they are the real administrator credentials already stored in the cluster. Do not delete or recreate the volume.

First make an encrypted backup and retain its archive and `.sha256` sidecar together in access-restricted storage. Keep a copy of the current `deploy/.env` and the previous Compose files. Add distinct `MIGRATION_DB_USER`, `MIGRATION_DB_PASSWORD`, `SIGNALING_DB_USER`, `SIGNALING_DB_PASSWORD`, `MIGRATION_DATABASE_URL`, and `DATABASE_URL` values. Point both URLs at the existing `POSTGRES_DB`; do not put the administrator URL in `DATABASE_URL`.

```powershell
$backupArchive = "D:\EncryptedBackups\remoteassist-before-role-upgrade.dump"
\.\scripts\backup-postgres.ps1 -Output $backupArchive
\.\scripts\verify-postgres-backup.ps1 -Archive $backupArchive
.\scripts\verify-deploy-config.ps1
\.\scripts\upgrade-postgres-roles.ps1 -BackupArchive $backupArchive
```

The upgrade command defaults to `deploy/docker-compose.yml`. If the deployment uses a different Compose file, pass it explicitly; relative paths are resolved from the repository root. The selected file is used by both configuration validation and every subsequent Compose inspection, stop, PostgreSQL recreation, role migration, and signaling migrator command. The required `-BackupArchive` is resolved relative to the repository root and checked before any Docker operation: its adjacent `.sha256` sidecar must match its SHA-256, and the archive must have the PostgreSQL custom-format `PGDMP` signature. This verifies integrity relative to the sidecar only; it does not authenticate the backup source or prove that a full restore will succeed. Obtain the expected checksum separately through a trusted channel when you need source authentication, and keep the archive in access-restricted encrypted storage. The script checks that the env and Compose files exist before calling Docker or changing services. For a deployment stored under `tenants\legacy`, create and verify a backup from that same deployment, for example:

```powershell
$backupArchive = "D:\EncryptedBackups\legacy-pre-role-upgrade.dump"
\.\scripts\backup-postgres.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml -Output $backupArchive
\.\scripts\verify-postgres-backup.ps1 -Archive $backupArchive
.\scripts\verify-deploy-config.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml
\.\scripts\upgrade-postgres-roles.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml -BackupArchive $backupArchive
```

If signaling is running, the script warns immediately before stopping it that active RemoteAssist sessions will be interrupted; clients must create or join a new session after signaling is available again. If signaling is not running, it does not emit this warning or issue the stop command. The script then recreates only the PostgreSQL service with the updated environment, applies the idempotent role/schema ownership and ACL setup to the existing database, and builds and runs the one-shot migrator. It returns success only after the migration command succeeds. Provisioning changes the target database's `PUBLIC CREATE/TEMP` grants and takes ownership of approved relations in `public`; it refuses unrelated schemas, relations, indexes, routines, types, collations and large objects. Use a database and PostgreSQL cluster dedicated to RemoteAssist. Leave signaling stopped if any step fails; fix the reported condition or restore the retained configuration and backup before proceeding.

After successful role migration, start and check the remaining services:

```powershell
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --no-build
```

The script does not remove the old administrator role or drop any database. Keep its credentials for maintenance and for rollback to a pre-role-split image/configuration.

A previous image is usable only when its schema and protocol remain compatible with the already-applied migrations. An image from before the role split expects startup migrations through `DATABASE_URL`; for rollback to that image, restore the retained pre-upgrade Compose file and `.env` so it continues to use the original bootstrap account. Do not weaken the new signaling role to make that older image work.

`SESSION_ACTIVE_TTL` defaults to 8 hours from session creation (supported range 1 minute to 8 hours). This is separate from the five-minute legacy invitation code. Same-account direct sessions do not require that code. Both the server and Windows input gate enforce the active deadline.

## Rollback

If the previous image is compatible with the applied database schema, set `REMOTEASSIST_VERSION=previous` in `deploy/.env`, verify the effective config, then recreate only the signaling service:

```powershell
notepad deploy/.env
.\scripts\verify-deploy-config.ps1
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --no-build --no-deps signaling
```

This does not reverse database migrations. For an image released after the role split, keep the runtime and migration URLs on the current roles and database. A pre-role-split image also runs DDL through `DATABASE_URL`; roll it back only with the retained pre-upgrade Compose file and `.env` that use the original bootstrap identity. If an image cannot use the new schema, create a separate empty compatible database, restore the pre-upgrade dump there with `-DatabaseName`, then point `DATABASE_URL`, `MIGRATION_DATABASE_URL`, and `POSTGRES_DB` to that recovery database, verify the effective config, and run the one-shot migrator before starting a role-split image. `POSTGRES_DB` on an initialized volume does not create a database. Keep the previous database intact until rollback is accepted.

## Health Check

```powershell
.\scripts\status-self-hosted.ps1
.\scripts\status-self-hosted.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml
.\scripts\status-self-hosted.ps1 -RequireHealthy
.\scripts\status-self-hosted.ps1 -HealthCheckUrl https://remoteassist.example.com/healthz -RequireHealthy
.\scripts\status-self-hosted.ps1 -QueryTimeoutSeconds 15 -Json
scripts/status-self-hosted.ps1 -Json -RequireHealthy
curl https://remoteassist.example.com/healthz
```

The status command defaults to `deploy/.env` and `deploy/docker-compose.yml`; relative custom paths are resolved from the repository root. By default it prints human-readable status. Add `-Json` for machine-readable output with the overall result, per-service state and health, and optional endpoint-probe result; diagnostic errors are sanitized. Its separate `runtimeState` field is `RUNNING` when all required containers are present and at least one is running, `STOPPED` when they are all present and explicitly stopped, or `PARTIAL` when a required container is missing or a full stop cannot be confirmed. This field does not change the health classification: a fully stopped deployment remains `DEGRADED`. The status output also includes each container's `restartCount` from a read-only Docker inspect query (`unknown` in text or `null` in JSON if unavailable); this diagnostic does not affect the health classification. It also reports `oomKilled` from the same inspect query as `true` or `false`, or `unknown` in text/`null` in JSON if Docker does not provide a valid field. For a running core service with `oomKilled: true`, it adds a `container_oom_killed` warning with the service name to text and JSON `warnings`; a missing or `null` value does not warn. This advisory does not affect health classification or exit status. When the selected Compose project has more than one running `signaling` container, the result is `DEGRADED` because active sessions are held in each process's memory; keep one signaling instance. Stopped signaling containers do not count toward this warning. JSON output includes a `warnings` entry with code `multiple_signaling_replicas`; human-readable output shows the same warning. With `-RequireHealthy -Json`, the script writes the JSON result before returning a nonzero exit status for a degraded deployment. Without `-HealthCheckUrl`, it makes no HTTP health request and reports only the selected Compose services' state. When supplied, the URL must be an HTTPS `/healthz` endpoint; the probe is an anonymous GET that uses normal TLS certificate validation, does not follow redirects, and accepts only HTTP 200 with JSON `{"status":"ok"}`. The probe has an eight-second total deadline covering DNS resolution, request/response handling, and response-body reading. If the probe fails, human-readable output and the JSON `healthEndpoint` object include a fixed, sanitized failure category to help distinguish common causes; they never include the URL, response body, certificate details, or raw exception. A timeout or other probe failure marks the deployment `DEGRADED`; by default this is informational, while `-RequireHealthy` makes either a Compose or endpoint failure exit nonzero. The check is read-only and does not start or stop services. The same bounded probe is used by optional `-HealthCheckUrl` checks in the start and upgrade wrappers; if it fails, those commands exit nonzero but do not automatically stop or roll back services. A healthy result does not prove end-to-end client connectivity.

To include container start time and elapsed uptime in text or JSON status, add `-IncludeUptime`, for example:

```powershell
.\scripts\status-self-hosted.ps1 -IncludeUptime -Json
```

The optional `startedAtUtc` and `uptimeSeconds` fields come from the existing batched, read-only inspect query; they are `null` in JSON (or `unknown` in text) when the container is stopped or Docker returns an invalid start time. This is diagnostic information and does not change health classification or exit status. Omitting the switch preserves the existing output fields.

To include a read-only PostgreSQL backup freshness summary, opt in with `-IncludeBackupFreshness`:

```powershell
.\scripts\status-self-hosted.ps1 -IncludeBackupFreshness -BackupMaxAgeHours 24 -Json
.\scripts\status-self-hosted.ps1 -IncludeBackupFreshness -BackupDirectory D:\EncryptedBackups -BackupMaxAgeHours 48
```

Without `-IncludeBackupFreshness`, direct status-script invocations do not inspect backups. When enabled without `-BackupDirectory`, it checks the deployment root's `.local` directory, which is also the default output directory for `backup-postgres.ps1`. The interactive `manage-self-hosted.ps1` menu's Status action enables this read-only check by default; direct CLI use remains opt-in. The existing freshness checker accepts only its timestamped custom-format archives with a `PGDMP` signature and matching `.sha256` sidecar. JSON adds a fixed `backupFreshness` object; text adds a short status line. This is a recovery-material advisory: missing, stale, or unreadable backups do not change the service health result or `-RequireHealthy` exit behavior. The SHA-256 sidecar detects accidental changes, but does not authenticate the backup source or prove that a complete restore will succeed.

If a required core service container is currently running and its reported `restartCount` is 3 or higher, the status output adds the advisory `container_restart_count_high` warning with the service name and count. It also prints a `WARNING` line in text mode. This lifecycle counter can reveal recent instability after a service recovers; it does not change the deployment health result or exit status. Missing restart counts and stopped containers do not trigger it.

The Docker CLI preflight, Compose status query, and restart-count inspect share the `-QueryTimeoutSeconds` deadline (default 15 seconds). For example, add `-QueryTimeoutSeconds 15 -Json` for a machine-readable status check. If a Docker query exceeds the deadline, JSON mode returns the fixed `ERROR` result and a nonzero exit status; the checker omits raw Docker diagnostics and stops before later queries. These Docker calls are read-only; the timeout does not start, stop, or modify services.

With `-HealthCheckUrl`, a successful probe also reports the validated leaf certificate's `certificateExpiresUtc` and `certificateDaysRemaining` in text and the JSON `healthEndpoint` object when the runtime can read them. The UTC expiry comes from the same TLS handshake, without an extra request or weaker certificate validation. Unavailable or invalid metadata is `unknown` in text and `null` in JSON; it does not change health classification or exit status. Failed probes omit this metadata. These fields show the observed expiry, not a certificate-renewal guarantee. When a healthy probe has a readable expiry within 30 days, status adds the `https_certificate_expiring` warning and prints a `WARNING` line. This advisory leaves the deployment health result and exit status unchanged; missing metadata, failed probes, or more than 30 days remaining do not trigger it.

Signaling `/healthz` pings the configured identity store. PostgreSQL-backed deployments return HTTP 200 while the database is reachable and HTTP 503 when it is not. If `DATABASE_URL` omits `connect_timeout`, signaling uses two seconds for PostgreSQL connection establishment. This bounds the cancellation connection used by the PostgreSQL driver when a health request times out. A nonzero explicit URL value is preserved. Keep an explicit value at or below four seconds so the Compose probe can receive the response within wget's timeout. The loopback development server uses an in-memory identity store, so its health result does not indicate PostgreSQL readiness. A successful health check does not verify WebRTC media, direct P2P, TURN allocation, or public network reachability.

Coturn's container health check sends an unauthenticated STUN Binding request to its configured local `TURN_RELAY_IP:3478` UDP listener. `docker compose up --wait` waits for this response along with the other configured service health checks. A healthy result verifies listener responsiveness only. It does not verify TURN REST authentication, relay-port allocation, public firewall/NAT behavior, or media forwarding.

Compose checks signaling every 30 seconds. `depends_on: service_healthy` gates initial startup and does not restart an already-running signaling process when its database later becomes unhealthy. The endpoint recovers when PostgreSQL becomes reachable again. Active sessions are process-local. During graceful shutdown, signaling closes both WebSocket peers with a going-away frame, invalidates the in-memory session tokens and share code, then exits. Clients must create or join a new session after a restart. A forced process termination cannot send the graceful WebSocket close frame.

## Resource Snapshot

Inspect the selected deployment's running containers without changing services:

From the `manage-self-hosted.ps1` interactive menu, select **13. Show container resource snapshot (read-only)** for the same query. `HEALTHY` means only that the snapshot query succeeded; it does not mean the services are healthy.

```powershell
.\scripts\report-self-hosted-resources.ps1
.\scripts\report-self-hosted-resources.ps1 -EnvFile .\tenants\legacy\.env -ComposeFile .\tenants\legacy\docker-compose.yml -ProjectName remoteassist -QueryTimeoutSeconds 15 -Json
```

The helper defaults to `deploy/.env` and `deploy/docker-compose.yml`; relative paths resolve from the repository root. It queries the selected Compose project's running container IDs, then runs one `docker stats --no-stream` query. Both read-only queries share the `-QueryTimeoutSeconds` deadline (default 15 seconds, range 1–300). Each result includes the container name when safe to display, CPU percentage, memory usage and limit in bytes, memory-use percentage computed as usage divided by limit, and PID count. Text output shows the percentage; JSON exposes these as `containers[].name`, `cpuPercent`, `memoryUsageBytes`, `memoryLimitBytes`, `memoryUsagePercent`, and `pids`, with `containerCount` for the total. If the limit is unavailable or not positive, the percentage is `unknown` in text and `null` in JSON. It is a point-in-time diagnostic, not a capacity forecast, and does not change health classification.

`HEALTHY` and JSON `healthy: true` mean the resource snapshot was read successfully; they do not establish service health or predict available capacity. No running containers, a failed or timed-out query, or invalid output produces `ERROR`, a fixed error category and a nonzero exit status. The helper does not print container IDs or raw Docker diagnostics.

## Logs

Use the read-only helper to inspect the selected deployment. It defaults to the repository's `deploy/.env` and `deploy/docker-compose.yml`, shows the most recent 200 lines per service, and exits when those lines have been printed:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling
```

Pass one or more service names to narrow the output; omit `-Service` to show all Compose services. Use `-Follow` to keep streaming new output, or `-Tail` to choose a different positive number of recent lines:

```powershell
.\scripts\logs-self-hosted.ps1 -Service coturn,caddy -Tail 500 -Follow
```

Use `-Since` to limit logs to a recent relative duration. It accepts a positive integer followed by `s`, `m`, or `h`; when omitted, the default output is unchanged:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling -Since 30m -Follow
```

Use `-Until` to bound the other end of a relative time window. It accepts the same positive integer plus `s`, `m`, or `h` format as `-Since`; when both are supplied, each duration is interpreted relative to the current time and `-Since` must be strictly greater than `-Until`. A reversed or equal range is rejected before any Docker command runs; for example, `-Since 30m -Until 2h` is rejected, while `-Since 2h -Until 30m` selects logs from two hours ago through thirty minutes ago:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling -Since 2h -Until 30m
```

Omitting `-Until` preserves the existing output.

Add `-Json` for one compact JSON object per log line. Each object has a `line` field containing the same credential-redacted text as the normal output. JSON mode also works with `-Follow`, so records can be consumed as a JSON Lines stream:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling -Tail 200 -Json -Follow
```

Use `-Timestamps` to include each entry's timestamp supplied by Docker Compose; it works with plain text and JSON output, including `-Follow`:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling -Since 30m -Timestamps -Json -Follow
```

When omitted, the helper keeps Compose's default timestamp behavior.

Use `-NoColor` to suppress Compose's ANSI color codes, which is useful when saving logs or consuming JSON Lines:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling -Timestamps -NoColor -Json -Follow
```

`-NoColor` adds Compose's `--no-color` option and can be combined with `-Timestamps`. Omitting it preserves Compose's default color behavior.

Without `-Json`, the helper keeps its existing plain-text output. Service selection, `-Tail`, `-Since`, and `-Until` apply the same way in either output mode.

For a deployment with custom configuration files, pass both paths just as you do to the other self-hosted helpers. Relative paths are resolved from the repository root; absolute paths are also accepted:

```powershell
.\scripts\logs-self-hosted.ps1 -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml -Service signaling -Follow
```

The helper checks that the selected files exist, silently validates the effective deployment configuration, and confirms that Docker Engine is reachable before calling Compose. It runs the read-only `docker compose logs` operation only; it does not start, stop, or rebuild services. It redacts common credential fields in displayed output, including lines streamed by `-Follow`, without changing the container's stored logs; calling Compose directly bypasses this output masking. For lower-level troubleshooting, the equivalent direct Compose command is:

```powershell
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs --tail 200 -f signaling
```

The Docker Engine `info` check and each non-follow log query have a separate 30-second timeout by default. Set `-DockerTimeoutSeconds` from 1 through 300 to change the limit:

```powershell
.\scripts\logs-self-hosted.ps1 -Service signaling -DockerTimeoutSeconds 60
```

An Engine timeout returns `docker_engine_query_timeout` and prevents the Compose query; a non-follow log timeout returns `compose_logs_query_timeout`. Timeout errors do not display captured Docker diagnostics. `-Follow` remains a live stream with no total stream deadline; the initial Engine check is still bounded. The hard process timeout applies when Docker resolves to an executable; PowerShell function and `.cmd`/`.bat` compatibility shims use synchronous invocation.

## Backup

Before backup or restore, you can confirm which storage type backs the running PostgreSQL data directory:

```powershell
.\scripts\check-self-hosted-storage.ps1 -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml -ProjectName staging_one
```

The command inspects only the selected Compose project's running `postgres` container and its `/var/lib/postgresql/data` mount. Its JSON reports `storageType` (`volume`, `bind`, or `tmpfs`), `volumeName` for a named volume, `mountReadOnly`, and a fixed `error` category; it never displays the host path or raw Docker inspection output. A stopped PostgreSQL container, missing or ambiguous data mount, or ambiguous container selection returns an error and a nonzero exit code. This is a read-only location check: it does not create, remove, start, stop, or modify containers or volumes, and it does not test backup contents or recoverability.

By default, a `tmpfs` mount is reported as the storage location. Add `-RequirePersistentStorage` when a deployment check should fail if PostgreSQL data is mounted on `tmpfs`:

```powershell
.\scripts\check-self-hosted-storage.ps1 -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml -ProjectName staging_one -RequirePersistentStorage
```

In strict mode, `tmpfs` returns `ERROR` with `postgres_data_mount_ephemeral` and a nonzero exit; volume and bind mounts remain reportable. This option only rejects the known ephemeral mount type. It does not prove that a volume or bind mount is durable, protected from loss, or recoverable from backup.

Use `-RequireWritableStorage` to fail when Docker reports the PostgreSQL data mount as read-only:

```powershell
.\scripts\check-self-hosted-storage.ps1 -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml -ProjectName staging_one -RequireWritableStorage
```

This checks Docker's mount metadata and returns `postgres_data_mount_read_only` with a nonzero exit; it does not attempt a filesystem or database write. It is independent of `-RequirePersistentStorage`, which only rejects `tmpfs`; pass both switches when both conditions matter.

For monitoring, set `-MinimumAvailableSpaceBytes` and/or `-MinimumAvailableSpacePercent` to require free space on the PostgreSQL data filesystem. The percentage threshold accepts an integer from 0 to 100; `0` disables that threshold:

```powershell
.\scripts\check-self-hosted-storage.ps1 -MinimumAvailableSpaceBytes 10737418240
.\scripts\check-self-hosted-storage.ps1 -MinimumAvailableSpacePercent 15
```

When either threshold is positive, the read-only check runs `df -Pk /var/lib/postgresql/data` inside the already-running PostgreSQL container. It computes available-space percentage from the available and total 1024-byte block counts and rounds the reported percentage to two decimal places. JSON includes `availableSpaceBytes` and `minimumAvailableSpaceBytes` only when the byte threshold is enabled, and `availableSpacePercent` and `minimumAvailableSpacePercent` only when the percentage threshold is enabled; when both are enabled, both pairs are included. Each configured threshold must be met or the check returns `ERROR` with `postgres_data_space_below_minimum` and a nonzero exit. A query timeout, failure, or unrecognized output also fails with a fixed error. The Docker query shares the existing `-QueryTimeoutSeconds` budget. With both thresholds at `0`, no space query runs and the existing JSON fields and behavior are unchanged. This point-in-time filesystem reading does not reserve space or predict future growth.

Docker queries share a 15-second budget by default. Use `-QueryTimeoutSeconds 30` to choose another query budget from 1 to 300 seconds; after timeout, process cleanup may take up to 2 additional seconds. A timeout returns a fixed JSON error and nonzero exit without starting later queries.

```powershell
.\scripts\backup-postgres.ps1 -Output remoteassist-backup.dump
```

By default, backup and restore use `deploy/.env` and `deploy/docker-compose.yml`. When maintaining another deployment, pass its files explicitly; relative paths are resolved from the repository root, and absolute paths are also accepted:

```powershell
.\scripts\backup-postgres.ps1 -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml -Output .\.local\staging-backup.dump
.\scripts\restore-postgres.ps1 -Input .\.local\staging-backup.dump -EnvFile .\tenants\staging\.env -ComposeFile .\tenants\staging\docker-compose.yml
```

Both commands verify that the selected files exist before backup output or restore operations begin. They still validate the rendered Compose database settings and compare the running PostgreSQL/signaling container environment with that render, then bind database operations to the inspected PostgreSQL container ID. A custom path selects configuration; it does not bypass these checks.

The backup script validates the runtime and migration URLs against the configured Compose database, then writes a PostgreSQL custom-format archive with owners and ACLs omitted. It uses the bootstrap administrator credential inside the PostgreSQL container; passwords are not passed in process arguments. The archive stays binary through copy and validation, then replaces the destination atomically. After a successful publication, the script also reports the archive's SHA-256 for integrity comparison; this hash does not authenticate the backup's source. Keep backups access-restricted and encrypted. They contain account, device, token-hash and audit metadata. Older plain-SQL backups are not accepted by the hardened restore command.

Before maintenance, the wrappers compare the selected Compose render with its selected `.env` and inspect the database-related startup environment of the running PostgreSQL container and, if running, signaling. If you changed database settings, recreate the services through your reviewed deployment procedure and rerun the wrapper after verifying the effective configuration. The wrappers keep the inspected PostgreSQL container ID for later commands so a service-name lookup cannot silently select a different container. Local Docker-mock coverage and the hosted real-container fixtures, including their evidence limits, are recorded in the [database maintenance evidence](database.md#compose-maintenance-target-checks), the [2026-12-07 real-container drift report](g1-postgres-real-container-drift-progress-2026-12-07.md), and the [runtime preflight report](g1-postgres-container-drift-progress-2026-12-06.md).

## Restore

Restore a trusted custom archive only into an empty, dedicated RemoteAssist database. The target must not be shared with another application, and its `public` schema must contain only RemoteAssist objects. This requirement applies to both the configured database and a `-DatabaseName` recovery target. Before changing database roles or ownership, the restore script copies the archive into the PostgreSQL container and runs `pg_restore` without a database connection, parsing all archive entries while writing generated SQL to `/dev/null`. This rejects malformed or truncated contents before database changes. It then checks for public schema objects, large objects and application schemas, configures the roles, and uses `pg_restore --single-transaction --no-owner --no-acl` with the non-superuser migration role. `pg_restore` executes SQL as that restricted role; the archive is never passed through `psql` input, so psql backslash-command execution is unavailable. Restore failure rolls back the data transaction; the script does not drop an existing database. After a successful restore, it reapplies RemoteAssist schema ownership and runtime ACLs to the selected target; the one-shot migrator can then verify or apply migrations as needed.

When restoring into the database currently selected by `DATABASE_URL`, stop signaling first and keep it stopped for the full restore and post-restore validation. The wrapper checks whether signaling is running and refuses to restore the active database while it is. That check is a one-time snapshot, not a cross-process lock; do not run a concurrent Compose command that can start/recreate signaling during the restore. A restore into a separate `-DatabaseName` recovery database can run while signaling continues to serve the original database, provided the runtime container preflight passes. For rollback, create a separate empty database, restore the pre-upgrade custom archive there, then point `DATABASE_URL`, `MIGRATION_DATABASE_URL`, and `POSTGRES_DB` at that target, verify configuration, and run the one-shot migrator before recreating signaling. Keep the previous database available until the recovered service has been accepted.

```powershell
.\scripts\restore-postgres.ps1 -Input remoteassist-backup.dump
```

To restore the newest timestamp-named backup from the repository's `.local` directory, use `-Latest`. If backups are stored elsewhere, pass that directory explicitly; the script checks only files directly in the selected directory, does not search subdirectories, and requires the selected archive to have a valid matching `.sha256` sidecar before database changes:

```powershell
.\scripts\restore-postgres.ps1 -Latest
.\scripts\restore-postgres.ps1 -Latest -BackupDirectory 'D:\RemoteAssistBackups\staging'
```

If the selected directory has no timestamp-named archive or its SHA-256 sidecar is missing or invalid, restore stops before changing the database. Without `-BackupDirectory`, `-Latest` continues to use `.local`.

For an explicitly selected `-Input` archive, the default remains compatible with older archives that have no sidecar. To require an adjacent `.sha256` file with a valid matching hash before Docker copies the archive, add `-RequireChecksum`:

```powershell
.\scripts\restore-postgres.ps1 -Input .\.local\staging-backup.dump -RequireChecksum
```

`-Latest` already requires the matching sidecar, so `-RequireChecksum` is only needed for explicit input paths.

For a received archive, compare it with a 64-character SHA-256 obtained independently through a trusted channel before restoring:

```powershell
$trustedSha256 = "<64-hex SHA-256 from a separate trusted channel>"
.\scripts\restore-postgres.ps1 -Input .\.local\staging-backup.dump -RequireChecksum -ExpectedSha256 $trustedSha256
```

The supplied fingerprint must match the archive itself; the adjacent sidecar is still checked under the rules above. A sidecar from the same untrusted source is not independent trust. A mismatch fails before the archive is copied into PostgreSQL or restored; a match does not prove a complete restore will succeed.

For an isolated recovery database, create an empty, dedicated database that will contain only RemoteAssist objects, and provide its name explicitly. Signaling can continue using its configured database during this restore:

```powershell
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec -T postgres sh -c 'export PGPASSWORD="$POSTGRES_PASSWORD"; exec createdb --no-password --username="$POSTGRES_USER" remoteassist_restore'
.\scripts\restore-postgres.ps1 -Input remoteassist-backup.dump -DatabaseName remoteassist_restore
```

After validating the restored data, set `DATABASE_URL`, `MIGRATION_DATABASE_URL`, and `POSTGRES_DB` to `remoteassist_restore`, run `scripts/verify-deploy-config.ps1`, then run `docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps signaling-migrate` before recreating signaling. Keep the previous database intact until recovery is accepted. `POSTGRES_DB` only initializes a new PostgreSQL data volume and changing it does not create this database; the `createdb` command above does that explicitly.

## P2P and TURN Fallback Verification

Before connecting a second device, a signed-in client can open **Settings → Connection service → Test TURN relay** and start a one-time local check. It uses the current service's authenticated ICE configuration and short-lived TURN credentials to test a temporary relay-only WebRTC connection, then closes the temporary connection. This creates a small amount of TURN traffic and may incur provider charges. It does not create a RemoteAssist session, capture screen or audio, or send remote input. A pass confirms only that this client completed this local relay check at that time; it does not verify another device, public NAT/firewall reachability, or media forwarding between real peers. Continue with the two-client checks below for those paths.

1. Test two clients on a permissive LAN and confirm the UI shows `P2P`.
2. Test clients behind restrictive NAT or block direct UDP between them and confirm the UI shows `TURN Relay`.
3. Confirm no screen content, keyboard content, token, or TURN secret appears in logs.

Firewall rules, cloud security groups, DNS, TLS, and real server deployment are manual steps and are NOT VERIFIED in this workspace.
