# G1 maintenance effective configuration agreement — 2026-12-06

## Task record and baseline

Task `G1-OPS-CONFIG-01` closes a disagreement between PostgreSQL maintenance target selection and effective Docker Compose configuration. Base source: `735c4e8` on `codex/g1-lan-self-hosting-continuation`. Implementation commit: `6f91614b2c77f6429347cda46384a8388b498f76`.

The implementation changes five scripts listed below. Concurrent frontend work was kept as a separate task. G1 acceptance is unchanged; this task adds no G2 work or release action.

## Finding

`Get-ComposePostgresTarget` read database settings directly from the deployment env file. Backup and restore then invoked Compose with the inherited process environment, where a process-level value could override the file. The deployment verifier already compared effective database environments with file settings, but the maintenance wrappers did not reuse that check.

For example, the file could select `remoteassist` while an inherited `DATABASE_URL` selected another existing recovery database. A service created under that override would use the recovery database, but the backup wrapper would still select `remoteassist`. A structurally valid archive from the old database could pass archive validation and replace the previous backup without containing the service's current data. The initial read-only reproduction confirmed the helper selected `remoteassist` while real Compose rendering selected the other database; it did not execute a database backup.

Restore used the same file-derived database name for its active-database guard, so the overridden active target could be classified as an independent recovery target. The existing empty-database check still applied. This finding is not evidence that the wrapper could overwrite an ordinary populated active database.

The required invariant is that maintenance must reject a disagreement between the file-derived settings and the current effective Compose database environments before changing backup output or database state.

## Change and five-file scope

| File | Change |
|---|---|
| `scripts/postgres-maintenance.ps1` | Add shared `Read-ComposeConfiguration` and `Assert-ComposeDatabaseSettings` helpers, extracting the database environment comparison policy from the deployment verifier. |
| `scripts/backup-postgres.ps1` | Render and compare configuration before creating the output directory or acquiring its lock. Reuse the same base Compose arguments for container lookup. |
| `scripts/restore-postgres.ps1` | Render and compare configuration before resolving the archive path, probing signaling, copying the archive or provisioning roles. |
| `scripts/verify-deploy-config.ps1` | Reuse the shared reader and database comparison, retaining its other deployment checks. |
| `scripts/test-postgres-maintenance.ps1` | Extend the native Docker CLI mock to handle configuration rendering and add the rejection matrix below while preserving existing maintenance cases. |

The maintenance render uses the same Docker executable, env file, Compose file and project-selection arguments as the subsequent maintenance commands. It adds `--profile maintenance config --format json` so the migration service is included. It does not import the verifier's full health, network or public-deployment policy into maintenance.

The shared comparison checks these effective service environments against the file:

