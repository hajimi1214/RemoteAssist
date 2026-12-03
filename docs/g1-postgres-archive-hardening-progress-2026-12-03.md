# G1 PostgreSQL archive restore hardening — 2026-12-03

## Task

G1.2: make backup and recovery safer for user-managed PostgreSQL deployments. The earlier restore command fed plain SQL to `psql`; a crafted dump could use a psql backslash command such as `\!` to execute a shell command in the PostgreSQL container. Restore also depended on the bootstrap superuser.

## Changes

- `scripts/backup-postgres.ps1` writes PostgreSQL custom-format archives with owners and ACLs omitted, keeps the archive binary across container copy, validates its `PGDMP` header and `pg_restore --list` output, and atomically replaces the destination while holding its sidecar lock.
- `scripts/restore-postgres.ps1` accepts only custom archives and parses all archive entries with `pg_restore --file=/dev/null` (no database connection) before any database mutation. It then checks the selected target, prepares the application roles, and invokes `pg_restore` with one transaction, no owner restoration and no ACL restoration, using the non-superuser migration role. Existing data is not dropped. Restore errors roll back the archive transaction.
- `deploy/postgres/10-remoteassist-roles.sh` rejects nonempty recovery targets, unapproved composite relations and indexes, large objects and public collations, and reconciles ACLs on existing custom types and default type privileges.
- `server/internal/database/runtime_permissions.go` fails closed on CREATE in any schema, signaling role membership or grants in either direction, unsafe defaults for roles able to create in `public`, and unexpected PUBLIC/runtime ACLs on relations, routines or custom types.
- The PowerShell and Compose fixtures cover malicious plain-SQL rejection, invalid and nonempty targets before mutation, custom archive recovery, composite/index/collation/large-object guards, type ACL drift, reverse role grants, rollback/error reporting, and the existing API records after restore. The Compose restore command now passes an explicit `--dbname`.
- Operator-facing backup and recovery documentation now describes `.dump` custom archives and the restricted migrator restore flow. Older plain-SQL results remain in historical reports as evidence of the earlier implementation.

## Verification

- `go -C server test ./...` — PASS.
- `go -C server vet ./...` — PASS.
- `scripts/test-deploy-config.ps1` — PASS.
- `scripts/test-postgres-maintenance.ps1` — PASS after final re-run.
- Follow-up malformed custom-archive fixture — PASS: an archive with a valid `PGDMP` header but a failing full archive parse is rejected before role provisioning or data restore; the cleanup removes only its temporary container copy.
- Hosted CI — PASS: commit `11dc39e`, run `46992445245`, all 8 jobs including Compose and Windows `deployment-validation`.
- Isolated PostgreSQL 16 archive parse — PASS: a generated 2.27 MB custom archive parsed successfully with the production no-database `pg_restore --file=/dev/null` command. A copy truncated by 32 KB retained its custom-archive header but failed with `could not read from input file: end of file`. The migrator/runtime role list was unchanged across both parse attempts; the temporary database, volume, network, archive copies and env file were removed.
- Production restore wrapper E2E — PASS: an isolated Compose project started only PostgreSQL on its internal database network with no published port. `restore-postgres.ps1` rejected the truncated archive before querying a target database; with the valid archive, the wrapper passed archive parsing and then reported the deliberately missing target database. Migrator/runtime role state did not change, no `remoteassist-restore-*` copy remained in the container, and the project resources plus temporary `deploy/.env` and archives were removed. Restoring into an existing recovery database is covered by the separate full Compose acceptance above, not by this malformed-input check.
- `bash -n scripts/test-compose-runtime.sh deploy/postgres/10-remoteassist-roles.sh` — PASS.
- `git diff --check` — PASS.
- Isolated local PostgreSQL 16 Compose runtime — PASS: PostgreSQL, signaling and Coturn healthy on internal-only networks without published host ports; migrations 001–003 applied; the API account and device persisted across signaling recreation; an initialized pre-split role state upgraded; a custom archive restored to a new database through the migration role and passed API login/device checks; injected table/type ACL and reverse-membership drift prevented signaling startup and was reconciled; PostgreSQL stop/restart produced health failure and recovery.
- PostgreSQL 16 confirmed a clean recovery database has no public namespace dependency rows or large objects. The restore preflight and role provisioner rejected injected composite types, indexes, collations and large objects, then accepted the empty database after cleanup. The full Compose test project, containers, internal networks, named volume, test image, archive, lock, and its matching generated `deploy/.env` and temp environment were removed after verification. Existing unrelated Compose projects were left untouched.

## Limits and remaining G1 work

No operator-owned production volume was touched. These checks do not establish public deployment, external HTTPS, public P2P/TURN, or physical two-PC media and input behavior. The peer PC and test host were not accessed. G1 remains open pending real-device/network acceptance and other outstanding G1 items.
