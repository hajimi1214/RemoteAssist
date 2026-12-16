# ICE Prefetch Freshness Review — 2026-12-16

Status: **IMPLEMENTED; FOCUSED AUTOMATED CHECKS PASS; REAL TURN ACCEPTANCE NOT VERIFIED.** The service reports the configured lifetime for ephemeral TURN credentials. The controller checks measured request age against that lifetime and the 25-second negotiation timeout before reusing a preload; otherwise it fetches fresh credentials at negotiation time. Physical TURN allocation is still unverified.

## Resolved finding

The controller still starts `GET /api/v1/ice-config` immediately after the session join to overlap setup work with WebSocket connection. It measures request age with the browser's monotonic clock. A TURN preload is reused only if the reported remaining lifetime covers negotiation; otherwise it refreshes at negotiation time. Legacy TURN responses without lifetime metadata are refreshed before first use.

The server mints TURN REST credentials with an operator-configurable TTL. `TURN_CREDENTIAL_TTL` defaults to 10 minutes but accepts values from one minute through 24 hours. A code-assistance session starts with a five-minute code/session expiry; joining changes the state to `WAITING_FOR_HOST_APPROVAL` without extending that original expiry. The host activation path waits for native capture authorization and capture startup before it creates `HostPeer` and starts negotiation. Therefore, when an operator uses a TURN credential TTL shorter than the time between controller join and first ICE allocation, the original controller preload could have presented expired TURN credentials even though the server later issued fresh credentials to the host.

The most direct boundary case is a self-host configured with a one-minute TURN credential TTL and a host approval/capture-start delay longer than one minute but shorter than the remaining five-minute session lifetime. P2P-only configurations with no TURN credentials are not affected by credential expiry, though the eager request still does unnecessary work if the session is rejected or abandoned.

## Source evidence

- The controller preload, credential-lifetime check, and negotiation-time refresh are in `src/App.tsx` around `preloadIceServers` and `loadIceServers`.
- `src/webrtc.ts` documents that ICE servers are loaded at negotiation time after potentially long approval waits.
- `server/internal/httpapi/server.go` creates TURN usernames with an expiry based on `TURNCredentialTTL` for `GET /api/v1/ice-config`.
- `server/internal/config/config.go` bounds `TURN_CREDENTIAL_TTL` to 1 minute–24 hours and defaults it to 10 minutes.
- `server/internal/session/session.go` retains the share session's original code expiry while in `WAITING_FOR_HOST_APPROVAL`.
- `src/useCodeAssistHost.ts` waits for `accept_code_capture` and capture startup before `HostPeer.start`.

## Implementation and verification

- `GET /api/v1/ice-config` now returns `credentialLifetimeSeconds` alongside the existing `iceServers` when it mints ephemeral TURN credentials. The value is the fractional duration from issuance to the actual Unix-second expiry embedded in the TURN username, so the server's expiry rounding is reflected instead of over-reporting the configured TTL. The browser measures age from before request start, conservatively including request transit, and requires the remaining lifetime to exceed the negotiation timeout.
- The preload retains a shared request/result, retries a failed preload on consumption, coalesces concurrent refresh reads, and aborts active requests when the connection ends. Servers without the new metadata are refreshed at negotiation time before their TURN configuration is used.

- `go test ./...` with Go 1.26.12 and `GOFLAGS=-mod=readonly` — **PASS** across all server packages, including the HTTP API expiry-rounding regression.
- Focused ICE-preload, fractional credential lifetime, signaling, connection-recovery, and host activation set — **PASS**, 62/62.
- Full serialized frontend suite, `node --experimental-transform-types --test --test-concurrency=1 src/*.test.ts` — **PASS**, 828/828 on the current shared worktree.
- `npm run build` — **PASS**, with the existing >500 kB chunk-size warning.
- TURN allocation, two-device, TLS/WSS, packaged WebView behavior and measured connection-time improvement remain **NOT VERIFIED**.

No service address is changed and no connection is automatically started by this fix. The implementation and focused automated checks in this review provide repository-level evidence only. G1 remains **IN PROGRESS**; G2 performance acceptance and real TURN allocation remain **NOT VERIFIED**.
