# G1 deployment and pre-stage capture candidates — 2026-12-16

Status: **G1 remains IN PROGRESS. Formal G2 remains NOT STARTED.** The commits below are implementation and automated-test candidates, not production deployment, physical-device acceptance, or measured performance evidence.

## Published commit groups

- `71dfe115d0dd9b851b62a4b258b2373ca40d76bd` — CI/deployment candidate: `scripts/postgres-maintenance.ps1`, `scripts/test-compose-runtime.sh`, `scripts/test-deploy-config.ps1`, `scripts/verify-deploy-config.ps1`, and `server/internal/httpapi/websocket_lifecycle_test.go`.
- `2f2f7c50a02a1d2543850f1f27e5949b0c15eac7` — native capture-copy candidate: `src-tauri/src/desktop_capture.rs`.
- `9e4ed5d53589b964dacb5cdc3163e04ca8edee02` — pointer-event coalescing candidate: `src/pointerMoveFrame.ts`, `src/pointerMoveFrame.test.ts`, and `src/ui.tsx`.

These commits are present on `codex/g1-lan-self-hosting-continuation`. This report records the supplied validation handoff; the tests below were not rerun while preparing it.

## G1 deployment and CI evidence

- The `NoEnumerate` deployment-parameter compatibility fix passed the reported checks in PowerShell 7.7 and Windows PowerShell 5.1. The baseline `ca08b96` passed the reported PowerShell 7.7 check but failed in Windows PowerShell 5.1 at `ConvertFrom-Json`; this is compatibility evidence, not a full deployment pass.
- GitHub Actions run `49734697887` for `ca08b96` failed `server: go test -race ./...`, `deployment-validation: test-deploy-config.ps1`, and `compose: verify existing PostgreSQL volume role upgrade`. That run predates `71dfe11`; a new Actions result for the candidate commits is **NOT VERIFIED**. The exact failed job logs were unavailable in the supplied handoff.
- The Compose fixture now revokes connections before dropping the old role. Real Docker/Compose execution and PostgreSQL existing-volume upgrade remain **NOT VERIFIED** because Docker was unavailable.
- The WebSocket lifecycle fixture waits for `peer_ready`. The Go race test remains **NOT VERIFIED** because CGO was disabled and no compiler was available; a prior focused non-race test passed. No production database was used.

## Capture and pointer candidate evidence

- The native BGRA8 copy-span change has prior reported evidence of 42 Rust tests passing and review approval. No physical capture/performance smoke was run, so throughput or latency improvement is **NOT VERIFIED**.
- Pointer moves retain the latest animation-frame sample, snapshot primitive coordinates, flush before key/wheel/button transitions, and discard queued work on release or session end. The reported focused tests pass 3/3 and the production build passes. No physical-endpoint latency benchmark was run.
- These are pre-stage G2 candidates only. The staged roadmap still requires G1 acceptance before formal G2 work; repeatable physical-endpoint capture-to-display and input latency measurements remain outstanding.

## Acceptance boundaries

No commit in these groups changes the configured service address or initiates a connection automatically. This report does not establish second-Windows reachability, trusted TLS/WSS, packaged WebView authentication, real video/input, public deployment, or P2P/TURN behavior. Keep each **NOT VERIFIED** until observed in the corresponding target environment.

If a regression requires rollback, revert in reverse order (`9e4ed5d`, `2f2f7c5`, `71dfe11`) and push the resulting commits without rewriting branch history. No rollback was performed.
