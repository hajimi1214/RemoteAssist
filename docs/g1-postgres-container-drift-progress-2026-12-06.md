# G1 PostgreSQL container configuration drift — 2026-12-06

## Scope and finding

Task `G1-OPS-CONTAINER-DRIFT-01` follows the current-render check recorded in the [maintenance configuration report](g1-maintenance-effective-config-progress-2026-12-06.md). That earlier check confirmed the selected env file matched the Compose configuration Compose would create. It did not detect a running PostgreSQL or signaling container that had been created earlier with different database settings.

For example, after an operator changes `.env` without recreating the services, the new Compose render can match the file while `docker compose exec postgres` still runs a command inside the old container. A backup or restore could then use a runtime different from the configuration just validated.

## Change

The backup and restore wrappers now perform a runtime preflight after validating the selected env file against the current maintenance-profile Compose render and before creating backup output/locks, resolving a restore archive, probing the active signaling service, or running database/archive commands.

- The preflight discovers service container IDs using the selected Compose project and service names, then inspects each container's status and startup environment.
- It requires exactly one running PostgreSQL container and compares seven database-related `Config.Env` fields with the current render: `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `MIGRATION_DB_USER`, `MIGRATION_DB_PASSWORD`, `SIGNALING_DB_USER`, and `SIGNALING_DB_PASSWORD`.
- If signaling is running, there must be at most one instance and its `DATABASE_URL` must match the current render. Exited or dead signaling containers count as stopped; transitional or otherwise unverifiable states fail closed.
- Environment values are captured and compared in memory with ordinal, case-sensitive matching. Inspect output and credential-bearing stderr are not written to logs; diagnostics identify the service/configuration category without including environment values, URLs, passwords, or inspect JSON.
- The PostgreSQL container ID that passed preflight is used for every later PostgreSQL `docker exec`, `docker cp`, and temporary-archive cleanup. A replacement container cannot be selected implicitly by a later service-name lookup.

The Compose status and inspect commands follow the documented [`docker compose ps`](https://docs.docker.com/reference/cli/docker/compose/ps/) and [`docker inspect`](https://docs.docker.com/reference/cli/docker/inspect/) interfaces.

## Regression evidence

**PASS — local PowerShell and Docker-mock fixtures.** The maintenance fixture retains the existing 48 configuration fault cases across four entry conditions (192 rejection assertions). Its new runtime matrix checks seven PostgreSQL field mismatches, signaling URL drift, missing or multiple PostgreSQL containers, multiple signaling containers, stopped/paused/transitional states, inspect failures, malformed JSON, empty or incomplete environment lists, case mismatches, and duplicate variables. Each drift fault is exercised through backup and restore and must fail before creating output/lock directories, resolving a missing restore path, copying archives, probing/altering the database, or executing database commands. Output and recorded command arguments are checked for credential/URL/inspect-data leakage.

Matching configuration continues through the mocked backup and restore paths. The tests verify that PostgreSQL operations use the exact container ID inspected during preflight, that a running signaling service still blocks restoration into the active database, and that exited/dead signaling containers permit restore without reading their historical environment. A separately named recovery database remains supported while signaling serves the configured database.

| Check | Result | Scope |
|---|---|---|
| `pwsh -NoLogo -NoProfile -File scripts/test-postgres-maintenance.ps1` | **PASS** | Existing maintenance/configuration regression set plus the runtime drift matrix; all Docker database operations in the fixture use synthetic settings and a mock CLI. |
| `pwsh -NoLogo -NoProfile -File scripts/test-deploy-config.ps1` | **PASS** | Synthetic deployment configuration and real Compose configuration rendering; no services or database were started. |
| PowerShell AST parser for six maintenance/deployment scripts | **PASS** | `postgres-maintenance.ps1`, backup/restore wrappers, maintenance/deployment fixtures, and deployment verifier. |
| `git diff --check` | **PASS** | Working diff at the local verification point. |
| [GitHub Actions run 47654134585](https://github.com/hajimi1214/RemoteAssist/actions/runs/47654134585) | **PASS — Success, 8/8 jobs** | Exact source commit `67731869df347a0096384b66e43a1164f54d1336`. The visible run summary lists `frontend`, `server`, `component-inventory`, `rust-audit`, `desktop-windows`, `windows-installer`, `compose`, and `deployment-validation` as completed. Detailed step logs require sign-in and were not inspected, so no additional per-step CI claims are made. |

No real Docker service or PostgreSQL database was started for this task, and no deployment credentials or operator data were read.

The public run summary displayed one workflow warning: `actions/upload-artifact` declares Node.js 20, which GitHub is deprecating, so the runner forced Node.js 24. The run still completed successfully; the warning is recorded for future workflow maintenance and was not part of this task's source changes.

## Limits and operational requirement

The preflight verifies the environment recorded when the selected container was created. It does not prove that an initialized PostgreSQL data volume has the expected roles, passwords, database contents, or historical data target. No live stale-container scenario was run; the runtime behavior is covered with the Docker CLI mock only.

The signaling check is a one-time snapshot, not a cross-process Compose lock. When restoring the database currently selected by `DATABASE_URL`, the operator must keep signaling stopped for the entire restore and post-restore validation; a concurrent Compose command could otherwise start signaling after preflight. The wrapper does not prevent another process from changing service state.

G1 remains **IN PROGRESS**. This task does not satisfy the two-Windows LAN acceptance gate, establish public deployment or P2P/TURN behavior, start G2, or publish a Release.
