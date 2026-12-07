# G1 PostgreSQL established-connection blackhole baseline — 2026-12-07

Task: `G1-WS-BLACKHOLE-01`

Status: **FAIL — the current product did not stop either WebSocket writer within the shared eight-second guard while a valid database blackhole remained enabled. G1 remains IN PROGRESS; G2 remains NOT STARTED.**

Baseline source: `ff02115a34f7bcbb86abc6196e495fd7a7d5e0a9`, committed and pushed normally. This test-only commit changes the existing runner and three Go test files; it does not change production code, the PostgreSQL driver, dependencies or CI workflow. The earlier [responsive PostgreSQL table-lock result](g1-postgres-revalidation-fault-progress-2026-12-06.md) retains its original passing scope. It did not cover this two-path network fault.

## Quick start: locate or reproduce the scoped result

Open [CI run `47804457536`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47804457536), select the [`server` job `146578632260`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47804457536/job/146578632260), and read step 8, `Verify direct WebSocket revalidation against isolated PostgreSQL`, separately from the preceding ordinary Go suite. That mandatory step failed. The public annotation contains the strict numeric/boolean verdict reproduced below; raw detailed logs were not read.

On an appropriate disposable development or CI environment with Go, Docker Engine, Bash, OpenSSL and the standard shell utilities available, run from the repository root:

```bash
bash scripts/test-postgres-revalidation.sh
```

The runner creates its own database and container. Do not point it at an operator database or supply production credentials. It refuses an unavailable Docker engine; it does not start one. The baseline command is expected to report the fault assertion as a failure on the tested source. An ordinary `go test ./...` skips the opt-in database test and cannot reproduce or establish this result.

## Scenario and result interpretation

The existing guarded top-level `TestPostgresDirectWebSocketRevalidationDeadline` now runs `users`, `devices`, then `blackhole` sequentially. Production migrations and the dedicated empty-owned-database checks remain in place. A distinct runtime role can read the identity tables but cannot write them or create schema objects. The administrator connects directly to fixed container loopback PostgreSQL; the production `identity.PostgresStore` and identity service connect through a test-only loopback proxy.

The blackhole case holds two `sql.Conn` leases simultaneously and pings each, returns them to a pool with maximum open/idle count two, authenticates two actual host/controller WebSockets, and confirms a healthy production identity query. The pool must settle with two open, idle connections before the fault begins.

`EnterBlackhole` shares synchronization with upstream dialing and both forwarding paths. After its barrier returns, existing endpoints remain open and traffic in both directions is silently discarded. Every newly accepted connection is drained without opening an upstream PostgreSQL connection. This also blocks the driver's independent cancellation path. Only the fixed first eight bytes of a new connection can be classified as a PostgreSQL CancelRequest header; no PID, secret key, SQL, authentication payload or credential is logged.

All main assertions share `faultAt + 8s`, including the actual socket-read deadlines. Passing would require both established pairs to show discarded traffic, both writers to finish, session capabilities and peers/send channels to be invalidated, both WebSockets to close without treating a timeout as closure, and the runtime pool's `InUse` to reach zero. The final time and fault counters are checked before accepting success. A 15-second PostgreSQL statement ceiling and 90-second test-process ceiling are fixture safety bounds, not substitutes for this eight-second guard or a two-second end-to-end SLA.

The proxy seals its main verdict before recovery can close any owned old connection. A failing assertion calls `t.Error`; later successful recovery cannot replace that failure. After sealing, recovery may close the old protocol connections and permit fresh connections for a restricted production `LiveDevicePair` query. Discarded protocol bytes are never replayed.

## Exact-source hosted observation

The coordinating agent read the public job page at **10:54:15 UTC on 2026-12-07**. Its step data is tied to source `ff02115a34f7bcbb86abc6196e495fd7a7d5e0a9`, run `47804457536` and server job `146578632260`.

