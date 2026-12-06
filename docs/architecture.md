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

Direct-session WebSocket authentication and active revalidation share the same identity check. Its user/device reads receive one two-second child context, honoring earlier parent cancellation; errors or cancellation invalidate the session through the existing capability/peer cleanup path. This is a cooperative query budget, not a hard network termination guarantee. The periodic state check and PostgreSQL driver's cancellation behavior affect observed shutdown time; see the [G1 revalidation report](g1-session-revalidation-deadline-progress-2026-12-06.md).

An isolated hosted regression uses the production PostgreSQL store and actual loopback WebSockets to cover responsive `users`/`devices` table-lock waits, both writer exits and capability/peer/socket cleanup before unlock, followed by query recovery. It does not cover an established-connection network blackhole or native capture/input cleanup; see the [PostgreSQL fault-test evidence](g1-postgres-revalidation-fault-progress-2026-12-06.md).

RemoteAssist has three parts:

- A Tauri v2 desktop client with React UI and Rust commands.
- A Go API and signaling service for authentication, devices, temporary session state, ICE config, and SDP/ICE WebSocket forwarding.
- A deployment package with Caddy TLS reverse proxy and coturn relay.

The 0.5 client separates session orchestration (`App.tsx`), account/device pages (`pages.tsx`), reusable interaction/viewer components (`ui.tsx`), appearance preferences (`preferences.ts`) and testable formatting/layout policy (`ux.ts`). Layout uses CSS tokens, intrinsic grids, container queries and logical properties. The remote viewer measures its container and received video separately with ResizeObserver/video resize events; changing layout releases locally captured input. Display scaling is visual and does not change the remote display mode or grant control.

The API stores account, device, refresh-token hash, session metadata, and audit records. It must not store screen pixels, screenshots, video, keyboard content, plaintext passwords, full tokens, or TURN secrets. Video travels through WebRTC. **My Devices** selects an online Windows device under the same account and activates a direct session after server ownership checks. **Remote Assist** creates a five-minute, single-use eight-digit code for another authenticated user, and consuming that code activates the session. The code itself is the host's one-time consent. Remote input travels through a WebRTC DataChannel and is revalidated on the host before `SendInput`.

The Windows canvas host can optionally collect asynchronous WebGL GPU upload/draw execution times with `EXT_disjoint_timer_query`. Query results are read only after becoming available, and unsupported or disjoint measurements remain unavailable. This does not measure the browser's WebRTC hardware encoder, physical display scanout or end-to-end input latency.
