# G1 real-container PostgreSQL drift rejection — 2026-12-07

Task: `G1-PG-REAL-CONTAINER-DRIFT-01`
Status: **AUTOMATED — local mock regression PASS; hosted real-container gate PASS for the tested fixtures. G1 remains IN PROGRESS.**

## Scope

This task adds real-container stale-configuration checks to the existing isolated Compose CI phase. It changes only `scripts/test-compose-runtime.sh` (182 added lines); it does not change production backup/restore wrappers or CI workflow configuration.

The checks run after a successful matching backup and the initial empty-recovery-database check, before the existing restore guards and successful restore. Each fixture starts from the immutable runner `.env` and changes one staged field:

| Fixture | Staged change | Wrapper calls |
|---|---|---|
| PostgreSQL startup environment drift | Change only `POSTGRES_PASSWORD` to another generated synthetic value | backup, restore |
| Signaling database URL drift | Append the permitted `application_name=g1_container_drift` option only to `DATABASE_URL` | backup, restore |

Each of the four production-wrapper copies must exit nonzero with the exact service-specific runtime-drift diagnostic. The harness confirms the wrapper's staged Compose render reflects only the intended field change, while real Compose queries and `docker inspect` select the same running service IDs and startup environment as the unchanged runner baseline. It compares the recovery database and selected source account/device state, archive checksum, container temporary-file name set and backup output paths before and after each rejection. An exit trap restores the staged `.env` byte for byte even on a failed assertion. The existing matching restore, API checks, later recovery phase and owner-scoped cleanup remain after the new checks.

GitHub Actions run `47772305801` completed successfully in 11m 06s for exact source commit `f4323e6c128d25a20dc31d931c05e7f8ac459a54`; all eight jobs passed: `frontend` (`146471379575`), `server` (`146471379467`), `component-inventory` (`146471379540`), `rust-audit` (`146471379595`), `desktop-windows` (`146471379572`), `windows-installer` (`146471379187`), `compose` (`146471379570`), and `deployment-validation` (`146471379603`). The public Compose job summary reports success in 1m 52s and includes the backup/restore-against-API, signaling database-loss recovery and cleanup steps. Detailed step logs require GitHub sign-in; anonymous access to the REST jobs endpoint was rate-limited, so the individual four PASS markers and raw step output were not directly inspected. The real-container gate is recorded as **PASS** based on the exact tested source SHA, the successful complete Compose job and its public step summary, and the reviewed committed harness whose mandatory assertions must all pass for the job to succeed. No claim is made that the four marker strings were independently read.

## Source review and local verification

Source commit: `f4323e6c128d25a20dc31d931c05e7f8ac459a54`
Parent: `614e575a71b16da9c607ab5d730898c06ea774f9`
Reviewed script SHA256: `166DAF4AC9BB3E965326590056F6BFEA76DF8C7D11B30D18E1931A686606A7B9`
Independent code review: **PASS — no blocking, advisory or style findings.**

The implementation agent recorded the following local checks:

| Check | Result | Scope |
|---|---|---|
| Git Bash `bash -n scripts/test-compose-runtime.sh` | **PASS**, exit 0 | Shell syntax only. |
| `git diff --check` | **PASS**, exit 0 | Whitespace check; Git emitted its checkout line-ending warning. |
| Parser on the two embedded PowerShell command bodies | **PASS**, zero parse errors | Parser check only. |
| Four-case count, insertion order and both jq filters | **PASS** | Static/shape checks only. |
| `pwsh -NoLogo -NoProfile -File scripts/test-postgres-maintenance.ps1` | **PASS**, exit 0 | Existing Docker-mock regression suite; synthetic values, no live containers. |
| Local real Docker engine execution | **NOT VERIFIED** | No Docker engine was available; no engine was started or installed for this task. |

Hosted run `47772305801` is tied to the exact source SHA above and completed successfully with 8/8 jobs passing. The Compose job ID is `146471379570`; all job IDs and the evidence-access limitation are recorded above.

## Evidence limits and operational notes

The fixtures use synthetic settings in the isolated CI project. They cover two representative drift types through both wrappers, not every environment variable or every deployment state. Matching success paths are exercised by the existing restore/API/recovery assertions in the same job.

Equal before/after observations establish only that the checked database, archive checksum, container temporary-file names and output paths were unchanged. They do **not** prove that the wrapper made zero `docker exec` or `docker cp` calls, never opened a database connection, skipped read-only queries, or avoided a temporary artifact that was later removed. The test does not inspect the actual initialized volume's historical roles, passwords, contents or target semantics.

The runtime-container environment comparison is a snapshot and does not lock Compose against a concurrent service change. Operators restoring the active database must keep signaling stopped for the full restore and post-restore validation. This task does not verify a public deployment, the two-Windows LAN gate, packaged WebView sign-in/logout/server switching, public P2P/TURN, or any release.

If the hosted check proves unstable or incorrect, rollback is limited to removing the new test-only block from `scripts/test-compose-runtime.sh` and reverting the related evidence updates. Production wrappers and the existing CI workflow were not changed. G1 remains **IN PROGRESS**; G2 remains **NOT STARTED**.
