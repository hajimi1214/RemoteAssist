# RemoteAssist Public Deployment

For ECS, see the [Alibaba Cloud game streaming deployment and acceptance guide](../docs/aliyun-game-deployment.md).

## Start

```powershell
Copy-Item deploy/.env.example deploy/.env
notepad deploy/.env
.\scripts\start-self-hosted.ps1
```

The script validates the selected environment and Compose files, starts and waits for PostgreSQL, performs a read-only check that the configured migration/runtime roles exist and can connect, builds signaling, runs the one-shot migrator, then starts and waits for signaling, Coturn and Caddy. If the role check cannot complete, startup stops; if a role is missing or cannot connect with the configured settings, it reports that condition before building or migrating. It never upgrades roles or changes database data. Both paths default to `deploy/.env` and `deploy/docker-compose.yml`; relative paths passed with `-EnvFile` or `-ComposeFile` are resolved from the repository root. For example, use `-EnvFile D:\RemoteAssist\production.env` to keep the deployment environment outside the checkout.

The script does not provision or upgrade an existing PostgreSQL volume. For a volume created by an older deployment, follow the explicit [existing-volume upgrade procedure](../docs/public-server-deployment.md#upgrade-an-existing-postgresql-volume) before using this start command.

## Diagnose deployment configuration

Run the same synthetic validation suite used by CI with:

`pwsh -NoProfile -File scripts/test-deploy-config.ps1`

The suite prints a redacted environment summary (PowerShell version/edition, runner type, Docker Compose version, and names—but never values—of inherited deployment overrides), followed by scenario results. To narrow a failure, run it with `-AclOnly`, `-DockerTimeoutOnly`, `-PublishedPortsOnly`, `-ContainerNameOnly`, `-CaddyPortsOnly`, or `-CaddyDataMountOnly`. Review the diagnostic output for local paths before sharing it.
It also reads the deployment-validation runner, shell, and command from `.github/workflows/ci.yml` and prints them beside the local platform and selected suite scope, making hosted/local differences visible without inspecting environment-variable values.

Use this command for initial startup or to start the same deployed version after shutdown. For a version upgrade, follow the dedicated [upgrade procedure](../docs/public-server-deployment.md#upgrade) so signaling is stopped before migrations and the database backup and rollback steps are completed.

`POSTGRES_USER` and `POSTGRES_PASSWORD` are the PostgreSQL bootstrap administrator credentials. Keep them available for maintenance, backup and restore. Signaling uses the separate `SIGNALING_DB_USER` credentials in `DATABASE_URL`; this role has only the table and column permissions required by the API. The one-shot `signaling-migrate` service alone receives `MIGRATION_DATABASE_URL` and `SIGNALING_DB_USER`. It applies migrations and grants the runtime ACLs before signaling starts. The long-running signaling process checks the migration versions and exits if they are missing; it never applies DDL itself.

Compose isolates PostgreSQL and the one-shot migrator on the internal `database` network. Caddy and signaling share the proxy network, while Caddy has no direct network path to PostgreSQL. Coturn remains on its separate TURN relay network. Signaling is the only long-running service attached to both the database and proxy networks.

For an existing PostgreSQL volume, do not expect the image initialization script to update roles. Keep the existing bootstrap username and password, add the migration/runtime role settings to `deploy/.env`, back up the database, and follow the explicit [existing-volume upgrade procedure](../docs/public-server-deployment.md#upgrade-an-existing-postgresql-volume).

## Stop

```powershell
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down
```

## Logs

```powershell
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f signaling
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f coturn
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f caddy
```

## Backup

```powershell
.\scripts\backup-postgres.ps1
```

Without `-Output`, each successful run writes a unique archive under the repository's ignored `.local` directory, named `remoteassist-backup-<UTC timestamp>-<random id>.dump`, plus a matching `.sha256` sidecar. Old backups are not automatically deleted. Copy archives you need to retain to an access-restricted, encrypted location; `.local` is local working storage, not a retention or encryption policy.

To deliberately maintain a fixed destination, pass `-Output` explicitly:

```powershell
.\scripts\backup-postgres.ps1 -Output remoteassist-backup.dump
```

A successful explicit-path backup also creates `remoteassist-backup.dump.sha256`. Keep and copy the `.sha256` file alongside the archive. Reusing an explicit output path atomically replaces that archive only after the new archive is validated. When a sidecar is present, restore checks its SHA-256 format and value before any restore operation and stops if either is invalid or does not match. Older backups without a sidecar remain supported. SHA-256 detects accidental corruption; it does not authenticate who created the backup or replace encryption.

## Restore

```powershell
.\scripts\restore-postgres.ps1 -Latest
```

`-Latest` selects the newest timestamped default backup in the repository's ignored `.local` directory and verifies its `.sha256` sidecar before restoring. To restore a specific archive instead, pass its path with `-Input`, for example `-Input remoteassist-backup.dump`. Explicit `-Input` also supports older archives that do not have a checksum sidecar.

Restore a trusted custom archive into an empty, dedicated RemoteAssist database. Stop signaling before restoring into the database selected by the current `DATABASE_URL`. When `-DatabaseName` selects a separate recovery database, signaling may continue serving the current database. The recovery database must also be dedicated, and its `public` schema must contain only RemoteAssist objects. See the [database operations guide](../docs/database.md) for the transaction and backup-file handling behavior.

The restore script restores the custom-format archive with `pg_restore` under the non-superuser migration role, then reapplies RemoteAssist schema ownership and runtime role grants to the selected target. Restoring into the active `DATABASE_URL` database is refused while the Compose signaling service is running. Restores into a separate recovery database leave the current service database available. Archive input is never passed through `psql`; older plain-SQL backups are rejected. The provisioner takes ownership of all relations in `public` and revokes database-level `CREATE` and `TEMP` from `PUBLIC`.

## Health

```powershell
curl https://remoteassist.example.com/healthz
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

The signaling health endpoint pings its configured identity store. It returns HTTP 200 when PostgreSQL is reachable and HTTP 503 when the database cannot be reached. When `DATABASE_URL` omits `connect_timeout`, signaling adds a two-second PostgreSQL connection-establishment timeout so health failures return within the Compose probe window. An explicit nonzero `connect_timeout` in the URL is preserved. Keep an explicit value at or below four seconds to let the Compose probe receive the HTTP response within its wget timeout. In loopback development mode, readiness covers the in-memory store instead. This endpoint does not verify WebRTC media, P2P, or TURN allocation.

The Caddy container health check runs `caddy validate` against the mounted Caddyfile and its configured domain. It detects invalid Caddy configuration but does not verify external DNS, certificate issuance, firewall reachability, or an end-to-end HTTPS request. Check the configured public `/healthz` URL separately after deployment. Coturn allocation and external relay reachability also require a client-side TURN test.

The Coturn health check sends a STUN Binding request to `TURN_RELAY_IP:3478` over UDP. It verifies that the local listener responds. It does not verify TURN REST credentials, relay allocation, firewall/NAT mapping or an external media path.

Compose polls the signaling health check every 30 seconds. Its `depends_on: service_healthy` condition gates startup only. Docker Compose does not restart an already-running signaling container solely because its health status changes to unhealthy. After PostgreSQL recovers, the endpoint should return healthy again without restarting signaling. Check `docker compose ps` when diagnosing startup or recovery.

Open TCP `80`, `443`, and `3478`, plus UDP `3478` and `49152-49200` on the server firewall and cloud security group.
