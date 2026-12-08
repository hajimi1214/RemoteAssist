# G1 Cross-Origin Fetch Redirect Hardening — 2026-12-08

Status: **AUTOMATED — mocked policy checks and real Node Fetch/local HTTP 307/308 regressions pass.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Issue and change

The signaling client used Fetch for requests that can contain passwords, refresh tokens or one-time assistance codes. Fetch follows redirects by default; a cross-origin `307` or `308` can preserve a POST method and body. `credentials: "omit"` does not prevent a request body from being replayed.

`SignalingClient.request` now fixes `redirect: "error"` after the caller-provided request options. This makes signaling requests fail on redirects and prevents a caller from overriding the policy through the request initializer.

## Automated evidence

Two layers of automated regression cover cross-origin `307` and `308` responses to login POST requests:

- The mocked tests check that the production Fetch request uses `redirect: "error"`, includes a synthetic login body, and makes no follow-up request to the redirect target.
- `src/signaling.redirect.integration.test.ts` retains Node's real global Fetch and runs source and redirect-target HTTP servers on distinct ephemeral `127.0.0.1` ports. For each status, the source receives exactly one login POST and Fetch rejects with `TypeError`; the redirect target receives no request. The test overrides only that `SignalingClient` instance's URL guard to permit local HTTP, while continuing through the real `login()` and request path.

- `npx tsc --noEmit` — **PASS**
- `node --test src/signaling.test.ts` — **6/6 PASS**
- `node --test src/signaling.redirect.integration.test.ts` — **2/2 PASS**
- `npm test` — **232/232 PASS**
- `git diff --check` — **PASS**

## Limits

The local HTTP integration exercises Node's Fetch implementation, not Chromium Fetch, Tauri's packaged WebView, HTTPS, or a deployed signaling service. Packaged WebView behavior and authentication flows remain subject to the isolated Windows guest runbook. R1a/R1b/R2/R3 remain **NOT VERIFIED**; two-PC LAN, public deployment, P2P and TURN acceptance also remain **NOT VERIFIED**.
