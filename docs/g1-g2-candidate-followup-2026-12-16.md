# G1 deployment and G2 engineering candidates — 2026-12-16

Status: **G1 remains IN PROGRESS. G2 substantive engineering is ACTIVE; physical-endpoint performance acceptance is NOT VERIFIED.** The commits below are implementation and automated-test candidates, not production deployment, physical-device acceptance, measured performance, or a measured speedup.

## Published commit groups

- `71dfe115d0dd9b851b62a4b258b2373ca40d76bd` — CI/deployment candidate: `scripts/postgres-maintenance.ps1`, `scripts/test-compose-runtime.sh`, `scripts/test-deploy-config.ps1`, `scripts/verify-deploy-config.ps1`, and `server/internal/httpapi/websocket_lifecycle_test.go`.
- `2f2f7c50a02a1d2543850f1f27e5949b0c15eac7` — native capture-copy candidate: `src-tauri/src/desktop_capture.rs`.
- `9e4ed5d53589b964dacb5cdc3163e04ca8edee02` — pointer-event coalescing candidate: `src/pointerMoveFrame.ts`, `src/pointerMoveFrame.test.ts`, and `src/ui.tsx`.

These commits are present on `codex/g1-lan-self-hosting-continuation`. This report records the supplied validation handoff; the tests below were not rerun while preparing it.

## G1 deployment and CI evidence

- The `NoEnumerate` deployment-parameter compatibility fix passed the reported checks in PowerShell 7.7 and Windows PowerShell 5.1. The baseline `ca08b96` passed the reported PowerShell 7.7 check but failed in Windows PowerShell 5.1 at `ConvertFrom-Json`; this is compatibility evidence, not a full deployment pass.
- GitHub Actions run `49734697887` for `ca08b96` failed `server: go test -race ./...`, `deployment-validation: test-deploy-config.ps1`, and `compose: verify existing PostgreSQL volume role upgrade`. That run predates `71dfe11`; a new Actions result for the candidate commits is **NOT VERIFIED**. The exact failed job logs were unavailable in the supplied handoff.
- The Go standard-library advisory [GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052) affects Go versions before 1.26.12. The Go toolchain pins now align at 1.26.12 across the server module, Docker build image, CI, and nested cancellation runner. `npm run licenses:check` passes for the regenerated 557-entry inventory. The image SBOM remains the historical 1.26.11 scan; a refreshed scan/review, server build and fresh CI result are **NOT VERIFIED**.
- The Compose fixture now revokes connections before dropping the old role. Real Docker/Compose execution and PostgreSQL existing-volume upgrade remain **NOT VERIFIED** because Docker was unavailable.
- The WebSocket lifecycle fixture waits for `peer_ready`. The Go race test remains **NOT VERIFIED** because CGO was disabled and no compiler was available; a prior focused non-race test passed. No production database was used.

## G2 engineering evidence

- The native BGRA8 copy-span change has prior reported evidence of 42 Rust tests passing and review approval. No physical capture/performance smoke was run, so throughput or latency improvement is **NOT VERIFIED**.
- Pointer moves retain the latest animation-frame sample, snapshot primitive coordinates, flush before key/wheel/button transitions, and discard queued work on release or session end. The reported focused tests pass 3/3 and the production build passes. No physical-endpoint latency benchmark was run.
- ICE configuration requests now overlap signaling setup on the controller and first-frame capture startup on the host. Host requests start only after the native host authorization succeeds, share the credential-lifetime/negotiation-window guard, and abort when the host session stops. The authorization-code host sequencing regression passes as part of the focused 93/93 client run; the Windows same-account host path only receives the TypeScript build check. No TURN allocation, real connection-start timing, two-device, TLS/WSS, or WebView result is established.
- The capture-copy and pointer changes are G2 engineering work that can proceed alongside G1 fixes. Repeatable physical-endpoint capture-to-display and input-latency measurements remain **NOT VERIFIED**; these implementation and test results establish neither G2 acceptance nor a measured speedup.

## Acceptance boundaries

No commit in these groups changes the configured service address or initiates a connection automatically. This report does not establish second-Windows reachability, trusted TLS/WSS, packaged WebView authentication, real video/input, public deployment, or P2P/TURN behavior. Keep each **NOT VERIFIED** until observed in the corresponding target environment.

If a regression requires rollback, revert in reverse order (`9e4ed5d`, `2f2f7c5`, `71dfe11`) and push the resulting commits without rewriting branch history. No rollback was performed.
