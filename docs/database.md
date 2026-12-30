# Database

The canonical PostgreSQL migrations live in `server/internal/database/migrations` and are embedded by the Go migration command. Matching SQL files are mirrored in `server/migrations` for deployment inspection. Migration tests verify the mirrored copies stay identical. Migrations execute in sorted filename order in one PostgreSQL transaction under an advisory lock. The runner records applied versions and provides no automatic down-migration.

## Database roles

`POSTGRES_USER` and `POSTGRES_PASSWORD` are the bootstrap superuser created by the official PostgreSQL image. Keep them for database administration and backup/restore tools; this role retains database ownership. The `MIGRATION_DB_USER` role is a non-superuser that owns the RemoteAssist `public` schema objects and is used only by `signaling-migrate` through `MIGRATION_DATABASE_URL`. The long-running service connects with the separate `SIGNALING_DB_USER` in `DATABASE_URL`; this role owns neither the database nor application objects and has no schema `CREATE`, superuser, role-management, database-creation, temporary-table or replication rights.

The runtime ACL is limited to the current API: read users, devices, refresh tokens and migration versions; insert users without setting the `role` column; insert tokens, devices and audit logs; update token revocation and the device fields required for registration, notes, heartbeat and revocation. It has no `DELETE` permission and no permission on `remote_sessions`, which currently has no PostgreSQL-backed API. When a migration adds runtime SQL access to a table or column, update and review the grant list as part of that migration.

The PostgreSQL image hook creates the two non-superuser roles only on a new volume. For an existing data volume, keep the existing bootstrap username/password and create a backup first. Run `scripts/upgrade-postgres-roles.ps1 -BackupArchive <archive-path>`; the script requires this explicit archive and validates its adjacent `.sha256` sidecar and PostgreSQL custom-archive `PGDMP` signature before any Docker operation. A match checks file integrity against the sidecar, but does not authenticate the backup's source or prove that a full restore will succeed. Keep the backup and sidecar together in access-restricted, encrypted storage. See the [existing-volume upgrade instructions](public-server-deployment.md#upgrade-an-existing-postgresql-volume). Do not rely on changing `POSTGRES_USER` or the init script to modify an initialized cluster.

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

## Connection cancellation and uncertain results

Direct-session WebSocket ownership revalidation shares one cooperative two-second context across its user/device reads and fails closed on errors or cancellation. A slow identity store can therefore end a direct session. Connections created by [`identity.OpenPostgres`](../server/internal/identity/postgres_store.go), including the migration command's pool, use pq v1.10.9 plus the local `remoteassist-bounded-cancel-1` extension and a private per-connection owner. The owner poisons an established connection as soon as cancellation wins, makes at most one shared CancelRequest attempt with a fresh independent deadline capped at one second, then closes the original primary socket regardless of cancellation-request success. That graceful budget is separate from the application query budget; neither defines a hard end-to-end service deadline. An opening cancellation does not send a CancelRequest before backend identity exists.

The existing URL/DSN, TLS/authentication, default connection timeout and safe startup-error behavior remain in place. Each new physical connection reads the current PG environment, with explicit DSN values retaining precedence. Rows and result-set drain, prepared and legacy/COPY statements, and the retained transaction context through Commit/Rollback are covered by the adapter. Healthy completed operations may reuse the connection; poisoned ones cannot. A contextless operation with a live, unbounded original context gains no arbitrary timeout. The [provenance maintenance instructions](../server/third_party/libpq-provenance/README.md) document the local patch and its explicit nested-module checks.

Cancellation does not establish whether a write or COMMIT was applied remotely. A call admitted before cancellation can send its SQL after the auxiliary CancelRequest reached an idle backend. The adapter returns a context-classified cancellation rather than exposing `driver.ErrBadConn` as a retry signal after I/O may have occurred; callers must not automatically replay an uncertain write. No new database setting, PostgreSQL connection-check parameter or schema change is needed for this behavior.

