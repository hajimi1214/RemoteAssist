# Changelog

This file records user-visible changes. Versions remain alpha unless a release record explicitly says otherwise.

## Unreleased — G1 hardening

- Allow editing a same-account device's note from its details menu; save trimmed text, clear it with an empty value to show the device name again, and keep the previous note with a fixed retry message if saving fails.
- Keep stale refreshes and superseded sign-out operations from restoring old credentials or completing a service switch after a newer login.
- Compare the current effective Compose database configuration with the selected env file before backup and restore, including exact service and environment-key spelling.
- Compare the running PostgreSQL/signaling container database environment with the validated Compose render before maintenance, and bind PostgreSQL operations to the inspected container ID.
- Allow PostgreSQL backup and restore commands to select an env file and Compose file; defaults remain `deploy/.env` and `deploy/docker-compose.yml`, and selected files still pass rendered-config and runtime-container validation before operations.
- Allow existing PostgreSQL role upgrades to select a Compose file; default to `deploy/docker-compose.yml`, validate the selected file before Docker operations, and use it for every role-upgrade Compose command.
- Keep up to five recently switched, normalized service addresses for quick selection; selecting one still requires a fresh health check, and no authentication data is saved with the history.
- Check Docker Engine availability with a read-only `docker info` call before the self-hosted startup wrapper starts services; report a fixed Docker Desktop/context hint without exposing raw CLI errors.
- When startup detects missing PostgreSQL roles, include the current `-EnvFile` and `-ComposeFile` in the existing-volume upgrade command so the operator targets the same deployment.
- Add `scripts/stop-self-hosted.ps1` to stop the selected Compose deployment without removing containers or PostgreSQL data volumes; it supports the same optional env and Compose paths as startup.
- Include the inferred configured service category (local, LAN, or public HTTPS) in copied connection diagnostics without including the server host or IP address; clarify that the category does not verify deployment location or reachability.
- Distinguish an established control channel from a received desktop frame; keep input disabled until the first presentable frame arrives and show a recovery hint after 10 seconds without one.
- Preserve the previous service alongside the new selection in recent-address history, and recover valid entries when stored history contains malformed addresses.
- Allow removal of a saved service address from local history without changing the active service, login, or session.
- Show LAN installer and public-certificate downloads with first-use steps at the local download URL; require separate-channel hash/fingerprint verification and manual, removable CA trust.
- Give WebRTC `connectionState=failed` a fixed media-network troubleshooting hint that suggests checking both networks and self-hosted STUN/TURN settings without assigning a definite cause; ordinary `disconnected`/`connection_lost` feedback and safe session cleanup remain unchanged.
- Add a read-only current-service health check in Settings using the anonymous `/healthz` endpoint; it is available without signing in, does not change address/auth/session state, and reports health separately from device or media connectivity.
- Reject incomplete saved account data before rendering the restored session, keeping recovery and explicit sign-in available.
- Reject trailing JSON documents, garbage and oversized suffixes before applying API changes.
- Reject Compose database URL overrides and ambiguous paths before backup/restore target selection.
- Keep database connection details out of normal startup errors/logs and propagate migration command failures to PowerShell callers and CI.
- Apply a shared cooperative deadline to direct-session identity revalidation and reject successful results that arrive after cancellation.
- Add single-owner PostgreSQL cancellation with one bounded pq CancelRequest attempt, terminal primary-socket disposal, and explicit source-provenance and nested-module race checks. Source `dc1da8b345ecf9eec85740f3f12caf7be240a02a` passes local automated checks, independent source/test review and all eight jobs in hosted run `47880876877`, including the mandatory isolated-PostgreSQL regression and isolated Compose/deployment validation. Canceled writes retain uncertain remote outcomes. See the [repair report](docs/g1-postgres-bounded-cancel-progress-2026-12-07.md) for exact evidence and limits.
- Require a successful anonymous health check of the candidate signaling service before saving and switching to that address; reconcile the current device's successful heartbeat with refreshed device lists.
- Classify candidate signaling health-check failures with fixed messages for HTTP 503, other HTTP statuses, invalid/unhealthy health responses, and connection/network/TLS failures; never display the remote response body, and keep failed checks from enabling a service switch.
- Treat a normalized save of the current signaling address as a no-op, avoiding unnecessary sign-out and reload.
- Fail self-hosted startup before signaling build/migrations when a read-only check finds a missing migration or runtime role in an existing PostgreSQL volume.
- When a self-hosted startup step fails after PostgreSQL starts, explain that PostgreSQL may still be running and advise checking Compose service status before fixing the issue and retrying; do not automatically stop services or remove volumes.
- Report the signaling service as reachable when either device heartbeat or device-list refresh succeeds; clarify that status in the client UI.
- Validate configured PostgreSQL migration and runtime role logins before building or migrating the self-hosted signaling service.
- Write a SHA-256 sidecar for each validated PostgreSQL backup and check it before restore; older backups without a sidecar remain supported. The hash detects accidental corruption, not source authenticity or exposure. Automated Docker-mock coverage passes; real Docker/PostgreSQL behavior remains unverified.
- Distinguish signaling WebSocket close code 1001 from ordinary interruptions and show a fixed recovery hint; keep existing session cleanup and reconnection or new-code entry paths.
- Back off same-account host incoming-request polling after failures (5/10/20/30 seconds, capped at 30 seconds) and return to 2.5 seconds after any successful query, including an empty result.
- Add a read-only Windows LAN host diagnostic for selected TCP listeners, network/firewall profiles, and enabled inbound rules; treat only `ObjectNotFound` with the first two `FullyQualifiedErrorId` segments exactly `CmdletizationQuery_NotFound,Get-NetTCPConnection` as no listeners, while other listener-query errors still fail. It does not modify host configuration or prove second-device reachability.
- Let users copy the configured service root address from settings, with fixed success/failure feedback; invalid or unconfigured addresses cannot be copied, and the clipboard receives no credentials.
- Hide a one-time assist code after it is consumed, expired, or its expiry cannot be read; keep copying disabled and preserve the existing session teardown before generating another code.
- Add a read-only LAN client CA trust preflight that compares a certificate file with a separately trusted SHA-256 and reports current-user root-store presence without installing trust.
- Let users choose low (0.75×), standard (1.25×) or high (2×) relative cursor sensitivity in touchpad mode; save the selection as a local preference while preserving direct-touch mapping.
- Physical two-Windows and public-network acceptance remain pending; no new Release is published.

