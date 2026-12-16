# G1 PostgreSQL Maintenance Local Follow-up — 2026-12-16

Status: **LOCAL AUTOMATED CHECKS PASS; real Compose/PostgreSQL existing-volume upgrade NOT VERIFIED. G1 remains IN PROGRESS.**

## Checks

- `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\test-deploy-config.ps1` — PASS on Windows PowerShell 5.1.26100.10248. Synthetic deployment configuration and mocked Compose-render fixtures passed, including URL validation and signaling/migrator version agreement. This does not start containers.
- `scripts/test-postgres-maintenance.ps1 -RoleUpgradeBackupOnly` — PASS. The isolated fixture verifies backup preconditions and the role-upgrade wrapper using synthetic data and a mocked Docker CLI; it does not connect to PostgreSQL.
- `bash -n scripts/test-compose-runtime.sh` — PASS. This establishes shell syntax only; it does not execute the Compose fixture.
- `git diff --check` on the existing PostgreSQL/deployment working-tree edits — PASS.

## Remaining boundary

The local Docker CLI cannot connect to the Docker Desktop Linux engine (`npipe:////./pipe/dockerDesktopLinuxEngine` is unavailable). Therefore the modified `verify-existing-volume-role-upgrade` Compose phase, actual PostgreSQL role ACL cleanup, database migration and API persistence remain **NOT VERIFIED** in a real container. No Docker service was started and no production or operator database was touched. The seven pre-existing PostgreSQL, server-test, DXGI and mobile-style working-tree edits were preserved.
