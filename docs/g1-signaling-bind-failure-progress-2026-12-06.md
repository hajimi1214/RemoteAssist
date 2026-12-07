# G1 Signaling Occupied-Listener Regression — 2026-12-06

Task: `G1-SRV-BIND-FAIL-01`

Status: **AUTOMATED — hosted Linux server job; G1 remains IN PROGRESS**

## Scope

`server/cmd/signaling/main_bind_failure_linux_test.go` adds `TestMainRejectsOccupiedListener` for one startup-failure path in the real signaling `main()`: its configured loopback port is already occupied. The parent keeps its listener open until the child has exited, rather than releasing and reacquiring the port. The helper runs in a fresh test-binary subprocess with a synthetic environment whitelist, empty `DATABASE_URL` for in-memory identity storage, and cleared TLS, TURN, STUN, admin-seed and proxy settings. Production code is unchanged.

This is a synthetic process-startup regression. It does not verify every startup failure, an actual deployment or a Windows service. It does not poll `/healthz` or treat a `signaling server started` log as proof of a successful bind.

## Automated scenario

1. Listen on `127.0.0.1:0` in the parent and keep the listener open.
2. Start the real signaling `main()` in an isolated child configured to use that occupied address.
3. Wait for the child to exit, using the bounded process wait.
4. Require an unsuccessful process exit with code `1`.
5. After `Wait()` has completed, inspect captured stdout in memory for all four fixed markers: `signaling server failed`, `listen`, `bind` and `address already in use`.

A successful assertion needs both the exit code and the expected failure markers. Merely seeing a startup log or any nonzero exit is insufficient.

## Verification evidence

The tested source revision is `08c5197b3199c2ba46b7503bc8a1a7f801fa00d6`.

| Check | Result | Scope |
|---|---|---|
| Explicit Windows compilation including the Linux-named test files | **PASS** | Compile-only evidence; explicitly naming files is different from the platform-selected package test. |
| Explicit Windows behavior probe | **FAIL — platform diagnostic mismatch** | The Linux-specific `address already in use` log marker did not match Windows error text. This is not a Windows behavior pass and is not included in the Linux claim. |
| Ordinary Windows package selection | **EXCLUDES THIS TEST** | The `_linux_test.go` suffix prevents the occupied-listener regression from being selected by normal Windows package tests. |
| Hosted Linux `go test -race ./...` in `server` | **PASS** | Includes the Linux process regression; `cmd/signaling` completed in `2.692s`. Package duration is not a process-exit guarantee. |
| Hosted server static/dependency checks | **PASS** | `go vet ./...`, module verification and `govulncheck` succeeded. |
| Hosted isolated PostgreSQL revalidation regression | **PASS** | Separate server-job coverage; the bind-failure subprocess itself uses no database. |
| [Server job 146360869352](https://github.com/hajimi1214/RemoteAssist/actions/runs/47737498640/job/146360869352) | **PASS** | Exact source revision above. |
| [Complete workflow run 47737498640](https://github.com/hajimi1214/RemoteAssist/actions/runs/47737498640) | **PASS — completed/success, 8/8 jobs** | Exact source revision above; all eight workflow jobs completed successfully. |

Independent review supplements the runtime evidence: the relevant boundaries are the held-listener lifetime, a single `Wait()` owner, exit-code checking, fixed-marker diagnostics and stdout-buffer synchronization. Review does not replace the successful Linux server job or establish Windows portability.

## Time bounds, output synchronization and diagnostics

The test waits up to fifteen seconds for child exit using the shared process timeout. On failure, deferred cleanup kills the child and waits up to five seconds on the same buffered wait channel. These are separate waits, not a strict fifteen-second total wall-clock or production startup-failure guarantee.

Only one goroutine calls `child.Wait()`. The child writes stdout through the `os/exec` copy path into a single `bytes.Buffer`; stderr is discarded. The parent reads the buffer only after receiving the `Wait()` result, which completes stdout copying first. There is no concurrent parent buffer read while the copy is running. Timeout paths do not inspect the buffer.

The buffer has no explicit byte-size cap; this test captures the short startup-failure output from this controlled child, not arbitrary unbounded service logs. Failure diagnostics print missing fixed markers or the exit-code mismatch, never the captured log body or child configuration.

## Limits and remaining acceptance

- This test covers Linux occupied-port failure only. It does not establish handling of invalid configuration, certificate errors, database startup failures or all other startup errors.
- The error-text marker is platform-specific. The explicit Windows probe failed that marker check; normal Windows package selection excludes the Linux-only test.
- No real Docker, PostgreSQL, TURN, HTTPS/WSS or public deployment is exercised by this child process.
- This test creates no active peer session and makes no claim about media, input, disconnect, restart recovery or client UI/native cleanup. See the separate [SIGTERM report](g1-signaling-sigterm-progress-2026-12-06.md) for its narrower active-session shutdown scenario.
- The physical two-Windows LAN and public-network gates remain open in the [acceptance checklist](acceptance-checklist.md) and [two-PC runbook](lan-two-pc-runbook.md).

G1 remains **IN PROGRESS**. G2 remains **NOT STARTED**. No Release was published. See the [verification matrix](verification-matrix.md) and [known limitations](known-limitations.md).

## Source and documentation revisions

The successful workflow, including its server job, tested source revision `08c5197b3199c2ba46b7503bc8a1a7f801fa00d6`. This report and its summary links are later documentation changes; no independent CI pass is claimed for those documentation changes.