The [original responsive-lock evidence](g1-postgres-revalidation-fault-progress-2026-12-06.md) and [failed blackhole baseline](g1-postgres-blackhole-baseline-progress-2026-12-07.md) retain their historical scope. The mandatory isolated-PostgreSQL step for source `dc1da8b345ecf9eec85740f3f12caf7be240a02a` succeeds in run `47880876877`; the public strict verdict shows two writers closed and runtime `InUse=0` with the blackhole still enabled and no proxy forwarding or early closure. The [repair report](g1-postgres-bounded-cancel-progress-2026-12-07.md) records direct observations, the committed gates supporting before-unlock cleanup/shared-eight-second/recovery/no-SKIP conclusions, executable maintainer checks and COPY observation limits. The exact-source workflow completes with all eight jobs passing, including isolated Compose and deployment validation. Operator-owned production databases, native cleanup, physical Windows pairs and public infrastructure remain unverified.

## Backup

```powershell
.\scripts\backup-postgres.ps1
```

When `-Output` is omitted, every successful run creates a unique archive under the repository's ignored `.local` directory using the form `remoteassist-backup-<UTC timestamp>-<random id>.dump`, together with a `.sha256` sidecar. The script does not automatically prune these files. `.local` is local working storage; copy backups you need to retain to an access-restricted, encrypted location.

After copying an archive and its sidecar to another machine or encrypted storage, verify them offline:

```powershell
.\scripts\verify-postgres-backup.ps1 -Archive D:\RemoteAssistBackups\remoteassist-backup.dump
```

The checker reads the custom-archive `PGDMP` signature, computes the archive's SHA-256, and compares it with the adjacent `remoteassist-backup.dump.sha256` file. It does not read deployment configuration or contact Docker, PostgreSQL, or Compose, and it leaves both files unchanged. A pass proves only that the archive matches its sidecar and has the custom-format signature; it does not authenticate the backup's source or prove a complete restore will succeed. Keep the archive and sidecar together, and obtain the expected checksum through a separate trusted channel when you need to authenticate the copy. Use `restore-postgres.ps1 -ValidateOnly` for the separate archive-list check in the selected PostgreSQL container.

To also check that the local PostgreSQL client can parse the archive directory (table of contents), opt in to `-CheckArchiveContents`:

```powershell
.\scripts\verify-postgres-backup.ps1 -Archive D:\RemoteAssistBackups\remoteassist-backup.dump -CheckArchiveContents
```

This first performs the signature and sidecar checks above, then runs `pg_restore --list` from the current machine. `pg_restore` must be available on `PATH`. This check does not start Docker, connect to PostgreSQL, restore data, or modify the archive or sidecar; it only confirms the directory can be read, not that a full restore will succeed. Missing `pg_restore` or a directory parsing failure returns a fixed error and nonzero exit without exposing its raw diagnostics or the archive path. Without the switch, the existing verification behavior and output remain unchanged.

For scripts, add `-Json` to emit one machine-readable result while retaining the same validation and exit status:

```powershell
.\scripts\verify-postgres-backup.ps1 -Archive D:\RemoteAssistBackups\remoteassist-backup.dump -Json
```

Success reports `status: "VERIFIED"`, `valid: true`, the computed lowercase `sha256`, and `error: null`. Failure reports `status: "ERROR"`, `valid: false`, `sha256: null`, and a fixed `error` category such as `sidecar_missing` or `checksum_mismatch`; it exits with code 1 and omits paths and raw exceptions. JSON reports the same integrity and format checks only; it does not authenticate the backup source or guarantee that a complete restore will succeed.

Before reading the archive or sidecar, the verifier checks the sibling `.<archive filename>.lock` marker. If a backup or restore operation currently holds that marker exclusively, verification fails with the fixed `backup_locked` category; retry after the operation finishes. The verifier does not create a marker, so older or externally produced backups without one remain supported.

