# ICE Prefetch Freshness Review — 2026-12-16

Status: **REVIEW FINDING — candidate is not ready to claim reliable TURN use.** This review records a timing risk in the uncommitted controller ICE-prefetch candidate; it does not change or certify that shared implementation.

## Finding

The candidate starts `GET /api/v1/ice-config` immediately after the controller's session-join request and reuses that result for the first `ControllerPeer` negotiation. The peer contract in `src/webrtc.ts` explicitly says to refresh ICE configuration at negotiation time, after a potentially long approval wait. The current eager preload bypasses that freshness boundary.

The server mints TURN REST credentials with an operator-configurable TTL. `TURN_CREDENTIAL_TTL` defaults to 10 minutes but accepts values from one minute through 24 hours. A code-assistance session starts with a five-minute code/session expiry; joining changes the state to `WAITING_FOR_HOST_APPROVAL` without extending that original expiry. The host activation path waits for native capture authorization and capture startup before it creates `HostPeer` and starts negotiation. Therefore, when an operator uses a TURN credential TTL shorter than the time between controller join and first ICE allocation, the controller can present expired TURN credentials even though the server later issues fresh credentials to the host. The request can also complete successfully and silently remain cached; no age check exists in the candidate.

The most direct boundary case is a self-host configured with a one-minute TURN credential TTL and a host approval/capture-start delay longer than one minute but shorter than the remaining five-minute session lifetime. P2P-only configurations with no TURN credentials are not affected by credential expiry, though the eager request still does unnecessary work if the session is rejected or abandoned.

## Source evidence

- The current uncommitted preload placement and first-load reuse are in `src/App.tsx` around `preloadIceServers` and `loadIceServers`.
- `src/webrtc.ts` documents that ICE servers are loaded at negotiation time after potentially long approval waits.
- `server/internal/httpapi/server.go` creates TURN usernames with an expiry based on `TURNCredentialTTL` for `GET /api/v1/ice-config`.
- `server/internal/config/config.go` bounds `TURN_CREDENTIAL_TTL` to 1 minute–24 hours and defaults it to 10 minutes.
- `server/internal/session/session.go` retains the share session's original code expiry while in `WAITING_FOR_HOST_APPROVAL`.
- `src/useCodeAssistHost.ts` waits for `accept_code_capture` and capture startup before `HostPeer.start`.

## Recommended resolution and acceptance

Do not consume an early TURN credential response after its validity window. Prefer either fetching the ICE configuration only at negotiation time, or have the signaling API return an explicit credential-expiry timestamp and refresh the configuration when the preloaded result will not remain valid through ICE allocation. Do not infer credential lifetime from the URL, code expiry, or a hard-coded default: self-host operators can configure a shorter TTL.

Add an automated boundary regression with a fake clock covering a valid short approval wait and an expired preloaded response; verify that negotiation requests fresh ICE configuration and that rejection/disconnect aborts outstanding work. Re-run the focused client suite and build. Then validate a TURN-enabled self-host with a short documented TTL and a delayed but valid host-consent path, recording whether allocation succeeds. Keep physical two-PC/TLS/WebView results separate from unit evidence.

No service address is changed and no connection is automatically started by this review. G1 remains **IN PROGRESS**; G2 performance acceptance remains **NOT VERIFIED**. No ICE-preload code was modified as part of this review because those shared candidate files were already uncommitted and their ownership was not established.