| Service | Required settings |
|---|---|
| `postgres` | `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `MIGRATION_DB_USER`, `MIGRATION_DB_PASSWORD`, `SIGNALING_DB_USER`, `SIGNALING_DB_PASSWORD` |
| `signaling` | `DATABASE_URL` |
| `signaling-migrate` | `MIGRATION_DATABASE_URL`, `SIGNALING_DB_USER` |

Rendered root, services, individual service and environment values must be JSON objects. Service names and required environment property names are matched with exact case because Compose service identifiers and Linux environment names are case-sensitive. Required values must be strings and match the env file. Array identity is preserved during JSON decoding, and object checks use the full `System.Management.Automation.PSCustomObject` type rather than the PowerShell type accelerator. This prevents singleton arrays from being accepted through automatic enumeration or wrapper behavior.

Credential-bearing rendered output stays in memory. Native stderr is discarded, nonzero native status produces a fixed diagnostic with the exit code, and JSON decoding failures produce a fixed diagnostic without the original output. Comparison errors identify the affected setting or category without printing its value.

## Regression evidence

**PASS — pre-fix negative control.** With the production scripts still at the base source and the new regression fixture added, this command exited 1:

```powershell
pwsh -NoLogo -NoProfile -File scripts/test-postgres-maintenance.ps1
```

The failure was:

```text
backup did not reject effective Compose DATABASE_URL override before maintenance.
```

The final fixture covers 48 failure cases:

| Group | Cases | Coverage |
|---|---:|---|
| Process environment overrides | 9 | Both database URLs use valid URLs selecting a different database; each of the seven PostgreSQL environment fields is also overridden individually. |
| Invalid array structure | 12 | Root, services, service and environment layers are each wrapped in singleton, multiple-element or nested arrays around otherwise valid configuration. |
| Rendering, decoding and missing/wrong fields | 10 | Native failure, invalid JSON, null root, missing services, missing PostgreSQL service, missing migration service, invalid environment structure, missing runtime URL, non-string runtime URL and missing PostgreSQL password. |
| Wrong-case property names | 17 | Incorrect case for root/services properties, service names, `environment` properties, and each required database environment name, including lowercase `database_url`. |

Every case runs through four entry conditions: backup with an existing output to preserve, backup in a directory that does not exist, restore with a valid synthetic archive, and restore with a missing input path. These are **48 × 4 = 192 rejection checks**, not a count of all tests in the fixture. Each requires a sanitized configuration error, preserved prior backup, no new output directory or lock, and no container `ps`, `cp` or `exec` operation. The missing-input case confirms configuration rejection occurs before archive path resolution.

**PASS — existing behavior.** The complete fixture still covers successful mocked backup, Docker executable preference, missing archive copy, failed dump preservation, concurrent output locking, query-target rejection, active-database restore refusal, stopped-service restore, independent recovery-database restore, invalid archive rejection, nonempty target refusal and transactional restore failure reporting. Plain-SQL input can now reach read-only configuration rendering before local archive rejection; it still cannot reach a container operation.

**PASS — wrong-case negative control.** With the prior case-insensitive property lookup and the 17 new wrong-case configurations, the maintenance fixture exited 1. Its first reported case was an incorrect `Services` property that passed the configuration check and entered the mocked backup path, which then failed with exit code 64. This confirms the fixture detects the case mismatch at the maintenance boundary.

## Commands, environment and independent review

Local environment on 2026-12-06: Windows, PowerShell 7.7.0, PATH-selected Go 1.26.4 `windows/amd64`, Docker Compose 5.1.3. Go was used to compile the test Docker executable, not to change or test server behavior. Versions were read with `$PSVersionTable.PSVersion.ToString()`, `go version` and `docker.exe compose version`.

| Command/check actually run | Result | Scope |
|---|---|---|
| `pwsh -NoLogo -NoProfile -File scripts/test-postgres-maintenance.ps1` | PASS, exit 0 | Full native mock fixture, including 192 configuration rejection checks and existing backup/restore cases. |
| `pwsh -NoLogo -NoProfile -File scripts/test-deploy-config.ps1` | PASS, exit 0 | Real Compose configuration rendering with synthetic env files, including recovery-database configuration and existing deployment policy regressions. |
| PowerShell parser check of the five changed scripts | PASS | Independent syntax verification. |
| `git diff --check` | PASS | Whitespace and patch checks. |
| GitHub Actions run `47646484806` | PASS, all eight jobs | Exact final source commit `f7281b83dbc1db852d7a27e7d16b0c0b40e09e31` includes this maintenance commit. The overall run and every job state show success, including Compose and deployment validation. Public detailed step logs require sign-in, so no additional phase-level CI claims are made here. |

An independent reviewer read the five-script diff, checked valid and invalid structures in memory, and repeated both complete script fixtures successfully against the final implementation. It also independently confirmed that a correctly cased configuration is accepted and a `database_url` spelling is rejected. The review identified singleton-array handling, the type-accelerator distinction, and PowerShell's case-insensitive property lookup; all three were corrected before final acceptance. SHA-256 checks confirmed the five scripts stayed unchanged across the independent full-fixture runs. The reviewer reported no unresolved blocker within this task's scope.

The maintenance fixture refuses an existing deployment env file, uses synthetic credentials and a native Docker mock, and restores modified process environment. Its temporary `deploy/.env` and fixed `.local/postgres-maintenance-test` directory were removed. The independent deployment fixture's temporary configuration directory was also removed. No operator configuration, credentials, certificate trust or firewall settings were changed.

## Verification boundaries

- **PASS:** agreement between the file-derived settings and the effective configuration rendered for this invocation, early rejection, sanitized diagnostics and existing mocked maintenance behavior.
- **NOT VERIFIED in this task:** actual database dumps, actual database restores, role provisioning or migration against PostgreSQL, operator-owned data, or live service recovery. The real Docker CLI was used only for configuration/version reads; no Docker resources were started, stopped, recreated or removed.
- This compares **the current render with the env file**. It does not inspect an already-running container's historical environment, prove that a container was recreated after a configuration change, or detect historical running-container drift. Operators still need to ensure deployed services correspond to their reviewed configuration.
- Earlier dated live backup/restore evidence remains separate. This report does not replace it with synthetic evidence or claim a new live database run.
- Physical two-Windows acceptance, public HTTPS/WSS deployment and public-network P2P/TURN remain outside this task. No G1 completion or release publication is claimed.
