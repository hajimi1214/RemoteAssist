# G1 active-database restore quiescence — 2026-12-04

## Task record

`G1-OPS-RESTORE-01` prevents restoring the database currently used by signaling while that service is running.

## Finding

The recovery guide required operators to stop signaling before restoring its active database, but the restore wrapper did not enforce that precondition. Signaling could continue handling requests while the restore operation provisioned schema/roles and replaced data.

## Change

After validating the input archive, `restore-postgres.ps1` checks the Compose signaling service when the selected database matches the configured `DATABASE_URL` database. It fails before copying the archive, provisioning roles or restoring data when signaling is running. A separate `-DatabaseName` recovery target remains usable while signaling serves the configured source database.

The deployment guides now explain that the current active target requires a stopped signaling service. An independent recovery database can be restored while signaling remains on the old database.

## Verification

- `pwsh -NoLogo -NoProfile -File scripts/test-postgres-maintenance.ps1` passed.
- Mock-Docker cases verify active same-database restore is rejected before mutation, stopped-service restore to the configured database succeeds, and a separate recovery database succeeds while signaling is reported running.
- `git diff --check` passed.
- No Docker runtime, operator-owned database, `.100`, or `.101` was accessed.

GitHub Actions run `47352031905` for commit `b3e7f96` passed all 8 jobs, including Windows deployment validation and isolated Compose.

## Commit

Source and tests are recorded in commit `b3e7f96ee442bb9a51d30dde9f6b746b77713eb2`.
