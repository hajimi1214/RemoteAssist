# G1 Signaling Database Startup Failure — 2026-12-07

Task: `G1-SRV-DB-STARTUP-FAIL-01`

Status: **AUTOMATED — synthetic endpoint and hosted Linux CI; G1 remains IN PROGRESS**

## Scope

`server/cmd/signaling/main_database_failure_linux_test.go` runs the real signaling `main()` against a controlled loopback endpoint that accepts and immediately closes a TCP connection. This injects a PostgreSQL startup-handshake failure; it is not a PostgreSQL server. The child receives synthetic environment values and an explicitly configured synthetic database URL, with `sslmode=disable` so the accepted connection fails during startup rather than SSL negotiation. The test does not change production code or use real credentials.

The executable regression is `TestMainRejectsDatabaseStartupFailure`.

## Automated scenario

1. Open the parent-controlled TCP endpoint on loopback, set an accept deadline and start one accept/close goroutine.
2. Start the real `main()` in a test-binary subprocess configured with the synthetic database URL and loopback signaling address.
3. Require the child to exit unsuccessfully with code `1` and confirm that the endpoint actually accepted and closed its connection.
4. Require the fixed `identity store initialization failed` marker in stdout.
5. Check both stdout and stderr for absence of `using in-memory` and `signaling server started` markers, the full synthetic DSN and its password sentinel.

The assertions establish failure without the tested in-memory fallback or server-start markers, together with redaction of the complete synthetic DSN and password sentinel in the two captured streams. They are not a general proof that every possible connection detail or error format is redacted.

## Verification evidence

Tested source revision: `a10224fb96af1e1fe0e07c1152c1e30497ba227f`.

| Check | Result | Scope |
|---|---|---|
| Explicit Windows compilation including Linux-named test files | **PASS** | Compile evidence from explicitly supplied files; ordinary Windows package selection excludes `_linux_test.go`. |
| Explicit Windows database-startup behavior test | **PASS** | Controlled endpoint, failure exit and fixed output assertions ran on Windows. This does not verify a Windows service. |
| Hosted Linux `go test -race ./...` in `server` | **PASS** | Includes the real-main database startup regression; `cmd/signaling` package duration was `2.747s`. This is not a process-exit or shutdown guarantee. |
| Hosted server static/dependency checks | **PASS** | `go vet ./...`, module verification and `govulncheck` succeeded. |
| Hosted isolated PostgreSQL revalidation regression | **PASS** | Separate server-job evidence; it does not turn the synthetic startup-failure endpoint into real PostgreSQL. |
| [Server job 146372107682](https://github.com/hajimi1214/RemoteAssist/actions/runs/47741059194/job/146372107682) | **PASS** | Exact tested source above. |
| [Workflow run 47741059194](https://github.com/hajimi1214/RemoteAssist/actions/runs/47741059194) | **PASS — completed/success, 8/8 jobs** | All eight workflow jobs succeeded for that source revision. |

## Reproduction commands

Run from the repository root. Explicit file selection below compiles the Linux-named files on Windows; the selected behavior test is the database-startup regression.

```powershell
Set-Location server
$env:GOTOOLCHAIN = 'local'
$testFiles = @(
  "cmd/signaling/main.go",
  "cmd/signaling/main_sigterm_linux_test.go",
  "cmd/signaling/main_bind_failure_linux_test.go",
  "cmd/signaling/main_database_failure_linux_test.go",
  "cmd/signaling/main_tls_linux_test.go"
)
go test @testFiles -run '^$'
go test @testFiles -run '^TestMainRejectsDatabaseStartupFailure$'
gofmt -d @testFiles
git diff --check
```

Hosted Linux CI selects Go 1.26.11 and runs the platform-selected race suite from `server`:

```sh
cd server
go test -race ./...
```

These are local reproduction commands and the CI suite entry point, not additional executions during this documentation change.

## Time bounds, synchronization and diagnostics

The synthetic DSN requests `connect_timeout=2`; the parent endpoint has a fifteen-second accept deadline. The subprocess exit wait is fifteen seconds, with a separate five-second forced-kill/reap wait on failure. Endpoint cleanup closes its listener and allows up to five seconds for its accept goroutine to finish; the normal path also collects the accepted-connection result. These are distinct harness limits, not a strict combined wall-clock guarantee or a tested network-blackhole deadline.

Only one goroutine calls `child.Wait()`, reporting through a buffered channel. Stdout and stderr use separate `bytes.Buffer` instances; the parent inspects them only after `Wait()` completes both stream copies. Failure diagnostics are fixed strings or an exit-code mismatch and do not print either buffer, the DSN or password. The buffers have no explicit byte cap and are intended for this controlled startup output.

## Limits and remaining acceptance

- This covers one accepted-and-closed connection during startup. It does not establish authentication, migrations, schema/role validation, all startup failures or timing against an unreachable/blackholed database.
- No real PostgreSQL, Docker, TURN, HTTPS/WSS, remote device, Windows service or public deployment is exercised by this scenario. Separate CI database tests retain their own narrower evidence.
- The child does not create active sessions, video or input. No persistence, client UI/native recovery or physical-device result follows from its failure exit.
- The two-Windows LAN and public-network gates remain open; see the [acceptance checklist](acceptance-checklist.md), [two-PC runbook](lan-two-pc-runbook.md) and [known limitations](known-limitations.md).

G1 remains **IN PROGRESS**. G2 remains **NOT STARTED**. No Release was published.

## Source and documentation revisions

Run `47741059194` tested source revision `a10224fb96af1e1fe0e07c1152c1e30497ba227f`. This report and its [verification-matrix](verification-matrix.md) summary are later documentation changes; no independent CI pass is claimed for those documentation changes.
