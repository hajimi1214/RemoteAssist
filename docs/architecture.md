# Architecture

```mermaid
flowchart LR
  Host["Host Windows Client"] -->|Auth, Device, Session REST| Signaling["Go API + Signaling Service"]
  Controller["Controller Windows Client"] -->|Auth, Device, Session REST| Signaling
  Host <-->|WS SDP/ICE only| Signaling
  Controller <-->|WS SDP/ICE only| Signaling
  Host <-->|WebRTC video + input DataChannel| Controller
  Controller -. fallback .-> TURN["coturn TURN Relay"]
  Host -. fallback .-> TURN
  Caddy["Caddy TLS Reverse Proxy"] -->|Proxy network| Signaling
  Signaling -->|Internal database network| DB["PostgreSQL"]
```

Compose attaches Caddy and signaling to the proxy network. PostgreSQL shares a separate internal-only network with signaling, so Caddy has no direct network path to the database. Coturn uses a separate relay network.

Direct-session WebSocket authentication and active revalidation share the same identity check. Its user/device reads receive one cooperative two-second child context, honoring earlier parent cancellation; errors or cancellation invalidate the session through the existing capability/peer cleanup path. The periodic state check can start late, so this application budget does not define a hard end-to-end shutdown time. See the [original revalidation report](g1-session-revalidation-deadline-progress-2026-12-06.md).

PostgreSQL connections opened through [`identity.OpenPostgres`](../server/internal/identity/postgres_store.go) now use a private adapter and a bounded local pq extension. One owner captures each physical connection's original socket. When established-operation cancellation wins, it immediately poisons that connection, shares at most one genuine CancelRequest attempt across overlapping operations using a fresh independent context capped at one second, then closes the exact primary socket regardless of the attempt's result. The one-second graceful phase is separate from the application's two-second query budget. Opening cancellation closes the primary without sending a request with uninitialized backend keys. Conn, statement/COPY, rows and transaction lifetimes retain cancellation coverage; healthy completed operations remain reusable. See the [implementation and evidence report](g1-postgres-bounded-cancel-progress-2026-12-07.md).

An already-admitted SQL or COMMIT can reach PostgreSQL after its CancelRequest. Terminal socket disposal and no reuse therefore leave remote write outcomes uncertain; callers must not automatically replay a canceled write. Operations whose original context remains live and unbounded gain no arbitrary timeout. The adapter preserves pq configuration, TLS/authentication and schema boundaries and adds no remote API or operator setting.

The [historical responsive-lock checks](g1-postgres-revalidation-fault-progress-2026-12-06.md) and [failed established-connection blackhole baseline](g1-postgres-blackhole-baseline-progress-2026-12-07.md) remain dated evidence. Source `dc1da8b345ecf9eec85740f3f12caf7be240a02a` passes all eight jobs in hosted run `47880876877`, including the mandatory isolated-PostgreSQL step, Compose and deployment validation. Its independently read public verdict shows both writers closed and runtime connections released while the fault remained active. The [current report](g1-postgres-bounded-cancel-progress-2026-12-07.md) distinguishes those direct observations from the before-unlock, eight-second, recovery and no-SKIP results inferred from the committed fail-closed gates. Native capture/input cleanup, two physical Windows devices, operator-owned production deployment and public-network operation remain outside this isolated runtime result.

RemoteAssist has three parts:

- A Tauri v2 desktop client with React UI and Rust commands.
- A Go API and signaling service for authentication, devices, temporary session state, ICE config, and SDP/ICE WebSocket forwarding.
- A deployment package with Caddy TLS reverse proxy and coturn relay.

The 0.5 client separates session orchestration (`App.tsx`), account/device pages (`pages.tsx`), reusable interaction/viewer components (`ui.tsx`), appearance preferences (`preferences.ts`) and testable formatting/layout policy (`ux.ts`). Layout uses CSS tokens, intrinsic grids, container queries and logical properties. The remote viewer measures its container and received video separately with ResizeObserver/video resize events; changing layout releases locally captured input. Display scaling is visual and does not change the remote display mode or grant control.

The API stores account, device, refresh-token hash, session metadata, and audit records. It must not store screen pixels, screenshots, video, keyboard content, plaintext passwords, full tokens, or TURN secrets. Video travels through WebRTC. **My Devices** selects an online Windows device under the same account and activates a direct session after server ownership checks. **Remote Assist** creates a five-minute, single-use eight-digit code for another authenticated user, and consuming that code activates the session. The code itself is the host's one-time consent. Remote input travels through a WebRTC DataChannel and is revalidated on the host before `SendInput`.

The Windows canvas host can optionally collect asynchronous WebGL GPU upload/draw execution times with `EXT_disjoint_timer_query`. Query results are read only after becoming available, and unsupported or disjoint measurements remain unavailable. This does not measure the browser's WebRTC hardware encoder, physical display scanout or end-to-end input latency.
