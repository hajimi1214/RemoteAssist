# G1 isolated PostgreSQL revalidation fault test — 2026-12-06

## Task record

`G1-WS-03` extends the [cooperative revalidation deadline evidence](g1-session-revalidation-deadline-progress-2026-12-06.md) to an actual PostgreSQL lock wait and actual loopback WebSockets. Implementation commit: `b74a7f8fe41b7567b41fe7323072c8aab48b431b`; the preceding cooperative-store real-WebSocket regression is `f91d3dc6c3f5c02cffcdd2a84c091d1e49a621b9`. This is G1 reliability verification. It does not start G2 or change production code, query frequency, driver, authorization or native capture/input policy.

Files:

- `server/internal/httpapi/postgres_revalidation_integration_test.go`
- `scripts/test-postgres-revalidation.sh`
- `.github/workflows/ci.yml`

Three agents implemented the test and isolated runner and performed an independent security/test review. The coordinating agent reviewed the final data path, database guard and cleanup. A separate one-line CI repair sets `cache-dependency-path: server/go.sum` in the component-inventory job, matching the actual module location and resolving the observed cache-restore warning.

## What the test proves when executed

The test requires the exact opt-in `REMOTEASSIST_POSTGRES_REVALIDATION_TEST=1`. It constructs its database connection at `127.0.0.1:5432`; it does not read a general database URL. The database must have the dedicated `ra_revalidation_` name prefix, be owned by the supplied administrator and contain no non-system relations before production migrations run.

Each of the `users` and `devices` subtests creates a distinct restricted login role with only the identity-table read privileges needed here. The identity service receives the production `identity.PostgresStore` directly. The administrator seeds a disposable account and devices and acquires the table lock in a separate transaction; no fake identity store, sleep query or injected query wrapper is used.

After both actual host/controller WebSockets authenticate and their writer-completion channels are captured, the administrator holds an `ACCESS EXCLUSIVE` lock on the selected table. The observer matches the runtime role, application name, production SELECT and relation lock to require that both periodic writer queries are waiting. While the lock remains held, the test requires:

1. Both WebSocket writers finish.
2. The session is disconnected and both capabilities become invalid.
3. Both peer roles and send channels close, and both actual sockets close.
4. The matched active/waiting database queries disappear.
5. The administrator transaction still holds the exclusive lock.

Only then is the lock released. This ordering is required for a passing test; failure cleanup rolls back first to release blocked queries before bounded teardown. A fresh `LiveDevicePair` through the restricted production store must succeed afterward. A separate 15-second database statement ceiling protects fixture cleanup; it is longer than the eight-second assertion guard and cannot satisfy that guard if the application deadline is absent.

## Isolation and cleanup

Run from the repository root:

```bash
bash scripts/test-postgres-revalidation.sh
```

The runner builds a static Linux/amd64 test binary and uses one PostgreSQL 16 Alpine container pinned to the production image digest. The container has `--network none`, no published ports, loopback-only PostgreSQL listening, tmpfs database storage and a read-only test-binary mount. Tests execute as the container's `postgres` user. Credentials, names and the ownership value are generated per invocation; credentials are held in a private temporary file and are not printed.

Cleanup checks the exact container's ownership label and full ID before removal. It removes only that container and known files in its own marked temporary directory. It does not prune images or act on unrelated Docker resources. Cleanup failures remain failures and retain the private recovery directory. Native Docker and panic output are withheld; CI emits only allowlisted static test phases and result headers. The runner verifies that the exact compiled test exists, passes and contains no skipped subtests.

## Local verification

