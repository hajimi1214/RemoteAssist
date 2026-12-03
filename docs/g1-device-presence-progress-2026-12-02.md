# G1 Device Presence Freshness — 2026-12-02

## Task

**G1-027 — Avoid presenting stale remote devices as online.** A successful service heartbeat previously marked signaling connected even when the parallel device-list refresh failed. The device cache remained untouched, so remote devices from an earlier successful response could continue to look online and remain selectable.

## Change

The polling path now records the heartbeat result and feeds failed list refreshes through `devicesAfterListRefreshFailure`. A successful heartbeat keeps or inserts the local device as online and current, while cached remote devices are marked offline until a later list request confirms their presence. If both requests fail, all cached devices become offline. The existing service status continues to reflect the heartbeat result.

The helper copies device values instead of mutating cached objects. Three tests cover remote-device staleness, both requests failing, and a successful local heartbeat with an empty cache.

## Verification

- `npm test`: 140 passed, 0 failed.
- `npm run build`: TypeScript and Vite production build passed.
- GitHub Actions run `46903442053` for commit `4febb26`: all 8 jobs passed, including frontend tests/build and deployment validation.
- No peer-PC, test-host or public-network access was used.

The code, tests, and verification-matrix entry were included with the database role-upgrade CI coverage in commit `4febb26` to keep the work tree and hosted test run aligned.

## Remaining evidence

The UI behavior is covered by helper tests and the hosted frontend job. A physical service-loss or device-offline presentation test remains unverified, as do the G1 two-PC video/input and public-network P2P/TURN acceptance gates.

## 2026-12-03 manual-refresh follow-up

The manual device refresh now requests a heartbeat and device list together. If the device-list request fails, a successful heartbeat keeps or inserts the local device as online while cached remote devices are marked offline. If the heartbeat also fails, all cached online devices are marked offline. The request error remains visible.

Bootstrap, manual refresh and periodic polling can overlap. Each refresh receives a monotonically increasing epoch, and its heartbeat status and device list are committed together only if a newer request has not already completed. A newer pending request does not suppress an older completed response. This prevents a slow initial list response from restoring stale online flags or connection state after a newer request updates the cache. Persisting the returned device ID is best-effort because the authenticated session uses the server response directly.

The frontend suite passes 158/158 and the production build passes after this change. Helper tests cover cache transitions and request completion order, and TypeScript checks cover the App integration. GitHub Actions run 47058974952 passed all 8 jobs after the update. A physical service-loss or two-PC presentation test remains unverified.

## 2026-12-03 registration-cache follow-up

If registration succeeds but saving the returned device ID to local storage fails, the app now retains the server-confirmed online state. This avoids treating an optional client-side cache write as a failed registration. GitHub Actions run 47064719582 for commit `b93ccfb` completed successfully with all 8 jobs. The user-provided `Get-Item` failure from run 47041034852 concerns an earlier PostgreSQL backup-wrapper revision. That wrapper now checks for the copied archive before reading its metadata, and the regression fixture covers a successful `docker cp` that creates no local file.

Second-PC LAN behavior and public-network P2P/TURN acceptance remain unverified.