| Public step | Result | UTC interval on 2026-12-07 |
|---|---|---|
| 4 — `go test -race ./...` | **SUCCESS** | 10:52:41–10:52:58 |
| 5 — `go vet ./...` | **SUCCESS** | 10:52:58–10:53:09 |
| 6 — `go mod verify` | **SUCCESS** | 10:53:09–10:53:09 |
| 7 — `govulncheck` | **SUCCESS** | 10:53:09–10:53:16 |
| 8 — mandatory isolated PostgreSQL runner | **FAILURE** | 10:53:16–10:53:51 |

The 35-second duration belongs to the complete runner step, including build and fixture work. It is not the blackhole assertion duration or a product latency measurement. The whole workflow reached **FAILURE** in **11m53s**, confirmed at **11:05:37 UTC on 2026-12-07** for the exact source: `server` failed and the other seven jobs succeeded. This replaces the earlier in-progress aggregate observation; the passing jobs do not override the failed mandatory PostgreSQL gate.

The public error annotation was:

```text
postgres-revalidation-blackhole-verdict=writersClosed:0,affectedPairs:2,runtimeInUse:2,faultEnabled:true,forwardedAfterFault:0,proxyClosesBeforeVerdict:0,newConnectionsBlocked:2,cancelRequestsBlocked:2,reason:1
```

| Field | Observed value | Meaning within this fixture |
|---|---|---|
| `writersClosed` | `0` | Neither writer-completion channel had closed at the main verdict. |
| `affectedPairs` | `2` | Both selected, established pre-fault pairs had traffic discarded. New connections cannot satisfy this count. |
| `runtimeInUse` | `2` | Both application runtime pool connections remained in use. This is not a PostgreSQL backend-count measurement. |
| `faultEnabled` | `true` | The fault was still active when sealed. |
| `forwardedAfterFault` | `0` | No bytes were forwarded after the fault barrier. |
| `proxyClosesBeforeVerdict` | `0` | Proxy-initiated closure had not manufactured the main result. |
| `newConnectionsBlocked` | `2` | Two new connections were absorbed without reaching PostgreSQL. |
| `cancelRequestsBlocked` | `2` | Both supplied the recognized fixed CancelRequest header. Actual driver cancellation traffic was observed; successful server-side cancellation was not. |
| `reason` | `1` | The writer-completion/deadline condition failed. With `writersClosed:0`, neither writer satisfied it. |

These counters establish a failure under the intended blackhole rather than an unexercised or prematurely released fault. They do not establish the values of assertions that follow writer completion in the main chain: capability invalidation, peer/send-channel removal and socket closure were not reached as passing main assertions.

An independent test engineer read both public run and job pages with HTTP 200 at **11:03:55 UTC**, verified the exact commit link and step-source mapping, and confirmed the same failed step interval and identical strict verdict. The engineer classified this as a valid product cancellation/revalidation failure under the unchanged eight-second guard, with no observed fixture-induced closure or forwarding bypass before the verdict. These counts are the committed fixture's observations, not an independent packet capture; the driver-source causal analysis and any future fix remain separate evidence.

Raw detailed logs, individual phase output, recovery markers and ownership-cleanup outcome were not independently read in this observation. One anonymous request to the step-8 log endpoint returned HTTP 404 with a sign-in page; no credentials were sought and no raw log was obtained. The independent check also found zero fixed recovery phases on the public run/job pages and requested neither log endpoints nor artifacts. Recovery and cleanup are **NOT VERIFIED from direct log observation**. A failed mandatory step cannot establish that they passed. The source contains bounded owned cleanup, but source presence is not runtime evidence. Ignored local observation files are `.local/g1-postgres-blackhole-public-server-job.json`, `.local/g1-postgres-blackhole-ci-result.json` and `.local/g1-postgres-blackhole-independent-public-baseline-2026-12-07.json`; they are not public source artifacts.

## Test and runner reference

There is no new product HTTP endpoint, WebSocket message or Tauri IPC command. These are private test-helper and runner contracts:

| Operation | Input and output | Boundary |
|---|---|---|
| `EnterBlackhole(ctx)` | Bounded context → fault time or error | Requires exactly two established pairs; dialing and forwarding cannot cross the returned barrier. |
| `Snapshot()` / `SealVerdict()` | No network input → counters; sealing freezes the fault verdict | Main result precedes any fixture-driven socket close. |
| `RestoreForRecovery(ctx)` | Bounded context → error or owned-old-connection teardown and new-connection forwarding | Refuses recovery before sealing; it cannot clear a recorded test failure. |
| `Close(ctx)` | Bounded context → cleanup result | Acts on retained owned handles and joins proxy work; it does not search for or stop unrelated services. |
| Runner | Dedicated generated fixture → process status and allowlisted diagnostics | Requires the exact top-level test and `blackhole` subtest PASS, all seven fixed blackhole phases, prior users/devices recovery, no SKIP, and successful owner-checked cleanup. |

The runner retains the PostgreSQL 16 Alpine image pinned to the production digest, `--network none`, loopback-only listening, tmpfs data, a read-only static-test-binary mount, generated invocation credentials and execution as the container's `postgres` user. It removes only the exact ownership-checked container and known files in its marked temporary directory. The diagnostic cap is 32 lines; a GitHub notice/error is emitted only for a strictly matched verdict containing fixed labels, counters and booleans. Native panic, database and arbitrary Docker output are withheld.

## Local checks and independent review

| Check | Result and scope |
|---|---|
| Developer `go test ./...` and `go vet ./...`, from `server` | **PASS**; HTTP API suite 10.874s. Default database test SKIP is expected and is not PostgreSQL acceptance. |
| Linux/amd64, `CGO_ENABLED=0` test compilation | **PASS**; ELF header checked, 12,819,432 bytes; compiled artifact was not executed locally. |
| Independent synthetic proxy controls | **PASS**, four tests in 0.555s. Loopback synthetic bytes cover forwarding/discard/recovery, allowed addresses, two-pair setup and bounded barrier/cleanup. |
| Independent synthetic proxy race checks | **PASS**, four controls × three runs, 12 passes, zero failures and zero race warnings in 4.352s. Go 1.26.11 windows/amd64 with the existing LLVM-MinGW clang 23.1.6; only child-process compiler settings changed. |
| Independent Go source review | **PASS — no confirmed findings**; frozen hashes matched, including shared deadline, EOF attribution, barrier, failure retention and owned teardown. A separate focused control run passed in 0.620s. |
| Runner control mocks | **PASS**, 16 cases; missing phases/PASS, SKIP, nonzero status, strict diagnostics, malformed verdict, annotation and exact cleanup controls. No real PostgreSQL is used by these mocks. |
| Runner independent review, Bash syntax, Go formatting and diff checks | **PASS** within their reviewed scope. |

These local checks validate test mechanics. The hosted failing verdict supplies the real PostgreSQL/current-driver baseline; the synthetic cancellation-header control alone would not do so. No local Docker engine, PostgreSQL service or RemoteAssist client was started for this baseline preparation.

## Remaining work and limits

Retain this failed baseline and the unmodified guard while designing and independently reviewing a production fix. The cooperative query context and separate CancelRequest do not establish termination of the original blackholed read. No driver upgrade, driver migration, goroutine early-return workaround or production fix is part of this commit or report.

A future passing result must identify its separate source revision and exact CI run and satisfy the same active-fault, eight-second and recovery gates. Application-side pool release does not prove remote PostgreSQL backend disappearance. Native/UI cleanup, long-duration failures, installed Windows 10/11 packaged authentication, physical two-Windows authorization/video/input/disconnect/recovery, peer CA trust and public P2P/TURN remain outside this test and require their existing acceptance evidence.

## This change

- Adds the real established-connection blackhole baseline and four synthetic proxy controls through the existing mandatory runner.
- Records the observed **FAIL** with exact source, run, step and strict public verdict.
- Separates observed driver CancelRequest traffic from unverified server-side cancellation, recovery and cleanup.
- Updates current verification, known limitations, acceptance and roadmap references while preserving historical reports and the G1/G2 stage gates.