## 0.15.1-alpha

- Added a five-section settings center with search, precise mouse-sensitivity entry, confirmed preference reset, and visible save outcomes.
- Preserved usable in-memory preferences when local persistence fails and reports that limitation in the UI.
- Host-side direct sessions now expose sender and capture diagnostics for comparing encoder, queue, and capture timing against controller-side receive/presentation measurements.
- Signaling no longer advertises a public STUN service by default. Server operators can explicitly configure their chosen STUN/STUNS endpoints through `STUN_URLS`.
- Signaling startup validates TURN URL syntax and REST-secret separation before opening the service.
- Signaling reports PostgreSQL readiness, and Compose health checks validate Caddy configuration and Coturn's local UDP listener.
- Changing signaling services waits for Windows stored credentials to clear. A credential-store failure keeps the previous service address active.
- Added the Apache-2.0 license for RemoteAssist-authored project code and a CI-built unsigned Windows installer/checksum artifact for pull requests.
- Physical Windows acceptance, Android device validation, public deployment, TURN relay behavior, and end-to-end latency remain unverified.

## 0.15-alpha

- Added opt-in relative mouse capture for game-camera input and a game-oriented video profile.
- Added bounded coalescing for relative movement and corrected partial desktop update ordering before video-frame requests.
- Added an Aliyun ECS/Coturn deployment guide and game-streaming research notes.
- This version streams video only. It does not implement system/game audio or physical HID/Raw Input integration.

## Older alpha history

Earlier version notes remain in [`README.md`](README.md), [`STATUS.md`](STATUS.md), and the versioned design/validation documents under [`docs/`](docs/).
