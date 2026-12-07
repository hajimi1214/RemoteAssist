# G1 bounded PostgreSQL cancellation repair — 2026-12-07

Task: `G1-WS-BLACKHOLE-02`

Status: **PASS — scoped local/source review, exact-source hosted CI 8/8 and isolated PostgreSQL R1. G1 remains IN PROGRESS; G2 remains NOT STARTED.**

Updated on **2026-12-08, Asia/Shanghai (+08:00)** for the genuine-pq COPY follow-up, full parent race/vet, independent source/test review and committed-source hosted PostgreSQL result. The report filename retains its original 2026-12-07 date; earlier unchanged pq runs retain their actual December 7 timestamps.

The implementation was committed and pushed as [`dc1da8b345ecf9eec85740f3f12caf7be240a02a`](https://github.com/hajimi1214/RemoteAssist/commit/dc1da8b345ecf9eec85740f3f12caf7be240a02a). Hosted [run `47880876877`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47880876877) uses that exact source and completes successfully with all eight jobs passing, including the mandatory isolated-PostgreSQL step. The [failed actual PostgreSQL baseline](g1-postgres-blackhole-baseline-progress-2026-12-07.md) remains historical evidence at its own source; the separate successful follow-up below does not rewrite it.

## Five-minute maintainer check

With this checkout, Node.js 24 and the project's Go 1.26.11 toolchain available, run from the repository root:

```text
node scripts/verify-libpq-provenance.mjs
go -C server test ./internal/identity -run '^TestPostgresDriverPoisonsBeforeGrace$' -count=1 -timeout=30s
```

Both commands were executed for this documentation check and passed. The first reports 68 files and patch SHA-256 `85679f64263fbb514aa98a3514559ea4b9290192c512d485f6dc75840ffcad02`. The second reports `ok` for `internal/identity`; its controlled cancellation verifies that the connection is invalid before the graceful attempt and that an independent connection stays usable. It starts no PostgreSQL server or RemoteAssist application. A first toolchain download is outside the five-minute check.

For the complete nested-module cancellation check, run:

```text
node scripts/test-libpq-cancellation.mjs
```

This pins its child Go toolchain to 1.26.11 and requires a supported race C compiler. Its observed success line is `PASS libpq-cancellation top_level=11 leaf=43 completions=49 skipped=0 race=true`. Parent-module `go test ./...` does not discover these nested-module tests. The [patch maintenance instructions](../server/third_party/libpq-provenance/README.md) describe compiler prerequisites, provenance, updates and removal.

## Behavior and operator limits

The [approved design](g1-postgres-cancellation-design-2026-12-07.md) is implemented at the existing [`identity.OpenPostgres`](../server/internal/identity/postgres_store.go) boundary. Its API, callers, SQL, schema and TLS/authentication policy remain unchanged. There is no new HTTP endpoint, WebSocket message, database option or operator setting.

For an established connection, one owner immediately marks the connection unusable when cancellation wins. It sends at most one genuine pq CancelRequest using a fresh context capped at one second, then closes the exact primary socket regardless of that request's result. Overlapping transaction/query cancellation shares that attempt; finishing operations wait for its completion. Opening cancellation closes the primary without using uninitialized backend keys. Healthy completion still permits reuse.

The local pq hook bounds its own auxiliary dial, SSL/TLS, packet write and EOF drain. It retains earlier absolute deadlines, rejects later or zero deadline widening, and binds its stopped/joined Close callback to the original hook context rather than pq's short-lived dial child. pq's existing cancellation encoding remains unchanged. See the [hook source](../server/third_party/libpq/cancellation_context.go) and its [direct tests](../server/third_party/libpq/cancellation_context_test.go).

Poison and final permission to enter each driver I/O stage use the same owner lock. If poison wins, a new delegate call is rejected. If the call was already admitted, cancellation may reach PostgreSQL before the SQL becomes active. Local termination, no reuse and no automatic replay do not prove that an INSERT or COMMIT was not applied, or that every backend query disappeared. A caller must not replay an uncertain write solely because its context was canceled. Contextless operations with a live, unbounded original context gain no arbitrary timeout. The one-second graceful budget is not an end-to-end latency SLA or a hard two-second cutoff.

## Internal integration reference

These are existing or project-private Go boundaries, not new remote APIs. The examples use controlled peers or mock driver values and need no operator database credentials.

| Boundary | Input and result | Minimal executable example from repository root |
|---|---|---|
| `OpenPostgres(ctx, databaseURL) (*sql.DB, error)` | Existing context and pq configuration; initialized pool or sanitized error preserving its inspectable cause. Each physical Connect rereads current PG environment values; explicit DSN values retain precedence. | `go -C server test ./internal/identity -run '^TestOpenPostgres' -count=1 -timeout=30s` |
| Physical pq `CancelContext(ctx) error` | Live finite-deadline context and context-aware dialer; genuine auxiliary CancelRequest or error. Nil/missing-deadline/pre-canceled input and a legacy-only dialer fail before dialing. The hook does not close the primary socket. | `node scripts/test-libpq-cancellation.mjs` |
| Owner/guard and Conn/Stmt/Rows/Tx wrappers | Original operation context; shared poison/abort completion, terminal socket disposal and context-compatible cancellation error. A canceled operation does not expose `driver.ErrBadConn` as a retry signal after I/O may have occurred. | `go -C server test ./internal/identity -run '^TestPostgresDriver' -count=1 -timeout=120s` |

The source boundaries are [`postgres_driver.go`](../server/internal/identity/postgres_driver.go), [`postgres_driver_conn.go`](../server/internal/identity/postgres_driver_conn.go) and [`postgres_driver_results.go`](../server/internal/identity/postgres_driver_results.go). Coverage includes Rows through result sets/drain, prepared and legacy statements, transaction context through Commit/Rollback, pool validity and ambiguous-write no-retry behavior. The [genuine-pq COPY regression](../server/internal/identity/postgres_driver_cancellation_test.go) supplements adapter-mock legacy COPY controls with the actual connector, `pq.CopyIn` and pq's asynchronous reader against a controlled protocol peer. Healthy actual-PostgreSQL compatibility, including COPY, is established separately by the successful mandatory hosted step below.

The COPY buffered-reader case observes exit of the original socket's blocked Read and zero outstanding raw reads; it does not establish that every instruction of an unobserved private pq goroutine has returned. The statement-Close and zero-argument Exec cases complete the actual CopyData/CopyDone writes, withhold final peer responses, then cancel while the operation remains pending; both additionally complete through pq's real done-wait path. These controls verify one shared cancel, terminal primary Close and no reuse/replay without claiming an actual PostgreSQL outcome.

## Local execution evidence

Environment: Windows amd64, Go 1.26.11; race checks use the existing LLVM-MinGW clang 23.1.6 compiler with child-process-only `CC`, `PATH` and `CGO_ENABLED=1`. Source and test hashes were checked before and after the recorded runs. Final identity and parent-suite runs below include the genuine-pq COPY follow-up; production source was unchanged by that test addition. All stated times are Asia/Shanghai (+08:00). No host application, PostgreSQL service, Docker daemon, system CA trust, firewall or UAC change was needed.

| Check | Result and scope |
|---|---|
| Genuine-pq COPY affected race, `go test -race -json -count=5 -timeout=60s -run '^TestPostgresDriverGenuinePQCopyCancellation$' ./internal/identity` from `server` | **PASS**, 5 top-level / 15 leaf executions, 2026-12-08 00:28:30–34; zero failures, skips or data-race warnings. |
| Identity focused, `go test -json -count=1 -timeout=120s -run '^TestPostgresDriver' ./internal/identity` from `server` | **PASS**, 46 top-level / 94 leaf executions, 2026-12-08 00:32:28–32; zero failures or skips. The original 32 top-level tests are retained. |
| Identity focused race, same package/selection with `-race -count=5 -timeout=180s` | **PASS**, 230 top-level / 470 leaf executions, 2026-12-08 00:32:36–56; zero failures, skips or data-race warnings. The strengthened normal-Close join assertion is included. |
| Nested pq focused, `go test -json -run '^TestCancelContext' -count=1 -timeout=90s .` with Go 1.26.11 from `server/third_party/libpq` | **PASS**, 11 top-level / 43 leaf executions, 2026-12-07 22:38:59–22:39:04. Thirteen acceptance requirements map to these tests and their stage subcases; they are not thirteen top-level tests. |
| Nested pq race, same selection with `-race -count=5 -timeout=120s` | **PASS**, 55 top-level / 215 leaf executions, 2026-12-07 22:39:14–33; zero failures, skips or data-race warnings. The actual CI wrapper also passes; pq source is unchanged by the COPY follow-up. |
| Parent `go test -race -count=1 -json ./...` from `server`, including final COPY source | **PASS**, five test-bearing packages and 358 test-pass completions, zero failures and data-race warnings. The full race/vet checks ran on 2026-12-08 00:30:01–27. The sole skipped test is `TestPostgresDirectWebSocketRevalidationDeadline`, the opt-in actual-PostgreSQL test; three command packages contain no tests and are not three skipped test cases. This skip is not R1 evidence. |
| Parent `go test -json ./...`, earlier run | **PASS**, before the test-only normal-Close join strengthening and COPY follow-up. The final full race run above covers both additions; production source did not change. |
| `go vet ./...` from `server`, final COPY source | **PASS**, in the 2026-12-08 00:30:01–27 full race/vet check window. |
| `go mod verify`; `go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./...` from `server` | **PASS**, prior checks on unchanged production/module source; vulnerability scan reports no vulnerabilities. Module-cache verification does not authenticate the local replacement. |
| Windows signaling/migrate builds; Linux amd64 offline `CGO_ENABLED=0` builds | **PASS**. Windows executables were not launched. Linux outputs were checked as static ELF64 amd64 with Go build information. Builds do not establish deployment or application behavior. |
| Offline pq provenance and isolated source-verifier controls | **PASS**, authenticated upstream inventory, exact declared patch, 15 controls, and fresh temporary Git checkout with `core.autocrlf=true`; all 68 module-file byte hashes match. |
| `npm run licenses:check`, Node syntax and diff whitespace checks | **PASS**, 557 component records; only the pq inventory row changes for this patch. |
| Final independent source/test review | **PASS**, 2026-12-08; no findings in the final production/test candidate, including the genuine-pq COPY increment. This is source/test acceptance for a development candidate, not actual-PostgreSQL repair acceptance. |

One initial COPY protocol-fixture run timed out at 2026-12-08 00:16:42 after ten minutes. Its peer expected `BEGIN` while pq sent `BEGIN READ WRITE`; the failing peer path also failed to close its side. The fixture now accepts the actual command, defers Close on both peer goroutines and retains a separate transaction safety deadline. Explicit cancellation must still return `context.Canceled`; that deadline cannot satisfy the final oracle. The initial failure is retained separately from all subsequent passing runs and is not classified as a production failure. Earlier identity counts of 45/91 and 225/455 describe the preserved pre-COPY runs, not the final candidate.

Direct hook controls cover missing/early context cancellation, dial/SSL/TLS/write/drain failures, invalid TLS peers, earlier/later deadlines, conn-plus-error and late-connection cleanup, callback stop/join, option isolation, and a healthy nonzero `connect_timeout` after pq cancels its temporary dial child. Identity controls additionally exercise genuine TLS cancellation wiring and CancelRequest arriving at a synthetic idle peer before a later Exec/COMMIT. These peers do not prove PostgreSQL backend disappearance or nonexecution.

## Source provenance and reproducibility

The local replacement contains the official pq v1.10.9 snapshot: upstream commit `2a217b94f5ccd3de31aec4152a541b9ff64bed05`, 66 original files, two local Go additions, and one declared upstream-file edit raising the nested module minimum from Go 1.13 to Go 1.21. The application remains on Go 1.26.11. The require pin remains v1.10.9; the component is identified as v1.10.9 plus `remoteassist-bounded-cancel-1`, not unchanged upstream. Upstream MIT and local Apache-2.0 notices are retained.

The public [upstream inventory](../server/third_party/libpq-provenance/upstream.json), [patch manifest](../server/third_party/libpq-provenance/patch.json) and [exact patch](../server/third_party/libpq-provenance/bounded-cancel.patch) provide portable source identities. The patch SHA-256 remains `85679f64263fbb514aa98a3514559ea4b9290192c512d485f6dc75840ffcad02`. The final added identity cancellation test, including genuine-pq COPY coverage, has SHA-256 `b599b47d7f03c827ba1f58ca60fdb7982d3eab3a6c84a3ad6abe6b8f58a5d9bb`; the pre-COPY `9b3aabe21cf99295f9139ee532002e77ee32202784a2c1087182ce87abb6b3b1` source remains represented only by its earlier evidence.

The [source verifier](../scripts/verify-libpq-provenance.mjs) authenticates the original file inventory against the retained official module checksum and rejects undeclared changes. [CI](../.github/workflows/ci.yml) runs it through the nested race wrapper before the parent Go suite. The [Dockerfile](../server/Dockerfile) copies the replacement before `go mod download` and includes both license notices. The exact-source hosted Compose and deployment-validation jobs pass as part of the successful eight-job workflow; this isolated automation does not establish an operator-owned production deployment.

## Committed-source hosted PostgreSQL evidence — 2026-12-08

Source `dc1da8b345ecf9eec85740f3f12caf7be240a02a`, run `47880876877`, [server job `146844930291`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47880876877/job/146844930291): mandatory step **10, Verify direct WebSocket revalidation against isolated PostgreSQL**, succeeds. Independent public-page verification also sees success for the nested pq wrapper, parent race, vet, module verification and Go vulnerability scan. Raw detailed logs were not read.

The strict public blackhole verdict is directly observed:

```text
postgres-revalidation-blackhole-verdict=writersClosed:2,affectedPairs:2,runtimeInUse:0,faultEnabled:true,forwardedAfterFault:0,proxyClosesBeforeVerdict:0,newConnectionsBlocked:2,cancelRequestsBlocked:2,reason:0
```

The unchanged shared-eight-second assertions, users/devices waiters disappearing before unlock, healthy driver compatibility, migrations/live runtime-role ACL checks, required recovery phases, no SKIP and ownership-safe cleanup follow from the successful mandatory step together with the committed fail-closed [runner](../scripts/test-postgres-revalidation.sh), [revalidation fixture](../server/internal/httpapi/postgres_revalidation_integration_test.go), [blackhole fixture](../server/internal/httpapi/postgres_blackhole_integration_test.go) and [healthy compatibility fixture](../server/internal/httpapi/postgres_driver_compatibility_integration_test.go). Their individual raw markers and an elapsed latency measurement were not read; no new timing or per-case counts are invented. CancelRequest/new-connection counters are observations and do not create a new positive-count gate.

| Evidence | Historical baseline | Separate repair follow-up |
|---|---|---|
| Source | `ff02115a34f7bcbb86abc6196e495fd7a7d5e0a9` | `dc1da8b345ecf9eec85740f3f12caf7be240a02a` |
| Run / server job | `47804457536` / `146578632260` | `47880876877` / `146844930291` |
| Mandatory PostgreSQL step | **FAIL** | **PASS** |
| Writers closed / affected established pairs | 0 / 2 | 2 / 2 |
| Runtime pool `InUse` | 2 | 0 |
| Fault active; forwarded bytes; proxy closes before verdict | true; 0; 0 | true; 0; 0 |

The final workflow snapshot, checked on **2026-12-08 01:52:38 +08:00**, reports **COMPLETED / SUCCESS, 8/8 jobs**, with a workflow duration of **11m11s**. This duration is not a database cancellation latency measurement.

| Hosted job | Job ID | Final conclusion |
|---|---|---|
| frontend | `146844930447` | PASS |
| server | `146844930291` | PASS |
| component-inventory | `146844930450` | PASS |
| rust-audit | `146844930368` | PASS |
| desktop-windows | `146844930066` | PASS |
| windows-installer | `146844929585` | PASS |
| compose | `146844930390` | PASS |
| deployment-validation | `146844930334` | PASS |

These are actual hosted automated regressions and isolated Compose/deployment checks. Operator-owned production deployment, physical Windows and public-network acceptance remain outside their scope. No additional installer artifact inspection, physical installation or remote-session acceptance is inferred from job success.

## Unchanged actual PostgreSQL and G1 gates

The [mandatory isolated runner](../scripts/test-postgres-revalidation.sh) now passes at the separately recorded exact implementation commit above. It also requires healthy driver compatibility, including RETURNING, prepared operations, result-set column information, COPY, commit/rollback and reuse. Its original gates remain:

- Both users/devices queries must already be observed in lock wait, then disappear **before unlock**, while both WebSocket writers and their capability/peer/socket state are released; recovery must pass.
- Both established runtime connections must be affected by the blackhole, the fault must remain enabled, and both writers, actual WebSockets and runtime pool leases must close within the same shared **eight seconds**.
- Verdict sealing must precede recovery, with zero forwarded bytes and zero proxy-driven closes before verdict, reason zero, required recovery phases, no SKIP and ownership-safe cleanup. CancelRequest counts remain observations rather than a new positive-count gate.

No PostgreSQL connection-check parameter, early unlock or longer timeout substitutes for those conditions. The R1 result comes from the separate exact-source hosted step above, rather than from local protocol peers. Its successful eight-job workflow establishes the recorded automated scope; no operator-owned production deployment is established.

Physical Windows installation, packaged authentication, second-PC CA trust, both authorization flows, video, mouse/keyboard, disconnect/recovery and public P2P/TURN remain outside this repair's automated scope. G1 cannot be accepted or G2 started from these automated results. No Release is published.

## This change and rollback

This repair adds the single-owner adapter, the bounded pq hook and regressions, healthy real-PostgreSQL compatibility coverage, explicit nested race/provenance CI, and local-replacement build/license integration. The [design](g1-postgres-cancellation-design-2026-12-07.md) records the alternatives and uncertainty boundary. Roll back through an ordinary coordinated revert of the adapter, replacement and corresponding build/inventory wiring; keep the original failed baseline and mandatory regressions. Do not mix an adapter requiring the hook with an unpatched dependency, rewrite history or relax the gates.