To review which old default backups exceed the ten-archive retention limit, run the pruner without `-Apply`:

```powershell
.\scripts\prune-postgres-backups.ps1 -Keep 10
```

This is a preview and does not change files. To apply the same plan, add `-Apply`:

```powershell
.\scripts\prune-postgres-backups.ps1 -Keep 10 -Apply
```

To use a different existing backup directory, pass `-BackupDirectory`; relative paths are resolved from the repository root. For example, preview then apply cleanup in `D:\RemoteAssistBackups`:

```powershell
.\scripts\prune-postgres-backups.ps1 -BackupDirectory D:\RemoteAssistBackups -Keep 10
.\scripts\prune-postgres-backups.ps1 -BackupDirectory D:\RemoteAssistBackups -Keep 10 -Apply
```

The selected directory must already exist. If `-BackupDirectory` is omitted, the pruner continues to use the repository's ignored `.local` directory. It only considers default-named archives in that directory that have a matching `.sha256` sidecar whose checksum verifies. It retains the newest requested number of valid archives and removes older excess archives together with their sidecars only when `-Apply` is specified. Missing, malformed or mismatched checksums, active backup locks, orphan sidecars, custom-named backups and temporary files are skipped. Existing `.lock` marker files are retained. Copy backups you need to keep to an access-restricted, encrypted location before applying cleanup.

For automation, add `-Json` to emit one JSON document instead of the human-readable preview:

```powershell
$inventory = .\scripts\prune-postgres-backups.ps1 -Keep 10 -Json | ConvertFrom-Json
$inventory.summary
$inventory.entries | Where-Object decision -eq 'WOULD_DELETE'
```

The document reports `healthy`, summary counts, and entries with `filename`, `sizeBytes`, `sha256Verified`, `decision`, and, when skipped, `reason`. Preview decisions are `KEEP` or `WOULD_DELETE`; the summary's `candidateBytes` totals the archive files marked for deletion, and `estimatedReclaimBytes` reports the same total in preview mode. These byte totals exclude sidecars and filesystem overhead. With `-Apply -Json`, `estimatedReclaimBytes` is `null` because deletion can partially fail; `DELETE` and `removed: true` are reported only after removal completes, while unsuccessful candidates remain `SKIP`. The text preview also prints the estimated archive-only total. A total that exceeds the supported integer range returns an `ERROR` JSON document and a nonzero process status. A missing or unsafe selected directory likewise returns an `ERROR` JSON document and a nonzero process status. The `integrityNotice` field clarifies that matching the SHA-256 sidecar detects archive changes but does not authenticate the backup source.

To check whether a recent, valid backup exists for scheduled monitoring, use the read-only freshness checker:

```powershell
.\scripts\check-postgres-backup-freshness.ps1
.\scripts\check-postgres-backup-freshness.ps1 -BackupDirectory D:\RemoteAssistBackups -MaxAgeHours 48
```

It defaults to the repository's `.local` directory and a 24-hour age limit. It selects the newest archive whose filename contains a valid UTC timestamp and whose custom-archive signature and `.sha256` sidecar verify; it uses that filename timestamp rather than filesystem modification time. A future filename timestamp cannot make a backup pass as fresh. The JSON reports `status` (`HEALTHY`, `STALE`, or `ERROR`), `healthy`, `lastBackupUtc`, `backupAgeHours`, `maxAgeHours`, `validBackupCount`, and a fixed `error` value. It does not print a backup directory, filename, archive contents, or raw exception. The check only reads the selected directory and archive files; it does not contact Docker or PostgreSQL and does not modify or remove backups. A fresh matching sidecar detects accidental changes only and does not authenticate the backup source or prove that a restore will succeed.

To additionally verify that the newest eligible archive's table of contents is readable by the local PostgreSQL client, opt in to `-CheckArchiveContents`:

```powershell
.\scripts\check-postgres-backup-freshness.ps1 -BackupDirectory D:\RemoteAssistBackups -MaxAgeHours 48 -CheckArchiveContents
```

