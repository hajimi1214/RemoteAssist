# Database

The canonical PostgreSQL migrations live in `server/internal/database/migrations` and are embedded by the Go migration command. Matching SQL files are mirrored in `server/migrations` for deployment inspection. Migration tests verify the mirrored copies stay identical. Migrations execute in sorted filename order in one PostgreSQL transaction under an advisory lock. The runner records applied versions and provides no automatic down-migration.

## Database roles

`POSTGRES_USER` and `POSTGRES_PASSWORD` are the bootstrap superuser created by the official PostgreSQL image. Keep them for database administration and backup/restore tools; this role retains database ownership. The `MIGRATION_DB_USER` role is a non-superuser that owns the RemoteAssist `public` schema objects and is used only by `signaling-migrate` through `MIGRATION_DATABASE_URL`. The long-running service connects with the separate `SIGNALING_DB_USER` in `DATABASE_URL`; this role owns neither the database nor application objects and has no schema `CREATE`, superuser, role-management, database-creation, temporary-table or replication rights.

The runtime ACL is limited to the current API: read users, devices, refresh tokens and migration versions; insert users without setting the `role` column; insert tokens, devices and audit logs; update token revocation and the device fields required for registration, notes, heartbeat and revocation. It has no `DELETE` permission and no permission on `remote_sessions`, which currently has no PostgreSQL-backed API. When a migration adds runtime SQL access to a table or column, update and review the grant list as part of that migration.

