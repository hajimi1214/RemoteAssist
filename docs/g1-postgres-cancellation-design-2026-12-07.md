# G1 bounded PostgreSQL cancellation design — 2026-12-07

Task: `G1-WS-BLACKHOLE-02`

Status: **DESIGN APPROVED after independent review / LOCAL CANDIDATE IMPLEMENTED / final local source/test review PASS on 2026-12-08 / actual PostgreSQL acceptance and runtime fix NOT VERIFIED. G1 remains IN PROGRESS; G2 remains NOT STARTED.**

This is the implementation contract for a private adapter at the existing PostgreSQL connection boundary and a narrowly maintained local pq extension. It supersedes the earlier raw-close-only proposal. Approval of this design is not production acceptance or evidence that the fault is fixed. Local candidate results and reproducible commands are recorded separately in the [bounded-cancellation progress report](g1-postgres-bounded-cancel-progress-2026-12-07.md). The schema, deployment settings and existing acceptance thresholds remain unchanged.

## Background and evidence

The [established-connection blackhole baseline](g1-postgres-blackhole-baseline-progress-2026-12-07.md) records an actual failure at test-only source `ff02115a34f7bcbb86abc6196e495fd7a7d5e0a9`: [run `47804457536`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47804457536), [server job `146578632260`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47804457536/job/146578632260), mandatory PostgreSQL step 8. Both established runtime pairs discarded traffic, the fault remained active, and no proxy forwarding or closure manufactured the result. Neither WebSocket writer finished within the shared eight-second guard; runtime pool `InUse` remained two. Two actual CancelRequest headers were absorbed. Independent public-page verification confirmed the same verdict. The whole run failed, with the other seven jobs successful.

