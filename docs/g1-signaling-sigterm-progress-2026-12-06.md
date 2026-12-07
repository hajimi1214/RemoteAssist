# G1 Signaling SIGTERM Regression — 2026-12-06

Task: `G1-SRV-SIGTERM-01`

Status: **AUTOMATED — hosted Linux subprocess test; G1 remains IN PROGRESS**

## Scope

`server/cmd/signaling/main_sigterm_linux_test.go` adds a Linux-only regression for the real signaling `main()` process receiving SIGTERM during an active synthetic session. The test restarts its own Go test binary with a helper environment marker, uses a whitelist of synthetic environment values, binds only to loopback and sets an empty `DATABASE_URL` to select the in-memory identity store. TLS, TURN, STUN, admin-seed and proxy settings are cleared for this isolated scenario. Production code is unchanged.

This is automated process-signal coverage. It is not a deployed-service restart or physical-client acceptance result.

## Automated scenario

1. Reserve a loopback address, release it for the child process and start the isolated signaling subprocess.
2. Wait for `/healthz`, then register synthetic host and controller accounts.
3. Create a share session, join it and approve the controller.
4. Connect both WebSocket peers and wait for `ready`.
5. Send SIGTERM to the child process.
6. Assert WebSocket close code `1001` at both peers and successful process exit within the test's bounded waits.

The reserve/release step does not hold the port until the server binds. A competing local process can win that port and cause the regression to fail; this scenario does not prove exclusive port reservation across process startup.

## Verification evidence

The tested source revision is `989e177fd6a72713a87404256d9d2c3ea021158e`.

| Check | Result | Scope |
|---|---|---|
| `gofmt -d server/cmd/signaling/main_sigterm_linux_test.go` | **PASS** | No formatting diff after the compilation fix. |
| `git diff --check` | **PASS** | Whitespace check for the source fix. |
| `GOTOOLCHAIN=local go test ./cmd/signaling` in `server` on Windows | **PASS; `[no test files]`** | Windows does not compile or execute the Linux-only test. This is not Linux test evidence. |
| Hosted Linux `go test -race ./...` in `server` | **PASS** | The server package suite includes the Linux-only process regression; `cmd/signaling` completed in `2.795s`. This package duration is not a shutdown guarantee. |
| Hosted server static/dependency checks | **PASS** | `go vet ./...`, module verification and `govulncheck` succeeded. |
| Hosted isolated PostgreSQL revalidation regression | **PASS** | Separate server-job coverage; it does not make this SIGTERM subprocess database-backed. |
| [GitHub Actions run 47735567985](https://github.com/hajimi1214/RemoteAssist/actions/runs/47735567985) | **PASS — 8/8 jobs** | Exact source revision above; [server job 146354678296](https://github.com/hajimi1214/RemoteAssist/actions/runs/47735567985/job/146354678296) completed successfully. |

The first source revision, `c532373b7ed2760f6f9fdc7ee4560129f4bc8fb2`, failed Linux compilation in [run 47660438510](https://github.com/hajimi1214/RemoteAssist/actions/runs/47660438510), server job `146116494353`. Two synthetic-secret declarations used `strings.Repeat(...)` in a `const` expression, which Go does not permit. The test assertions did not run in that failed server step. Revision `989e177fd6a72713a87404256d9d2c3ea021158e` moves those declarations to `var`, retaining their initialization values and use in the isolated child environment.

## Time bounds and diagnostics

The HTTP client timeout is three seconds. Startup polling has a ten-second timeout; the WebSocket dialer has a three-second handshake timeout, and socket reads use eight-second deadlines. After checking both socket closes, the test waits up to fifteen seconds for process exit. Failure cleanup kills the child and waits up to five seconds for collection. These are distinct test bounds, not a two-second shutdown guarantee or a strict fifteen-second total wall-clock bound from SIGTERM.

A single goroutine calls `Wait()` and reports through a buffered channel. Failure cleanup uses the same channel after forced termination. Child stdout/stderr are discarded, and diagnostics do not print tokens or response bodies.

## Limits and remaining acceptance

- Active sessions remain in memory; deploy one signaling replica. Restart ends active sessions and does not restore them.
- The terminated subprocess's memory cannot be inspected afterward. This test does not directly prove capability/token removal; the existing session-store unit tests separately cover shutdown cleanup.
- The scenario uses loopback HTTP/WebSocket connections, synthetic accounts and an in-memory identity store. It does not exercise HTTPS/WSS, a live database, Docker, TURN or public connectivity.
- Windows service shutdown, a long-running deployed restart and real client UI/native recovery remain UNVERIFIED by this test.
- The physical two-Windows gate remains open: peer installation and CA trust, LAN authorization, video, mouse/keyboard input, safe disconnect and recovery still require the [two-PC runbook](lan-two-pc-runbook.md).
- Public deployment, public P2P and TURN relay remain subject to separate real-infrastructure evidence. Earlier isolated Docker/PostgreSQL evidence is recorded separately and is not expanded by this task.

G1 remains **IN PROGRESS**. G2 remains **NOT STARTED**. No Release was published. See the [acceptance checklist](acceptance-checklist.md), [verification matrix](verification-matrix.md) and [known limitations](known-limitations.md).

## Source and documentation revisions

The successful workflow above tested source revision `989e177fd6a72713a87404256d9d2c3ea021158e`. This report and its summary links are a later documentation change; no independent CI pass is claimed for that documentation change.
