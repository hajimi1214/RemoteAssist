# G1 PostgreSQL Role Separation — 2026-12-02

## Task

**G1-026 — Separate PostgreSQL bootstrap, migration, and signaling identities.** The official PostgreSQL image initializes `POSTGRES_USER` as a cluster superuser. Before this change, `DATABASE_URL` used the same account, so a compromise of the network-facing signaling process also granted cluster-level database administration.

## Decision

Keep the existing PostgreSQL service and embedded Go migrations, but run migrations through a one-shot `signaling-migrate` service. The service receives `MIGRATION_DATABASE_URL` and the signaling role name; it applies the versioned DDL and reconciles the runtime ACL. The service is isolated to the internal database network and a maintenance Compose profile. Long-running signaling receives only `DATABASE_URL`; it performs a read-only migration-version check and a fail-closed check of its PostgreSQL role attributes, ownership, and ACLs before serving.

The identities are deliberately separate:

- `POSTGRES_USER` remains the bootstrap superuser and database owner. Backup, restore, and role provisioning use this identity.
- `MIGRATION_DB_USER` owns the RemoteAssist `public` schema objects and can perform migrations. Its URL is passed only to the one-shot migration task.
- `SIGNALING_DB_USER` is not a member of another role, owns no database/schema/application object, and receives only the columns needed for account, token, device, audit, and migration-version operations. It cannot set the `users.role` column, delete rows, create temporary tables, create schema objects, execute public routines, or access the unused `remote_sessions` table.

`CreateUser` omits the `role` column so the database default assigns ordinary accounts `user` without runtime permission to create administrators.

## Alternatives and tradeoffs

Keeping automatic migrations in the long-running process would require the signaling identity to own or alter application objects and execute DDL. That removes cluster-superuser access but still lets a compromised process alter or drop application tables. A separate one-shot migration identity retains the existing migration runner and deployment stack while limiting the steady-state API identity to DML. It adds an explicit migration step and requires operators to provision roles before starting signaling.

There is no media, network, or database-query-path change in this task, so no performance improvement is claimed or expected. The main compatibility change is deployment sequencing: upgrades must run the migrator before signaling. Previous images that migrate through `DATABASE_URL` require their retained pre-split Compose file and environment for rollback.

## Existing volumes and recovery

The PostgreSQL image initialization hook runs only when `PGDATA` is empty. The new `scripts/upgrade-postgres-roles.ps1` keeps the existing bootstrap username and password, backs no data up itself, stops signaling, recreates only PostgreSQL with the new environment, applies the idempotent role/schema/ACL setup to `POSTGRES_DB`, then runs the one-shot migrator. It preserves the volume and leaves signaling stopped on failure. Operators must verify an encrypted backup and keep the prior `.env` and Compose files before running it.

Provisioning requires a dedicated RemoteAssist database and cluster: it transfers ownership of `public` relations, removes public routine execution, and revokes database-level `PUBLIC CREATE/TEMP`. It refuses unrelated schemas, relations, routines, or standalone types. Restore targets have the same dedicated-database requirement. PostgreSQL global role definitions are not included in a SQL dump; roles must exist before restoring on a different cluster.

The local runtime test also exercised the existing-volume procedure against an initialized PostgreSQL 16 volume placed in a pre-split-equivalent state: the bootstrap superuser owned the public schema and all six application tables, the schema migrations were already recorded, and the migration/runtime roles were absent. `scripts/upgrade-postgres-roles.ps1` preserved that volume, created the new roles, transferred schema/table ownership, reconciled privileges, ran the migrator, and allowed signaling to start with the runtime role. A disposable API account and device created before the simulated upgrade remained present, and the account still logged in afterward. This verifies the legacy role/schema upgrade path in an isolated simulation; no operator-owned production volume or backup was used.

## Verification

On 2026-12-02, a unique Docker Desktop Compose project ran only PostgreSQL, signaling, and Coturn, with all project networks internal, no host-published ports, and no Caddy. PostgreSQL 16 and the three migrations passed. The signaling service passed its live migration and ACL checks. Direct SQL verified that the app role has no cluster attributes, no database/schema `CREATE` or `TEMPORARY`, no database or schema ownership, no `users.role` write, and no `DELETE`; a direct `CREATE TABLE` attempt was rejected.

An injected `UPDATE(password_hash)` grant caused an ephemeral signaling process to fail closed. The one-shot migrator removed the extra grant and signaling became healthy again. The live API then registered a user and device through the runtime role, confirmed the account role remained `user`, recreated signaling, and verified login and device persistence. A plain-SQL dump was restored into a dedicated recovery database, role ownership and ACLs were reconciled, migrations were checked, and the runtime role successfully logged into the restored service. Stopping and restarting PostgreSQL moved signaling health to failure and back to healthy.

Additional checks passed: `go test ./...` in `server`, including fail-closed cases for missing `audit_logs` column grants and unapproved schemas; `scripts/test-deploy-config.ps1`; `scripts/test-postgres-maintenance.ps1`; `bash -n scripts/test-compose-runtime.sh`; Compose config rendering; and `git diff --check`. Hosted CI run `46895791583` for `ef65835` passed the other seven jobs but failed the Compose least-privilege fixture because Linux `psql -At` emits scalar booleans as `t/f`, while the test compared them to `true/false`. The fixture now checks `f`, the Compose workflow includes the simulated existing-volume upgrade, and run `46903442053` for `4febb26` passed all eight jobs.

The test project containers, networks, named volume, and test-specific image were removed. Automatic review rejected deletion of the generated temporary test environment file at `C:\Users\30317\AppData\Local\Temp\remoteassist-role-fdae9aef7f80\compose.env`; it contains only random acceptance credentials and is not part of the repository. Manual second-PC, `.100`/`.101`, public HTTPS, public P2P, public TURN, and video/input acceptance were not attempted.

## Rollback

For an older image, restore the saved pre-split Compose file and `.env` so that `DATABASE_URL` again uses the original bootstrap identity. Do not weaken the new signaling role. Keep the original database and verified backup until recovery is accepted. Schema rollback still requires a compatible recovery database; there are no automatic down-migrations.

## Stage status

G1 remains **IN PROGRESS**. The isolated database runtime, simulated legacy-volume role upgrade, and API recovery path are verified locally. Two-Windows LAN media/input and public-network P2P/TURN acceptance remain outstanding.