The PostgreSQL image hook creates the two non-superuser roles only on a new volume. For an existing data volume, keep the existing bootstrap username/password, back up first, stop signaling and run `scripts/upgrade-postgres-roles.ps1`; see the [existing-volume upgrade instructions](public-server-deployment.md#upgrade-an-existing-postgresql-volume). Do not rely on changing `POSTGRES_USER` or the init script to modify an initialized cluster.

Run `scripts/test-postgres-maintenance.ps1` to exercise local dump-header and Compose database-target validation without connecting to PostgreSQL.

Migration 003 adds case-insensitive unique indexes for usernames and email addresses after the existing migration 002 adds user roles. It checks for case-folded duplicates before creating the indexes and fails with an actionable error without renaming or deleting accounts if conflicts exist. Normalize or resolve any such legacy accounts before retrying deployment.

Migrations 001–003 were exercised through the Go migration runner against a temporary PostgreSQL 18.2 Windows server bound only to `127.0.0.1`. Clean repeat application, case-insensitive uniqueness, separate legacy duplicate username/email preflight failures, and transactional rollback without partial schema changes were checked. On 2026-11-30, before role separation, an isolated Docker Compose PostgreSQL 16.16 instance applied all three migrations during signaling startup and restored migration records and a disposable API account into a separate recovery database. The current Compose flow runs the separate one-shot migrator first; automated role-isolation and restore checks are tracked in the verification matrix. Production deployment and operator-owned infrastructure remain unverified.

## Tables

- `users`: id, username, email, password_hash, created_at, updated_at, disabled_at
- `devices`: id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at
- `refresh_tokens`: id, user_id, token_hash, expires_at, revoked_at, created_at
- `remote_sessions`: id, host_device_id, controller_device_id, connection_code, status, transport_type, created_at, expires_at, ended_at
- `audit_logs`: id, user_id, device_id, event_type, metadata_json, created_at

The database must not save screen content, screenshots, video, keyboard content, plaintext passwords, complete access or refresh tokens, certificates, TURN secrets, or TURN passwords.

## Migration

`scripts/migrate-db.ps1` is a standalone migration runner, not a first-run provisioning path. The PostgreSQL database and both `MIGRATION_DB_USER` and `SIGNALING_DB_USER` roles must already exist before it runs. For a new Compose deployment, follow the [first-deployment steps](public-server-deployment.md#start): initialize the PostgreSQL volume so its image hook creates the roles, then run the one-shot `signaling-migrate` service. For an older initialized volume that lacks the split roles, first follow the [existing-volume role upgrade](public-server-deployment.md#upgrade-an-existing-postgresql-volume) with `scripts/upgrade-postgres-roles.ps1`.

```powershell
$env:MIGRATION_DATABASE_URL="postgres://remoteassist_migrator:replace-with-random-migration-password@localhost:5432/remoteassist?sslmode=disable"
$env:SIGNALING_DB_USER="remoteassist_app"
.\scripts\migrate-db.ps1
```

Docker deployment:

```powershell
docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps signaling-migrate
```

The migration role and runtime role must already exist and be distinct from the bootstrap superuser. The migration command applies DDL through `MIGRATION_DATABASE_URL`, then reconciles the least-privilege ACL for `SIGNALING_DB_USER`. The signaling service receives only `DATABASE_URL`; it performs a read-only version check on startup and exits if required migrations are missing.

Deployment database names must not contain `=` or start with `postgres://` or `postgresql://`. libpq treats those values as connection strings during PostgreSQL initialization, so the deployment verifier rejects them.

### Compose maintenance target checks

For Compose verification and maintenance, URL authority/path must be the sole source of host, port, credentials and database selection. Query names are case-sensitive and may appear once after decoding: `sslmode`, `sslcert`, `sslkey`, `sslrootcert`, `sslinline`, `sslsni`, `connect_timeout`, `application_name`, and `fallback_application_name`. Other options, query overrides, duplicates, malformed/empty fields, fragments and paths normalized differently by PowerShell and Go are rejected before backup/restore operations. This policy does not narrow the Go driver's general DSN support; it keeps maintenance target selection consistent with the service. TLS values and certificate files still require normal driver/runtime validation.

Before backup or restore, the maintenance scripts render the current Compose configuration with the selected deployment env file and maintenance profile, then compare the effective PostgreSQL, signaling and migration database settings with that file. Service and environment keys are matched with exact case, consistent with Compose and Linux environment names. They then inspect the containers in that same Compose project. Maintenance requires exactly one running PostgreSQL container, compares its seven database-related environment values to the validated render, and compares `DATABASE_URL` when signaling is running. Exited/dead signaling containers count as stopped; uncertain states fail closed. A mismatch fails before backup output/locking, restore archive resolution, archive copy or database operations. All subsequent PostgreSQL `exec`, archive copy, and cleanup operations target the inspected PostgreSQL container ID.

These checks compare container creation-time environment, not the initialized volume's actual roles, passwords, database contents or historical target. The local maintenance suite uses a Docker CLI mock for a broad fault matrix; hosted run `47772305801` completed successfully in 11m06s with 8/8 jobs passing for source `f4323e6c128d25a20dc31d931c05e7f8ac459a54`. Its Compose job `146471379570` passed two representative real-container drift fixtures through backup and restore, plus the matching restore/API, recovery and cleanup steps listed on the public job summary. Detailed step logs require sign-in, so the individual markers were not independently inspected. Before/after snapshots of selected state do not establish zero Docker exec/copy calls or prove that no read-only/database connection was attempted. The test does not verify initialized-volume contents. For a restore into the active database, stop signaling and keep it stopped through the entire restore and post-restore validation. The wrapper's signaling check is a snapshot, not a cross-process Compose lock; a concurrent deployment command could start signaling after preflight. See the [real-container drift report](g1-postgres-real-container-drift-progress-2026-12-07.md), the [2026-12-06 Compose render report](g1-maintenance-effective-config-progress-2026-12-06.md), and the [runtime preflight report](g1-postgres-container-drift-progress-2026-12-06.md) for evidence and limits.

The standalone migration wrapper throws when Go exits unsuccessfully and restores the caller's directory. It uses Go selected on PATH, falling back to the default Windows installation directory. Database initialization errors in both migration and signaling startup use safe stage-specific guidance instead of printing the connection URL or driver option values. See the [G1 recovery report](g1-recovery-and-request-boundaries-progress-2026-12-06.md) for regression evidence and scope.

Direct-session WebSocket ownership revalidation uses a shared two-second context for its user/device reads and fails closed on errors or cancellation. A slow identity store can therefore end a direct session. Hosted CI covers actual `users`/`devices` lock waits, both WebSocket writer exits and socket cleanup before unlock, and production-query recovery afterward; see the [PostgreSQL fault-test evidence](g1-postgres-revalidation-fault-progress-2026-12-06.md). This application budget does not establish a hard wall-clock cutoff under an established PostgreSQL network blackhole: the pinned Go driver cancels through a separate request. Blackhole timing and native cleanup remain unverified; see the [revalidation report](g1-session-revalidation-deadline-progress-2026-12-06.md).

## Backup

```powershell
.\scripts\backup-postgres.ps1 -Output remoteassist-backup.dump
```

The script takes the database named by `DATABASE_URL` after validating that both runtime and migration URLs target the configured Compose database. It creates a PostgreSQL custom-format archive with `--no-owner --no-acl`, using the separate bootstrap administrator credential, writes it inside the PostgreSQL container, copies the binary archive without text decoding, validates its `PGDMP` signature and `pg_restore --list` contents, then atomically replaces the requested output. It locks the destination through verification and replacement; a zero-byte sidecar `.lock` marker remains for coordination between PowerShell sessions. The archive contains account, device, token-hash and audit metadata. Store it in an access-restricted, encrypted backup location and keep it out of Git. Older plain-SQL backups are not accepted by the restore script.

## Restore

```powershell
.\scripts\restore-postgres.ps1 -Input remoteassist-backup.dump
```

Stop signaling before restoring into the database selected by the current `DATABASE_URL`. A restore to a separate database selected with `-DatabaseName` can run while signaling continues to serve the current database. In either case, the target must be empty and dedicated to RemoteAssist; a selected recovery target has the same requirement. Before any database mutation, the script copies the archive into the PostgreSQL container and runs `pg_restore` without a database connection, parsing all archive entries while writing generated SQL to `/dev/null`. This catches malformed or truncated archive contents before role or ownership changes. It then checks public-schema catalog dependencies, large objects and non-system schemas before provisioning; the role provisioner repeats the checks and rejects unapproved tables, indexes, routines, types, collations and other unsupported public objects. Only restore custom archives from a trusted source: `pg_restore` executes SQL as the restricted migration role, while archive input is never passed through the `psql` command interpreter and psql shell/meta-commands such as `\!` are not accepted. The script pre-creates the migration/runtime roles, restores with `pg_restore --single-transaction --no-owner --no-acl`, then reapplies and verifies runtime ACLs. Restore errors roll back the transaction; the script does not drop or clean an existing database. For a recovery database, set `DATABASE_URL`, `MIGRATION_DATABASE_URL`, and `POSTGRES_DB` to that database, run the verifier and migrator, then recreate signaling. Changing `POSTGRES_DB` on an initialized volume does not create a database; use `createdb` first.
