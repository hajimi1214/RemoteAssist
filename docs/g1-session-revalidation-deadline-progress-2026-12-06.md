# G1 direct-session identity revalidation deadline — 2026-12-06

## Task record

`G1-WS-01` addresses the database-query reliability observation recorded in the earlier [G1 recovery report](g1-recovery-and-request-boundaries-progress-2026-12-06.md). Source commit: `4868051e0b039485352f0370aba56394e51a3467` on `codex/g1-lan-self-hosting-continuation`.

Changed files: `server/internal/httpapi/direct_devices.go` and new `server/internal/httpapi/direct_revalidation_test.go`. One agent implemented the change; another independently reviewed the final diff. Integration review and the focused regression were also completed by the coordinating agent.

G1 remains in progress. This is a signaling reliability change, separate from the G2 database-query load measurement and optimization work.

## Finding

The first WebSocket authentication frame, read pump and periodic write-pump state check all call `directSessionLive`. Its `LiveDevicePair` call reads the owning user and device list. Active pumps passed `context.Background()` without a query deadline. The five-second first-frame read deadline and ordinary socket read/write deadlines do not bound database queries. PostgreSQL `connect_timeout` bounds connection establishment, not an established query.

A blocked query can prevent the pump from processing its other events. If both pumps are waiting on database calls, socket deadlines alone do not finish those goroutines. Shutdown's existing hard socket-close fallback is separate from completion of the database calls or writer goroutine.

## Change

- `directSessionLive` creates one two-second child context for the whole direct-session identity check, sharing the budget across both identity reads and preserving any earlier parent deadline.
- The child context is canceled when the check returns.
- Either an identity error or a canceled/expired context after return rejects the check. A store that returns a late success after cancellation cannot keep the session authorized.
- The existing invalidation path disconnects the session, clears both capability tokens, removes both peer roles and closes their send channels.
- The owner-empty code-session bypass remains unchanged. No query caching, query-frequency change, input authorization change or transport redesign was introduced.

## Verification

**PASS — regression-first evidence.** Before the change, the new tests observed missing/shared-child deadlines and acceptance of a late successful result after cancellation. After the change, tests cover:

- The same bounded context reaches both `GetUserByID` and `ListDevices`.
- An earlier parent deadline is retained; returning cancels the child without canceling the parent.
- A cooperative block in either identity-read stage observes deadline expiration, and failed revalidation clears both session capabilities and both in-memory peers/send channels.
- Parent cancellation and a late nil-error result both fail closed.
- Healthy revalidation retains authorization, and code-session behavior is unchanged.

| Check | Result | Scope |
|---|---|---|
| `go test ./internal/httpapi -run '^TestDirectSessionRevalidation' -count=1` | PASS; coordinating-agent run reported 2.241s | Focused memory/gated-store regressions |
| `go test ./...` from `server` | PASS; HTTP API package reported 5.671s | Complete Go server suite |
| `go vet ./...` from `server` | PASS | Go static checks |
| `git diff --check` | PASS | Changed source/tests |
| Independent final code/test review | PASS | Deadline sharing, cancellation, authorization cleanup, synchronization and fixture cleanup |

Local verification used Windows with Go 1.26.11 under automatic module toolchain selection. `CGO_ENABLED=0`; local race testing was not run. GitHub Actions run [47621311764](https://github.com/hajimi1214/RemoteAssist/actions/runs/47621311764) for exact containing commit `88d05370947a8b2827c09f3608a802ab47064ec5` passed all eight jobs: frontend, server, component-inventory, rust-audit, desktop-windows, windows-installer, compose and deployment-validation. The server job runs the race suite. Public aggregate and individual job conclusions were checked; most step logs require sign-in. This run covers the six production fixes, but predates the additional loopback regression below.

## Additional real-loopback regression

`server/internal/httpapi/websocket_revalidation_test.go` adds `TestDirectWebSocketRevalidationDeadlineStopsBothWriters`. It authenticates actual host/controller WebSockets against the HTTP test server, captures both registered `writerDone` channels, then blocks both periodic ownership reads in a context-aware identity-store wrapper. Both queries must observe deadline expiration. The test waits for both writers to finish and verifies session disconnection, both capability tokens becoming invalid, removal of both peer roles, closed send channels and actual socket closure. Fixture cleanup releases the store even when the implementation lacks deadlines.

**PASS:** focused regression (coordinating-agent run 3.268s), three consecutive agent runs (9.294s total), complete `go test ./...` (HTTP API 8.967s), `go vet ./...`, formatting and whitespace checks, and independent review. An overlay using the pre-fix `direct_devices.go` from `b72533c` failed as expected with a missing-deadline assertion and completed fixture cleanup. No production code was changed for this additional regression. These are real loopback sockets with a cooperative test store, not real PostgreSQL fault evidence.

## Subsequent PostgreSQL and hosted evidence

The loopback regression was committed as `f91d3dc6c3f5c02cffcdd2a84c091d1e49a621b9`. A separate actual PostgreSQL `users`/`devices` table-lock fixture and isolated runner were committed as `b74a7f8fe41b7567b41fe7323072c8aab48b431b`. CI run [47627984950](https://github.com/hajimi1214/RemoteAssist/actions/runs/47627984950) for that exact containing source passed all eight jobs, including server/race and the mandatory PostgreSQL runner. The runner rejects skipped tests and requires both recovery markers. Public step logs require sign-in, so the database conclusion is based on the successful required job and committed runner gates, without claiming direct inspection of individual phase logs.

This extends the evidence to responsive PostgreSQL table-lock waits: both actual WebSocket writers, capabilities, peer roles/send channels and sockets must be cleaned up, and blocked production queries must disappear while the lock is still held; the restricted production lookup must recover after unlock. See the [separate fault-test report](g1-postgres-revalidation-fault-progress-2026-12-06.md) for commands, isolation, failure cleanup and the exact evidence boundary. It does not verify a network blackhole or native cleanup.

## Limits and operator impact

The two seconds are a cooperative identity-query budget. A transient identity error or exceeded budget invalidates the direct session rather than trusting stale ownership. The periodic state check is scheduled every second; socket writes, other pump work and scheduling can delay when it starts. The first authentication frame has its separate read allowance. This is not a promise that every disconnect completes within exactly two seconds.

The pinned `github.com/lib/pq@v1.10.9` cancellation implementation in `conn_go18.go` sends a separate PostgreSQL cancellation request; it does not guarantee a hard interruption of the original established socket under a fully blackholed network. The initial unit tests use a context-aware gated memory store and peers without sockets; the additional regression uses actual loopback WebSockets with a cooperative store. Together they establish application policy and writer/peer cleanup under cooperative cancellation, not a hard PostgreSQL/network termination bound or writer completion under a database blackhole.

**NOT VERIFIED:** an established PostgreSQL connection blackhole, real database-outage timing, real peer socket shutdown/writer completion under that fault, installed Tauri/native input or capture, two physical Windows PCs, public P2P/TURN or long-duration recovery. The local focused regressions used no real database, physical input, screen capture or production infrastructure. The subsequent hosted test uses a disposable PostgreSQL container only for the responsive table-lock scenarios above. Existing loopback tests in the complete server suite retain their own scope.

## Remaining acceptance

Responsive PostgreSQL table-lock waits are now covered by the isolated hosted test. A separate established-connection network-blackhole experiment and native cleanup evidence remain outstanding; record session/socket/writer/native behavior separately and keep the driver limitation visible. Complete the physical two-Windows G1 runbook before stage acceptance; do not promote automated evidence to device or public-network verification. No Release was published and G2 has not started.