That is runtime failure evidence. The pinned [pq v1.10.9 context implementation](https://raw.githubusercontent.com/lib/pq/v1.10.9/conn_go18.go) provides a source-backed explanation: its watcher sends an independent cancellation request while the original query can remain in its blocking read; the prepared-statement finish path can also wait for the independent cancellation worker. The public verdict alone does not prove the complete causal sequence. Raw detailed job logs, recovery markers and cleanup outcome were not directly read. A future fix needs separate source and exact-run evidence; it cannot replace the failed historical baseline.

The [current dependency declaration](../server/go.mod) pins pq v1.10.9 and Go toolchain 1.26.11. The selected boundary is [`identity.OpenPostgres`](../server/internal/identity/postgres_store.go). Its returned `*sql.DB` serves identity operations and [`cmd/migrate`](../server/cmd/migrate/main.go). The [migration runner](../server/internal/database/migrations.go) and [runtime permission update](../server/internal/database/runtime_permissions.go) use `BeginTx`, context-aware SQL and commit/rollback. Covering direct identity queries alone would leave existing consumers incomplete.

Closing only the primary client socket also misses a compatibility requirement: the users/devices tests already require a lock-wait query to disappear while the lock remains held. PostgreSQL 16 defaults [`client_connection_check_interval`](https://www.postgresql.org/docs/16/runtime-config-connection.html#GUC-CLIENT-CONNECTION-CHECK-INTERVAL) to zero, and its [heavyweight-lock sleep](https://github.com/postgres/postgres/blob/REL_16_16/src/backend/storage/lmgr/proc.c#L1243-L1252) does not wait on that socket. Client Close therefore does not guarantee prompt removal of that waiter. This is a source-backed limitation of the discarded raw-only candidate; it is not a second observed PostgreSQL failure. Its synthetic tests do not prove the real lock-wait gate.

## Decision and alternatives

Keep pq's v1.10.9 protocol, parser, authentication and TLS behavior, `*sql.DB`, `PostgresStore`, callers and SQL. Construct the pool with `sql.OpenDB` inside the unchanged `OpenPostgres(ctx, databaseURL) (*sql.DB, error)` API. Add a private connector/connection adapter and an explicit, fully bounded `CancelContext` hook in a local pq snapshot. Existing connection-timeout defaults, initial `PingContext`, safe error text and error-cause inspection must remain intact.

| Option | Decision and reason |
|---|---|
| pq Connector/Dialer, one adapter owner and a bounded local pq hook | **Selected; local source/test review PASS, actual PostgreSQL acceptance outstanding.** Send one genuine CancelRequest with a complete network budget of at most one second, then close the exact primary socket. Cost: complete driver-lifecycle coverage, a maintained pq patch and explicit provenance checks. |
| Upgrade pq | No supported release has been demonstrated to fix this fault. Consider only with immutable source review and the same real gate; a newer version alone is not evidence. |
| Per-operation socket deadline followed by reset | Deferred. It still requires ownership, callback stop/join and disposal after uncertain protocol state; clearing deadlines can race pending I/O and offers little safe reuse benefit here. |
| Keep pq's watcher and add another cancellation worker | Rejected. The independent CancelRequest and prepared-statement finish wait remain, with competing ownership and late-callback risks. |
| Exclusive raw Close | Superseded. It bounds local socket I/O but does not reliably remove an already sleeping PostgreSQL lock waiter under the default configuration. |
| Query goroutine plus early `select` return | Rejected. It leaves the actual query, connection and possibly writer blocked after the apparent return. |
| Change every store/migration call to lease a connection | Rejected for this scope. Widens caller changes, duplicates lifecycle management and introduces additional `Raw`/`Close` locking concerns. |
| pgx stdlib migration | Deferred. Its cancellation behavior is a possible alternative, but dependencies, DSN/TLS defaults, errors, codecs and compatibility need a separate comparison. |
| Set PostgreSQL connection-check parameters or relax the lock-wait gate | Rejected. That would hide the compatibility regression instead of fixing the client cancellation path. |

The selected tradeoff is one bounded graceful attempt followed by terminal disposal of the canceled physical connection. A successful CancelRequest can remove an active lock waiter, which the real gate must observe. This does not promise removal of every possible canceled query, disappearance of every backend, or that a canceled write did not execute.

## Ownership and cancellation architecture

```mermaid
flowchart TD
  Open["OpenPostgres / sql.OpenDB"] --> Connector["Private connector"]
  Connector --> PerConnect["Per-Connect pq Connector + capture Dialer"]
  PerConnect --> Owner["Immutable primary data-socket owner"]
  Owner --> Delegate["pq Conn / Stmt / Rows / Tx"]
  Context["Original operation context"] --> Guard["Operation guard"]
  Guard -->|"abort: poison immediately"| Owner
  Owner --> Hook["One pq CancelContext / fresh deadline ≤ 1 second"]
  Hook --> Aux["Bound auxiliary dial / TLS / write / EOF drain"]
  Aux --> Final["Finally close original primary / complete abortDone"]
  Guard -->|"guarded established calls only: WithoutCancel"| Delegate
```

Retain the original DSN in the private connector and, for each physical `Connect`, create a fresh [pq Connector](https://raw.githubusercontent.com/lib/pq/v1.10.9/connector.go) from that DSN before installing a private capture Dialer. This preserves pq v1.10.9's existing `sql.Open("postgres", dsn)` configuration timing: pq has no `DriverContext`/`OpenConnector` path, so each physical connection reaches `pq.Driver.Open` → `DialOpen` → `NewConnector`, which reads the current `os.Environ`. The adapter must therefore keep reading PG environment values when each physical connection is created, while retaining pq's DSN-over-environment precedence. Do not describe this as a pool-construction snapshot. pq retains pgpass, TLS, authentication and startup behavior. Pass through its network, address and timeout semantics; do not reinterpret connection settings. The first successful primary data socket is captured once. Mutable dial state and owners cannot be shared across concurrent physical connections, and an auxiliary socket cannot replace the captured primary.

**The adapter is the sole owner of established-operation cancellation.** Its guard observes the original context and, if cancellation wins, immediately poisons that physical owner. One shared abort attempt calls the pq hook using an independent, live context capped at one second, then closes the exact primary raw `net.Conn` regardless of the hook's result. The [net.Conn contract](https://pkg.go.dev/net@go1.26.11#Conn) specifies that Close unblocks pending reads and writes. Cancellation does not call driver Close, rows Close, SQL or rollback, and cannot acquire a lock held across blocking pq I/O. Concurrent transaction/query aborts join the same attempt; they cannot send another cancel or restart its deadline.

Only while such a guard is installed, delegate established pq context methods with [`context.WithoutCancel(originalCtx)`](https://pkg.go.dev/context@go1.26.11#WithoutCancel). This retains values while suppressing pq's separate watcher; the adapter must supply the full cancellation lifetime. WithoutCancel must not escape into business code, an unguarded path, `Connector.Connect`, dialing, TLS/authentication or startup.

### Physical-owner lifecycle

The owner distinguishes `opening`, `ready`, `poisoned` and primary-closed. Poisoning forbids reuse before the graceful phase finishes. Publication of a successful dial and poisoning use the same synchronization. If opening cancellation wins before publication, a later successful primary socket is immediately closed rather than returned as usable. Closing an empty socket slot without checking later publication is insufficient. A new physical connection always gets a new owner; an old callback cannot affect its replacement. The sole cancellation auxiliary may be dialed after poison, but never becomes the primary.

Connect retains its original context, with a temporary opening guard that can close the captured socket during TLS/authentication/startup. Opening cancellation cannot use an uninitialized backend key or send a CancelRequest. Before reporting success, stop/join that guard, recheck context and owner state, and safely publish the established hook. The creation context must not remain installed over future unrelated queries. Already-canceled entry contexts return before delegation or socket access. A failed pq Connect can return a typed-nil driver connection; failure cleanup must not dereference it.

### Bounded pq extension

The local pq module exposes `CancelContext(context.Context) error` through a small structural interface. The hook requires a live finite deadline and a context-aware dialer; invalid contexts and legacy-only dialers fail before network I/O. It owns the complete auxiliary lifetime when called directly, without depending on the identity capture dialer or pq's default dialer.

Reuse pq's existing option/TLS/CancelRequest encoding and EOF-drain implementation. A fresh temporary conn may receive a cloned stable option map, backend identity and bounded dialer. Do not shallow-copy the active conn, read its scratch buffers or transaction state, duplicate the protocol, or use private-field reflection.

Install a hard deadline cap on every acquired auxiliary before returning it to pq. Preserve any earlier deadline; later or zero SetDeadline/SetReadDeadline/SetWriteDeadline calls cannot widen it. This includes pq's own post-dial `connect_timeout` deadline. A shorter connect timeout retains its original absolute deadline rather than receiving another full timeout after dialing. Deadline-install failures and a returned connection accompanied by an error must close that connection.

Bind the auxiliary's Close callback to the **original hook context** and stop/join it before returning. pq's temporary DialContext child is canceled as soon as dial returns, so it cannot own TLS/write/drain lifetime. Close the raw auxiliary from the callback to avoid a wrapper Close joining itself. Dispose late connections, stop unused callbacks, and join running callbacks on every exit. Context-aware dialers and returned net.Conn implementations must honor their context, deadline and Close contracts; arbitrary noncooperative custom code is outside this guarantee. No abandoned dial/query worker supplies the bound.

### Delegate admission and uncertain remote outcomes

Owner poison and final delegate admission share a linearization point under the same owner mutex. Guard registration alone is insufficient. Immediately before every potentially blocking Conn/Stmt/Rows/Tx I/O stage, reject a poisoned/closed owner or canceled original context before calling the delegate. Release state locks before driver I/O, abort completion or callback joins. A canceled result's terminal cleanup first joins hard closure; it cannot start fresh graceful SQL or rollback on a poisoned primary. Healthy contextless behavior remains unchanged.

If admission wins first, the call is already in flight even when scheduling delays its first network write. A CancelRequest can then reach an idle PostgreSQL backend before the SQL arrives. The adapter still promises bounded local cancellation, terminal Close, no reuse and no replay, but cannot prove remote nonexecution or query disappearance in that race. Deterministic tests must distinguish poison-before-admission from admission-before-write. The real users/devices gate observes queries **already in lock wait** before cancellation and still requires their removal **before unlock**.

### Operation-guard lifecycle

Completion and cancellation compete for one terminal result: `active -> completed` or `active -> aborted`. A callback that loses cannot close an idle connection or a later operation. If cancellation wins after I/O might have reached PostgreSQL, the result is cancellation with an unknown server outcome, even if the underlying call returns an apparent success.

Use [`context.AfterFunc`](https://pkg.go.dev/context@go1.26.11#AfterFunc) with explicit stop **and join**. A false stop result does not establish callback completion. Finish must be idempotent, using a shared completed result/channel so repeated finish cannot wait on a callback that was successfully stopped. A started callback always signals completion, even when ordinary completion won first; it never waits for finish. Finish also joins any owner abort triggered by a retained parent transaction, even when its own context is still live. Join without holding owner, rows or transaction locks. Deterministic barriers must cover every finish/cancel ordering, including immediate reuse.

## Complete driver boundary

The [standard driver contracts](https://pkg.go.dev/database/sql/driver@go1.26.11) govern the adapter. Thin forwarding must preserve supported interfaces and standard fallback semantics rather than expose unavailable behavior or assume one pq concrete type.

| Surface | Required lifetime and behavior |
|---|---|
| Conn execution, ping and preparation | Guards finish only after the underlying synchronous call returns. A query failure joins before returning; a successful query transfers its guard to the returned rows. Preserve required Conn methods and pq-supported context methods. |
| Rows | Retain the query guard through `Next`, `NextResultSet` and the complete underlying Close/drain. Finish in wrapper Rows.Close; `database/sql` closes rows after final completion. The first `io.EOF` can separate result sets and must not end cancellation coverage. Serialize Rows API methods, but cancellation closes the owner socket without acquiring their lock. Repeated Close is safe. |
| Rows optional interfaces | Safely forward supported result-set and column scan type, database type, length and precision/scale behavior. Embedding only `driver.Rows` must not silently remove existing information. Unsupported optional behavior needs its standard fallback, not a fabricated capability. |
| Prepared statements and COPY | Proxy ordinary and COPY-related statements, including supported StmtExecContext/StmtQueryContext interfaces. pq can return legacy statement types; use checked interfaces and the standard NamedValue-to-Value fallback inside the guard. Unsupported named arguments fail with fixed text before I/O. No unchecked assertions, reinterpretation of names or `ErrSkip` that escapes guarded execution. Test COPY's asynchronous reader and Close; do not remove existing COPY support because current identity SQL does not use it. See [pq COPY source](https://raw.githubusercontent.com/lib/pq/v1.10.9/copy.go). |
| Preparation versus statement use | PrepareContext's context covers preparation only. Each later context-aware statement execution/query gets its own guard. An expired preparation context cannot be retained as the lifetime of the statement or its contextless Close. |
| BeginTx and transactions | Install the guard before BEGIN and retain the exact context received by the driver's BeginTx through Commit/Rollback return. Pass WithoutCancel only to the guarded inner pq BeginTx. Keep the original transaction context distinct from `database/sql`'s internal child, which is canceled before driver.Commit; using that child would abort healthy commits. Shorter operation guards can coexist with the parent transaction guard, each with independent stop/join and an idempotent common socket Close. No nested joins while holding another guard's lock. |
| Terminal close | `driver.Conn.Close` first invalidates and directly closes its owned raw socket, joins an already-started abort, then performs pq cleanup. Normal Close never starts a graceful cancellation attempt; shutdown cannot wait on lost-network protocol writes. |
| Pool return and reuse | Validator/SessionResetter combine pq state with adapter poison. A poisoned owner remains invalid and reset rejects it with ErrBadConn; no aborted object returns to a reusable state. Healthy completed operations retain normal reuse. |

Commit and Rollback have no method context; their retained BeginTx context supplies cancellation. The [database/sql Rows and Tx lifecycle](https://pkg.go.dev/database/sql@go1.26.11) must remain compatible with migrations, advisory locks and runtime permission grants as well as identity queries.

### Error and retry contract

An adapter-triggered abort returns `ctx.Err()` or a fixed-text error wrapping only that context error. It must satisfy `errors.Is` for `context.Canceled` or `context.DeadlineExceeded` as applicable, and **must not satisfy `errors.Is(err, driver.ErrBadConn)`**. Do not wrap or join an inner pq ErrBadConn into the outward cancellation error or expose it through a custom `Is` method. `database/sql` may retry ErrBadConn; after SQL or COMMIT might have reached PostgreSQL, that could duplicate a side effect. Physical disposal is a separate pool-validity decision.

Tests must count attempts through `*sql.DB`, rather than inspect only the direct driver result. Existing safe-to-retry behavior for an independent failure before a new operation was sent can remain. Cancellation of a write/transaction does not prove that nothing executed or that the server rolled it back.

### Contextless limitations

This adapter does not add arbitrary deadlines to Background-context operations, contextless Stmt.Close, or Rows.Close whose original query context remains live and unbounded. Preserve that behavior and use harness-owned limits for teardown. A canceled retained transaction context can interrupt its terminal I/O. No hard end-to-end two-second bound or guaranteed remote-backend cleanup is introduced by this design.

## Acceptance before claiming a fix

All rows below are requirements, **NOT VERIFIED implementation results**. Ordinary default Go tests skip the real-database opt-in; synthetic controls cannot replace the real fault gate.

| Area | Required evidence |
|---|---|
| Unchanged real PostgreSQL gate | Exact implementation SHA passes the [mandatory runner](../scripts/test-postgres-revalidation.sh): healthy compatibility; users/devices lock-wait removal before unlock and recovery; both blackholed writers, capability/peer/send-channel invalidation, actual WebSocket closure and runtime `InUse=0` inside the same eight seconds. Fault remains active, zero forwarded bytes/proxy closes before verdict; fresh restricted recovery, no SKIP and reason 0. CancelRequest counters remain observations, not a newly imposed positive-count gate. |
| Direct bounded hook | Invoke the actual fork hook outside identity with controlled context-aware dialers. Cover dial/SSL/TLS/write/drain blackholes, early cancellation, late success, conn+error, deadline errors, cap widening, shorter connect timeout, callback stop/join and a healthy TLS/cancel/EOF path with nonzero connect_timeout after pq cancels its temporary dial child. |
| Shared graceful phase | Poison before hook entry, at most one fresh one-second attempt across parent/child aborts, final exact-primary Close after hook success/error/timeout, and finish joining the owner abort after a natural result. Opening cancellation uses no hook. |
| Admission races | Poison-before-admission invokes no delegate; admission-before-write preserves local bound, terminal disposal and no retry while retaining the explicit remote-outcome uncertainty. Cover Conn/Stmt/COPY/Rows/Tx stages. |
| Late dial and independent owners | Cancel before a blocked dial publishes success; close the late socket and return the context error. A concurrent connection and its socket remain unaffected. |
| Finish/cancel races | Barrier-controlled callback entry, normal finish, repeated finish and immediate pool reuse; no double signal, self-wait, active callback after lease return or late closure of another operation. |
| Pre-canceled contexts | Every context entry rejects cancellation/deadline before delegate or network access, preserving `errors.Is`. |
| Query/rows | Cancel before Query returns and during Next, NextResultSet and Close/drain. A nonfinal EOF followed by another result set retains coverage; optional column information survives. Actual I/O terminates without an abandoned query goroutine. |
| Statements/COPY | Healthy ordinary/legacy/COPY conversion and results; no unchecked assertion panic or unguarded fallback; canceled asynchronous COPY reader/Close releases owned I/O. |
| Transactions | Healthy repeated commits and cancellation before/during BEGIN, row operations, COMMIT and ROLLBACK. Correct original-context lifetime, no internal-child healthy-commit failure, and no replay of uncertain terminal writes. |
| Retry and pool behavior | One accepted-but-unanswered write attempt through `*sql.DB`; context-classified error without ErrBadConn; poisoned owner discarded and a later independent query uses a fresh connection. Healthy completion reuses its existing socket. |
| Connection configuration and privacy | Existing [OpenPostgres tests](../server/internal/identity/postgres_open_test.go), default timeout and cause classification. A deterministic test must construct the pool/private connector, change a nonsecret PG environment value before a later physical `Connect`, and verify that connection reads the new value; also verify explicit DSN precedence. Preserve pgpass/TLS and root/client-certificate behavior. No TLS relaxation, credential/SQL/protocol logging or synthetic secret leakage through errors/logs. |
| Maintenance and regression | Real migrations, advisory-lock transaction, runtime permission grants/checks, existing-volume Compose and deployment gates; targeted controls, `go test -race ./...`, `go vet ./...`, `go mod verify`, govulncheck, Linux/Windows build and existing CI jobs. No watcher/socket growth or dependency/license drift. |
| Contextless scope | Documented unbounded behavior remains explicit; fixture cleanup has its own limits rather than claiming a new product timeout. |

Use the project's Go 1.26.11 toolchain for conformance. Review the complete implementation independently, then record its exact commit, mandatory step status and strict fault verdict. Preserve the distinction between direct observations and the inference supported by mandatory pass gates; do not infer recovery from an aggregate failing job.

### Source provenance and builds

Import the complete official pq v1.10.9 module ZIP as `server/third_party/libpq`, preserving its module identity, copyright and MIT license. Keep the v1.10.9 require pin with a local replacement and identify it in the component inventory as v1.10.9 plus a local cancellation patch. The fork declares Go 1.21 as its minimum because the added hook uses context.AfterFunc; the application's Go toolchain remains unchanged.

Record the official ZIP/module checksum, immutable upstream commit, upstream file hashes, exact allowlisted patch and patch hashes, purpose and update/removal procedure. Preserve imported raw bytes with scoped Git attributes so Windows autocrlf does not invalidate provenance. Verify the checkout/index representation as well as working files. Do not modify the global module cache or add unrelated dependencies.

`go mod verify` does not authenticate a local replacement. CI must run a deterministic provenance check, reject undeclared source changes and execute the nested pq hook tests explicitly; the parent `go test ./...` does not discover nested-module tests. Docker must copy the replacement before `go mod download`. Inventory and notices must describe the patch using repository-relative paths. Build both signaling and migrate with the replacement, keeping existing license and dependency checks.

## Maintainability stop condition and rollback

The implementation may contain one owner/guard, thin Conn/Stmt/Rows/Tx forwarding, and one bounded pq hook reusing the existing cancellation implementation. If correctness requires a generic capability-composition framework, active pq private-state assumptions, copied protocol handling, unsafe/reflection access or numerous exceptional legacy paths, stop expansion and reopen this decision. Compare the narrow hook with pgx stdlib using the actual complexity and compatibility cost. An arbitrary line-count threshold is not a substitute for this review, and omitting a lifecycle path is not an acceptable simplification.

Rollback is an ordinary revert of the production adapter, local replacement and corresponding build/inventory integration, restoring the previous OpenPostgres construction and upstream dependency. Keep the established blackhole regression and its genuine baseline FAIL. Do not remove cases, skip the gate, widen eight seconds, rewrite history or publish a Release as part of the rollback. No host service, formal credential store, CA trust, firewall or UAC change is required for this work.

The physical Windows installation, packaged-authentication, two-PC media/input, peer CA and public P2P/TURN gates remain unchanged. A passing adapter test would establish only its documented automated scope; **G1 remains IN PROGRESS and G2 remains NOT STARTED**.

## Primary references and this document's scope

The links in the relevant sections identify the exact pq tag and Go version. Further pinned implementation references are [pq connection/dial/startup](https://raw.githubusercontent.com/lib/pq/v1.10.9/conn.go) and [pq row/result handling](https://raw.githubusercontent.com/lib/pq/v1.10.9/rows.go). No claim is made that an untested newer driver version solves this fault.

This document preserves the independently approved design, its rejected alternatives, lifecycle constraints, acceptance requirements and rollback. The local implementation candidate, including genuine-pq COPY protocol-peer coverage, passed final independent source/test review on 2026-12-08. Actual PostgreSQL compatibility and exact-source repair verification remain outstanding; source review and controlled peers do not satisfy those runtime gates. The [progress report](g1-postgres-bounded-cancel-progress-2026-12-07.md) records the actual execution dates, COPY observation limits and initial fixture correction. This design does not depend on private local ADR or evidence files to explain the decision.