| Check | Result | Scope |
|---|---|---|
| `go test ./...` from `server` | PASS; final HTTP API run 8.946s | Full ordinary suite; the real-database test is skipped without its opt-in |
| `go vet ./...` from `server` | PASS | Go static checks |
| Focused default invocation | PASS with expected SKIP | Compilation and safe default only; not database execution |
| Opt-in with a forbidden database name | Expected FAIL before connection | Independently checked by the coordinating agent and reviewer |
| Independent security/test review | PASS | Actual store/queries, lock observation, writer completion, safety ceiling, role privileges and fixture isolation |
| Runner `bash -n` and actionlint v1.7.7 | PASS | Bash syntax through Ubuntu WSL and GitHub Actions configuration; ShellCheck is not installed |
| Linux/amd64 static cross-compilation | PASS | ELF64/x86-64 header verified; the actual Linux binary lists the exact test through WSL |
| Eleven mocked Docker lifecycle and trace controls | PASS | Success, exit propagation, missing test, skip/missing-phase rejection, foreign ownership, cleanup failure, create failure, bounded/redacted diagnostics and inherited xtrace suppression; these use a mock CLI, not PostgreSQL |
| Actual isolated PostgreSQL execution on this Windows host | NOT VERIFIED locally | Docker CLI exists on this host, but its engine pipe is unavailable; no daemon was started. Hosted execution is recorded separately below |

`git diff --check`, new-file whitespace checks and Go formatting pass. No local database, trust store, firewall policy or second PC was changed for this test.

## Hosted CI evidence

**PASS — required isolated PostgreSQL runner in the server job.** GitHub Actions run [47627984950](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950) completed successfully for exact commit `b74a7f8fe41b7567b41fe7323072c8aab48b431b`. An agent verified that full SHA and the succeeded conclusion on all eight job pages; the coordinating agent independently checked the aggregate and server page, including the new step name. The committed workflow runs `Verify direct WebSocket revalidation against isolated PostgreSQL` without a conditional or `continue-on-error`. The runner requires the exact test to exist, return success, contain no skipped subtests and reach both recovery markers; its cleanup must also succeed.

| Job | Conclusion | Duration |
|---|---|---|
| [frontend](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737155) | succeeded | 14s |
| [server](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737062) | succeeded | 1m14s |
| [component-inventory](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737063) | succeeded | 16s |
| [rust-audit](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737089) | succeeded | 3m49s |
| [desktop-windows](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737212) | succeeded | 4m00s |
| [windows-installer](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737109) | succeeded | 8m15s |
| [compose](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013736944) | succeeded | 1m40s |
| [deployment-validation](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950/job/146013737146) | succeeded | 1m28s |

This establishes automated evidence for the actual PostgreSQL table-lock scenarios and real-loopback writer/socket cleanup through the mandatory runner's pass gates. Public job pages require sign-in to view logs, so individual phase output, PostgreSQL assertion durations and raw test/container logs were not directly inspected. No per-phase timing is claimed. This run also covers the preceding cooperative-store real-WebSocket regression and all six production fixes. Subsequent documentation-only commits are not part of this run.

The component-inventory job no longer shows the earlier missing-`go.sum` cache warning. The installer job still warns that the pinned `upload-artifact` action's Node20 runtime is forced to Node24; the job succeeded. No action-version upgrade or Release was performed as part of this verification.

The documentation follow-up updates nine Markdown files. Local validation passed all 75 relative file links and `git diff --check`; an independent review matched the CI table against the confirmed job records and checked that local, hosted and outstanding fault/device scopes remain distinct. No production or test source changed after the verified source commit as part of this documentation follow-up.

## Limits and remaining acceptance

A responsive PostgreSQL server waiting on a table lock can receive the driver's cancellation request. This is distinct from a network blackhole affecting established database connections or the separate cancellation connection. Even a passing run does not establish a hard two-second end-to-end termination bound, physical native cleanup, two-PC media/input, public P2P/TURN or long-duration recovery.

The first query can start after the one-second periodic timer because socket writes, scheduling and other pump work can delay it. The two-second deadline is shared by the identity queries after the check begins. Keep that distinction when interpreting results.

G1 remains active. Complete the physical [two-Windows runbook](lan-two-pc-runbook.md) and record its evidence before stage acceptance. No Release was published and G2 has not started.
