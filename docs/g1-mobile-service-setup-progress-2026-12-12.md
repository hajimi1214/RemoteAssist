# G1 mobile service setup prompt — 2026-12-12

## Change

The mobile home screen now explains when the signaling service address is not configured or is invalid and provides a direct action to open service settings. The existing sign-in guard remains responsible for requiring configuration before authentication; this prompt gives the user a visible setup path before they press Connect.

A valid local, LAN HTTPS, or self-hosted HTTPS address does not show the prompt. Invalid raw addresses are not rendered; the screen shows a fixed message and opens the existing validated service-address dialog.

## Evidence

- The implementation agent reported TypeScript and diff-check PASS for commit `5a44989`.
- `node --experimental-transform-types --test src/serviceAddress.test.ts` — PASS, 10/10 (confirmed by test-engineer; run once).
- Browser, packaged-client, and physical-device behavior are **NOT VERIFIED**. No full test-suite or production-build result is claimed here.

## G1 status

G1 remains IN PROGRESS. The two-Windows connection, packaged sign-in recovery, CA trust on a second endpoint, and real P2P/TURN evidence remain open as described in `PLANS.md`.