The checker runs `pg_restore --list` once for the selected archive after the filename, custom-archive signature, and SHA-256 sidecar checks pass. `pg_restore` must be available on `PATH`. This check does not start Docker, connect to PostgreSQL, restore data, or modify the archive or sidecar; it confirms only that the archive directory can be parsed, not that a full restore will succeed. Missing `pg_restore`, an invocation failure, or an unreadable table of contents returns `ERROR`, a fixed error category (`pg_restore_not_found`, `pg_restore_failed`, or `latest_backup_contents_invalid`), and a nonzero exit. With `-Json`, `contentsChecked` is `true` after a successful check and `false` for these check failures; errors that occur before a backup is selected may report `null`. Without the switch, the existing result fields and behavior remain unchanged.

The JSON also reports `rejectedBackupCount` and `warning`. The count covers only default-named archive candidates that fail timestamp, signature, sidecar, or lock-safety checks; a positive count sets `warning` to `backup_candidates_rejected`, while zero uses `null`. An older valid backup can still determine the health result when a newer candidate is rejected. If no valid backup remains, the checker retains `ERROR` with `no_valid_backups` and reports the rejected count. The warning describes this scan's rejected candidates only; it does not identify files or authenticate backup sources or prove recoverability.

A candidate whose sibling `.<archive filename>.lock` marker is actively held exclusively is skipped before reading its archive or sidecar and does not increase `rejectedBackupCount`; freshness is calculated from another valid backup when available. An existing unlocked marker permits the normal checks, and the checker never creates a marker for older or externally produced backups.

To choose a fixed destination explicitly:

```powershell
.\scripts\backup-postgres.ps1 -Output remoteassist-backup.dump
```

The script takes the database named by `DATABASE_URL` after validating that both runtime and migration URLs target the configured Compose database. It creates a PostgreSQL custom-format archive with `--no-owner --no-acl`, using the separate bootstrap administrator credential, writes it inside the PostgreSQL container, copies the binary archive without text decoding, and validates its `PGDMP` signature and `pg_restore --list` contents before publishing it. Reusing an explicitly selected output path atomically replaces that archive only after validation succeeds. It locks the destination through verification and publication; a zero-byte sidecar `.lock` marker remains for coordination between PowerShell sessions. The archive contains account, device, token-hash and audit metadata. Older plain-SQL backups are not accepted by the restore script.

## Restore

```powershell
.\scripts\restore-postgres.ps1 -Latest
```

To check an archive before a restore without changing the database, use `-ValidateOnly` with either `-Latest` or `-Input <path>`:

```powershell
.\scripts\restore-postgres.ps1 -Latest -ValidateOnly
```

This performs the same archive checks and runs `pg_restore`'s archive validation inside the selected PostgreSQL container, then removes its temporary container copy. It does not connect to, query, or modify the target database, and does not prove that a full restore will succeed.

`-Latest` selects the newest timestamp-named archive directly inside the repository's ignored `.local` directory by default. To use another directory, pass `-BackupDirectory <path>` with `-Latest`; only files at that directory's top level are considered, not subdirectories. In either location, the selected archive must have a valid matching `.sha256` sidecar before any restore operation. To choose an exact archive, use `-Input <path>`; explicit paths remain compatible with older archives that have no sidecar by default. Add `-RequireChecksum` when restoring an explicit path to require a valid matching adjacent sidecar before Docker copies the archive or restore proceeds:

```powershell
.\scripts\restore-postgres.ps1 -Input .\backups\remoteassist-backup.dump -RequireChecksum
```

To compare a received archive with an independently trusted SHA-256, pass the 64-character fingerprint as `-ExpectedSha256`. Keep `-RequireChecksum` when you also require its adjacent sidecar:

```powershell
$trustedSha256 = "<64-hex SHA-256 from a separate trusted channel>"
.\scripts\restore-postgres.ps1 -Input .\backups\remoteassist-backup.dump -RequireChecksum -ExpectedSha256 $trustedSha256
```

