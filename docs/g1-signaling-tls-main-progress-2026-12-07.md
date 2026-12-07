# G1 Signaling TLS Main-Process Regression — 2026-12-07

Task: `G1-SRV-TLS-MAIN-01`

Status: **AUTOMATED — hosted Linux subprocess tests; G1 remains IN PROGRESS**

## Scope and trust model

`server/cmd/signaling/main_tls_linux_test.go` adds two real-main regression paths: verified HTTPS/WSS startup followed by SIGTERM, and rejection of two invalid TLS configurations. A temporary ECDSA private CA signs a separate non-CA server leaf with the `127.0.0.1` IP SAN and server-auth usage. The chain and private key live in the test's temporary directory.

The HTTP client and WebSocket dialer use an explicit `RootCAs` pool containing that test CA, with normal certificate-chain and hostname verification. Neither client sets `InsecureSkipVerify`; no certificate is installed in system trust and no production certificate or credential is used. Client transports disable proxy lookup. The child uses a synthetic environment whitelist, loopback addresses, an empty `DATABASE_URL` for in-memory identity storage and cleared external-service settings. Production code is unchanged.

## Automated scenarios

### Verified HTTPS/WSS and SIGTERM

1. Generate the temporary CA, leaf, chain and key; reserve and release a loopback port for the child.
2. Start the real signaling `main()` in the test-binary subprocess with its certificate/key and HTTPS public base URL.
3. Verify HTTPS `/healthz`, register synthetic host/controller accounts, then create, join and approve a session over HTTPS.
4. Connect both peers over certificate-verified WSS, authenticate them and require `ready` from each.
5. Send SIGTERM, require close code `1001` from both sockets and require successful process exit (code `0`).

The reserve/release handoff leaves a port-selection race: another process can bind before the child does. The test does not claim exclusive reservation across startup.

### Invalid TLS inputs

`TestMainRejectsInvalidTLS` runs separate children for a certificate without its key and a public base URL `https://127.0.0.2` that mismatches the leaf SAN. Each must exit with code `1`, include `TLS configuration is invalid` and its specific missing-pair or SAN-mismatch reason, and omit the `signaling server started` marker. These are two concrete validation cases, not coverage of every invalid certificate or startup error.

## Verification evidence

Tested source revision: `73526b6a5c624077d4f4cf93f136e15f33f82114`.

| Check | Result | Scope |
|---|---|---|
| Explicit Windows compilation including Linux-named test files | **PASS** | Compile evidence only; ordinary Windows package selection excludes `_linux_test.go`. |
| Explicit Windows invalid-TLS behavior tests | **PASS** | The missing-key and SAN-mismatch rejection paths ran on Windows. This is not a successful Windows TLS/SIGTERM result. |
| Successful real-main HTTPS/WSS and SIGTERM scenario | **PASS — Linux CI** | The hosted Linux suite is the runtime evidence for the successful dual-peer path and signal handling. |
| Hosted Linux `go test -race ./...` in `server` | **PASS** | `cmd/signaling` package duration was `5.375s`. This package duration is not a shutdown guarantee. |
| [Server job 146377111146](https://github.com/hajimi1214/RemoteAssist/actions/runs/47742621308/job/146377111146) | **PASS** | Exact tested source above. |
| [Workflow run 47742621308](https://github.com/hajimi1214/RemoteAssist/actions/runs/47742621308) | **PASS — completed/success, 8/8 jobs** | All eight workflow jobs succeeded for that source revision. |

## Reproduction commands

Run from the repository root. Explicit file selection below compiles the Linux-named files on Windows; the selected behavior test is only the two invalid-TLS cases. It does not run or claim the successful TLS/SIGTERM path on Windows.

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
go test @testFiles -run '^TestMainRejectsInvalidTLS$'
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

The HTTPS client timeout and WSS handshake timeout are each three seconds. Health startup polling uses the shared ten-second bound, and socket reads use eight-second deadlines. After checking socket closure, the successful scenario waits up to fifteen seconds for child exit. Each invalid-input child has a fifteen-second exit wait. Failure cleanup kills an unreaped child and waits up to five seconds on the same buffered wait channel. These are separate waits, not a strict fifteen-second total wall-clock bound from SIGTERM or a production shutdown guarantee.

The shared TLS subprocess helper has exactly one `Wait()` goroutine per child. Successful-path output is discarded. Invalid-input stdout is captured in one `bytes.Buffer`, stderr is discarded, and the buffer is read only after `Wait()` completes stdout copying. Timeout paths do not inspect the buffer. The buffer has no explicit byte cap; assertions report fixed failure messages instead of raw logs or configuration paths.

## Limits and remaining acceptance

- This establishes private-CA loopback HTTPS/WSS within the Go test environment. It does not verify peer-PC CA installation/revocation, Windows certificate-store behavior, a packaged WebView or public TLS issuance and reachability.
- The successful TLS/SIGTERM path is verified on Linux CI; no Windows service signal or successful Windows TLS shutdown claim is made.
- The TLS child uses in-memory identities and synthetic peers. It does not exercise real PostgreSQL, Docker, TURN, media, input, remote devices, public P2P/relay or deployed client UI/native recovery. Active sessions remain in memory and end on restart.
- The two negative cases do not establish every invalid TLS configuration or all startup-failure handling. See the separate [database-startup report](g1-signaling-database-startup-failure-progress-2026-12-07.md) and [occupied-listener report](g1-signaling-bind-failure-progress-2026-12-06.md) for their own scopes.
- Physical two-Windows LAN and public-network gates remain open in the [acceptance checklist](acceptance-checklist.md), [two-PC runbook](lan-two-pc-runbook.md) and [known limitations](known-limitations.md).

G1 remains **IN PROGRESS**. G2 remains **NOT STARTED**. No Release was published.

## Source and documentation revisions

Run `47742621308` tested source revision `73526b6a5c624077d4f4cf93f136e15f33f82114`. This report and its [verification-matrix](verification-matrix.md) summary are later documentation changes; no independent CI pass is claimed for those documentation changes.
