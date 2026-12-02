# RemoteAssist Public Deployment

For ECS, see the [Alibaba Cloud game streaming deployment and acceptance guide](../docs/aliyun-game-deployment.md).

## Start

```powershell
Copy-Item deploy/.env.example deploy/.env
notepad deploy/.env
./scripts/verify-deploy-config.ps1
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait postgres
docker compose --env-file deploy/.env -f deploy/docker-compose.yml build signaling
docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps --entrypoint /signaling-migrate signaling
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --no-build
```

The final `--wait` checks the health of PostgreSQL, signaling, Coturn and Caddy before the command returns.

The explicit migration command validates the database before signaling is started. Signaling also runs the same embedded, advisory-locked migrations during startup, so a later service restart safely checks for unapplied migrations. For version upgrades, configuration changes, and rollback limits, follow the [deployment upgrade procedure](../docs/public-server-deployment.md#upgrade).

Compose isolates PostgreSQL on an internal `database` network shared only with signaling. Caddy and signaling share the proxy network, while Caddy has no direct network path to PostgreSQL. Coturn remains on its separate TURN relay network. Signaling is the only service attached to both the database and proxy networks.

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
.\scripts\backup-postgres.ps1 -Output remoteassist-backup.sql
```

## Restore

```powershell
.\scripts\restore-postgres.ps1 -Input remoteassist-backup.sql
```

Restore into an empty database after stopping the signaling service. See the [database operations guide](../docs/database.md) for the transaction and backup-file handling behavior.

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
