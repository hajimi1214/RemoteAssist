# G1 Cross-Origin Fetch Redirect Hardening — 2026-12-08

Status: **AUTOMATED — redirect policy and mocked 307/308 regressions pass.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Issue and change

The signaling client used Fetch for requests that can contain passwords, refresh tokens or one-time assistance codes. Fetch follows redirects by default; a cross-origin `307` or `308` can preserve a POST method and body. `credentials: "omit"` does not prevent a request body from being replayed.

`SignalingClient.request` now fixes `redirect: "error"` after the caller-provided request options. This makes signaling requests fail on redirects and prevents a caller from overriding the policy through the request initializer.

## Automated evidence

The regression tests cover cross-origin `307` and `308` responses to login POST requests. Each case checks that the Fetch request uses `redirect: "error"`, the synthetic request body contains test credentials, and no second request is made to the redirect target.

- `npx tsc --noEmit` — **PASS**
- `node --test src/signaling.test.ts` — **6/6 PASS**
- `npm test` — **230/230 PASS**
- `git diff --check` for the changed source and test files — **PASS**

## Limits

The redirect cases use a Fetch mock. They verify the request policy and that the mock observes no follow-up request, but do not exercise a real browser/WebView or HTTP stack. Packaged WebView behavior and authentication flows remain subject to the isolated Windows guest runbook. R1a/R1b/R2/R3 remain **NOT VERIFIED**; this change does not satisfy two-PC, public deployment, P2P or TURN acceptance.
