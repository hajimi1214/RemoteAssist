# G1 Cross-Origin Fetch Redirect Hardening — 2026-12-08

Status: **AUTOMATED — mocked policy checks plus real Node Fetch and Windows native reqwest local-HTTP 307/308 regressions pass.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Issue and change

The signaling client used Fetch for requests that can contain passwords, refresh tokens or one-time assistance codes. Fetch follows redirects by default; a cross-origin `307` or `308` can preserve a POST method and body. `credentials: "omit"` does not prevent a request body from being replayed.

`SignalingClient.request` now fixes `redirect: "error"` after the caller-provided request options. This makes signaling requests fail on redirects and prevents a caller from overriding the policy through the request initializer.

## Automated evidence

The frontend and Windows native authorization paths have automated regressions for cross-origin `307` and `308` POST redirects:

- The mocked tests check that the production Fetch request uses `redirect: "error"`, includes a synthetic login body, and makes no follow-up request to the redirect target.
- `src/signaling.redirect.integration.test.ts` retains Node's real global Fetch and runs source and redirect-target HTTP servers on distinct ephemeral `127.0.0.1` ports. For each status, the source receives exactly one login POST and Fetch rejects with `TypeError`; the redirect target receives no request. The test overrides only that `SignalingClient` instance's URL guard to permit local HTTP, while continuing through the real `login()` and request path.
- A Windows-only test in `src-tauri/src/lib.rs` calls the same `capture_approval_client` and `send_capture_approval` helpers used by production. It uses two ephemeral local HTTP listeners for each status, verifies that the source receives exactly one POST with a synthetic Bearer token and JSON body, and that the redirect target receives no connection. The un-followed non-success response is rejected as `capture_approval_denied`. The test does not start DXGI capture or access Credential Manager.

- `npx tsc --noEmit` — **PASS**
- `node --test src/signaling.test.ts` — **6/6 PASS**
- `node --test src/signaling.redirect.integration.test.ts` — **2/2 PASS**
- `npm test` — **232/232 PASS**
- `cargo +stable test --locked` on Windows — **41 passed, 0 failed, 1 existing desktop-capture smoke ignored**
- `cargo +stable fmt --check` — **PASS**
- `git diff --check` — **PASS**

GitHub Actions run [#47994234313](https://github.com/hajimi1214/RemoteAssist/actions/runs/47994234313) passed 8/8 jobs for exact commit `b4627aca76ac4bf8e8267b89f7ed9c176d7bbef9` (`ci.yml`, `push`). This earlier run predates the native Rust helper/test change. The native change was later pushed on branch `codex/g1-lan-self-hosting-continuation` as exact commit `1239c8d2a93a1d9a92772928f0c210266db66520`; Actions run [#47998830035](https://github.com/hajimi1214/RemoteAssist/actions/runs/47998830035) for `ci.yml` on `push` completed successfully in 11m08s, with all eight jobs completed successfully: `frontend`, `server`, `component-inventory`, `rust-audit`, `desktop-windows`, `windows-installer`, `compose`, and `deployment-validation`. This hosted result covers the native Rust test in that exact commit, while the local Windows run above provides the named test count and focused scope.

## Limits

The local HTTP integrations exercise Node Fetch and Windows native reqwest, not Chromium Fetch, Tauri's packaged WebView, HTTPS, or a deployed signaling service. Packaged WebView behavior and authentication flows remain subject to the isolated Windows guest runbook. R1a/R1b/R2/R3 remain **NOT VERIFIED**; two-PC LAN, public deployment, P2P and TURN acceptance also remain **NOT VERIFIED**.