The script checks the fingerprint before copying the archive into the PostgreSQL container or restoring it. A sidecar received with the same untrusted archive is not independent authentication, and a matching checksum does not prove a complete restore will succeed.

Restore uses or creates a sibling `.<archive filename>.lock` marker and leaves it in place (a newly created marker is empty), so a custom archive directory must be writable.

Stop signaling before restoring into the database selected by the current `DATABASE_URL`. A restore to a separate database selected with `-DatabaseName` can run while signaling continues to serve the current database. In either case, the target must be empty and dedicated to RemoteAssist; a selected recovery target has the same requirement. Before any database mutation, the script copies the archive into the PostgreSQL container and runs `pg_restore` without a database connection, parsing all archive entries while writing generated SQL to `/dev/null`. This catches malformed or truncated archive contents before role or ownership changes. It then checks public-schema catalog dependencies, large objects and non-system schemas before provisioning; the role provisioner repeats the checks and rejects unapproved tables, indexes, routines, types, collations and other unsupported public objects. Only restore custom archives from a trusted source: `pg_restore` executes SQL as the restricted migration role, while archive input is never passed through the `psql` command interpreter and psql shell/meta-commands such as `\!` are not accepted. The script pre-creates the migration/runtime roles, restores with `pg_restore --single-transaction --no-owner --no-acl`, then reapplies and verifies runtime ACLs. Restore errors roll back the transaction; the script does not drop or clean an existing database. For a recovery database, set `DATABASE_URL`, `MIGRATION_DATABASE_URL`, and `POSTGRES_DB` to that database, run the verifier and migrator, then recreate signaling. Changing `POSTGRES_DB` on an initialized volume does not create a database; use `createdb` first.

If restore reports that the data transaction committed but role ownership or grants were not reconciled, do not replay the archive. After confirming the named database is the dedicated RemoteAssist recovery target and stopping signaling and the migration service, reconcile roles only with an exact database-name confirmation:

```powershell
.\scripts\reconcile-postgres-roles.ps1 -DatabaseName remoteassist -ConfirmDatabaseName remoteassist
```

Replace both values with the same exact database name. The command verifies the Compose PostgreSQL target and stopped service state before running the existing role/grant provisioner against that database. It can update the cluster-level migration and signaling role passwords from the current `.env`, so stop dependent services before running it. It does not read or replay a backup, run migrations, create or delete databases, or start or stop services. Docker/PostgreSQL behavior must be verified in the operator's deployment; an offline script check is not evidence of a successful live recovery.

### Explicit administrator provisioning

Public registration always creates a regular `user`. To promote an existing, enabled account in a persistent PostgreSQL deployment, keep the bootstrap administrator connection private and expose it only through the `ADMIN_DATABASE_URL` process environment; never place it in `DATABASE_URL` or a command-line argument. From the repository root, run:

```powershell
$env:ADMIN_DATABASE_URL = "<private bootstrap PostgreSQL URL>"
go -C server run ./cmd/provision-admin -username operator -confirm PROMOTE_ADMIN
Remove-Item Env:ADMIN_DATABASE_URL
```

The command verifies that the database session is a PostgreSQL superuser, uses a transaction and row lock, requires the exact confirmation, refuses missing, disabled or malformed-role accounts, and treats an already-admin account as a no-op. A successful promotion writes a minimal `admin.provision` audit event in the same transaction; it contains only the operation and source, never the database URL, password or confirmation text. It does not create accounts, change passwords, revoke sessions, alter devices, start services or grant cross-account remote-control access. Keep the bootstrap URL out of logs and shell history. The self-hosted bundle wrapper uses the local Go toolchain when available; otherwise option 18 runs the isolated `signaling-admin` maintenance profile from Compose with the same private `ADMIN_DATABASE_URL`. The profile is not started by the normal deployment and does not publish a port.
