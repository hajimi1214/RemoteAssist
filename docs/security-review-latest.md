# Security review — connection and input boundaries

## G1 native credential round-trip review — 2026-12-07

**PASS — scoped independent source review, local native API regression and hosted CI.** Source `b1288b12c3b7d6a395bab17c41faa5d41dc913d1` preserves the three Tauri auth command signatures and fixed production target. The extracted target helpers are private, Windows-only and absent from IPC registration. Native error mapping, blob-size/UTF-8 checks, `CredFree`, persistence settings and the existing post-write buffer fill remain intact. Independent review found no blocking, advisory or style findings; its reviewed `lib.rs` hash matches the committed source.

Two independent targeted runs each pass 2/2 with zero ignored through actual `CredReadW`, `CredWriteW` and `CredDeleteW`. Tests acquire cleanup ownership only after a fresh UUID test target is read successfully and confirmed absent; unavailable native storage fails instead of skipping. Boolean comparisons keep even synthetic blob contents out of assertion output. Unicode write/read, replacement, oversize rejection preserving the old value, deletion/absence/idempotence and cleanup after caught stack unwinding pass. The independent full Rust suite passes 40 tests with the existing `primary_display_capture_smoke` ignored; independent fmt and developer-side check pass. No credential enumeration, production credential access, system-security change, app launch, screen capture or remote-control session was performed.

Hosted run `47765576896` completed successfully with all eight jobs passing for this exact source; the coordinating agent checked the full source SHA and each final job conclusion. Drop cleanup is best effort and cannot guarantee removal after abort, forced kill, process termination or power loss; the existing buffer fill does not establish stronger zeroization. These tests use short opaque UTF-8 strings and do not validate frontend JSON serialization, actual access-denied/store failures, packaged WebView auth recovery, logout/restart or server switching. G1 stays **IN PROGRESS** and G2 stays **NOT STARTED**; physical Windows and public-network gates remain open. See the [native credential report](g1-native-credential-roundtrip-progress-2026-12-07.md).

## G1 effective client service address review — 2026-12-07

**PASS — scoped source review, local automated checks and hosted CI.** Address views now read the current signaling instance instead of rereading local storage. A missing configuration has an explicit unconfigured state; other read/validation failures have an invalid state with an empty dialog input, without echoing a credential-bearing raw URL or falling back to a different server. Signaling address selection, TLS validation and server-switch cleanup order are unchanged. The frontend suite passes 228/228, the production build passes, and 17 isolated production-preview scenarios cover address priority, instance snapshots, safe error states and cancellation, including a synthetic signed-in account. Service HTTP and WebSocket traffic is intercepted; no real service or native credential entry is used. Hosted CI run `47758394631` passed all eight jobs for exact source `3d17e00e4a96a3429f60b9e8434aa07756565ccd`. The optional browser script is not a CI step and does not prove Credential Manager, packaged WebView or successful native teardown. See the [effective-address report](g1-client-effective-url-progress-2026-12-07.md).

## G1 PostgreSQL runtime-container drift guard — 2026-12-06

**AUTOMATED — local mock coverage and hosted CI.** Backup and restore now compare the current Compose render with the database-related startup environment of the selected PostgreSQL container and, when running, the signaling container. A mismatch or ambiguous service state fails before maintenance side effects; subsequent PostgreSQL operations use the inspected container ID. The environment snapshot stays in memory, and diagnostics omit URLs, passwords, and inspect output. Local mock tests cover seven PostgreSQL environment fields, signaling URL drift, inspect failures and malformed environment structures, plus early-rejection and ID-pinning behavior. GitHub Actions run `47654134585` passed all eight jobs for source commit `67731869df347a0096384b66e43a1164f54d1336`. No real Docker service/database or deployment credential was used; initialized-volume state is not proven. Restoring the active database still requires signaling to remain stopped throughout the operation because the check is not a Compose lock. See the [runtime drift report](g1-postgres-container-drift-progress-2026-12-06.md).

## G1 real-container drift rejection harness — 2026-12-07

**PASS — automated isolated hosted Compose gate.** Test-only source `f4323e6c128d25a20dc31d931c05e7f8ac459a54` adds real startup-environment drift cases for `POSTGRES_PASSWORD` and `DATABASE_URL`, each exercised through the production backup and restore wrappers. The independently reviewed script uses real staged Compose rendering, service IDs and `docker inspect`, requires exact nonzero drift rejection, checks selected persistent/archive/temp/output observations, and then continues through the existing matching restore/API/recovery and cleanup path. GitHub Actions run `47772305801` completed successfully in 11m06s with 8/8 jobs passing; Compose job `146471379570` succeeded, and its public summary lists the backup/restore against API, signaling recovery and cleanup steps. Detailed logs require sign-in, so individual markers were not directly inspected. This is synthetic isolated CI evidence, not an operator database test. Equal snapshots do not prove zero `exec`/`cp` or that no database connection was attempted; volume contents and concurrent Compose exclusion remain outside scope. See the [2026-12-07 report](g1-postgres-real-container-drift-progress-2026-12-07.md).

## G1 auth-clear and server-switch race review — 2026-12-06

**PASS — persisted auth and service-generation guards.** The client updates its asynchronous auth guard synchronously with each identity operation, commits strict credential changes within the serialized storage queue, and rejects stale clear or switch results after a newer identity starts. The generation is checked again after native teardown and before credential clearing, then verified before service-address save. Node regressions cover concurrent clear/login, rollback ordering, ABA and final pre-save validation. The production-preview browser fixture passes the delayed-refresh regression, strict credential-delete failure, and new-login-during-pending-switch cases for credential deletion, logout and native teardown. All network routes and Tauri IPC are intercepted or mocked with synthetic `.invalid` origins. GitHub Actions run `47646484806` for commit `f7281b8` passed all eight jobs. Actual Windows Credential Manager failure behavior and packaged WebView presentation remain **NOT VERIFIED**. See the [G1 auth race report](g1-auth-clear-switch-race-progress-2026-12-06.md).

## G1 maintenance effective database target review — 2026-12-06

**PASS — current-render target agreement.** Maintenance wrappers compare the env file against rendered PostgreSQL, signaling and migration service settings before backup or restore side effects. Property names for Compose services and environment fields require exact case. Regression fixtures cover 48 configuration faults across four maintenance entry points, malformed render shapes and early rejection. The Compose command rendered synthetic configuration without starting services. GitHub Actions run `47646484806` for final source `f7281b8` passed all eight jobs, including Compose and deployment validation. Existing-container drift and a new real backup/restore are **NOT VERIFIED**. See the [maintenance configuration report](g1-maintenance-effective-config-progress-2026-12-06.md).

## G1 direct-session revalidation follow-up — 2026-12-06

**PASS — scoped implementation and independent review.** Commit `4868051` adds one shared two-second child context to direct-session ownership reads. Earlier parent deadlines remain effective, the child is released on return, and canceled checks cannot accept a late success. Existing invalidation clears both capabilities and in-memory peers; the code-session bypass and native input/capture policy are unchanged. Focused/full Go tests and vet pass. CI run `47621311764` for containing commit `88d0537` passed all eight jobs, including server/race.

**PASS — additional real-loopback regression and independent review.** Actual host/controller WebSockets use a cooperative gated identity store. Both query deadlines must expire; both writers must finish, both capabilities must become invalid, both roles/send channels must close and both sockets must close. Focused/full Go tests and vet pass; a pre-fix negative control fails as expected and cleans up. This regression is now covered by successful CI run `47627984950` for `b74a7f8`. Details: [revalidation report](g1-session-revalidation-deadline-progress-2026-12-06.md).

**PASS — isolated PostgreSQL table-lock verification and independent review.** Commit `b74a7f8` uses production migrations and the actual `PostgresStore` through a restricted identity-read role. Both actual WebSocket writers must finish and both capabilities/roles/send channels/sockets must be invalidated while the selected `users` or `devices` table remains locked; matched active queries must disappear, and the production lookup must recover after unlock. The server job in run `47627984950` succeeded with the mandatory isolated runner, which rejects skips and missing recovery markers. Public phase logs require sign-in; the conclusion follows from job success and those committed pass gates. The fixture uses loopback-only PostgreSQL in a unique container with no external network or published ports and verifies ownership before cleanup. Native cleanup and a hard two-second database-network-blackhole bound remain **NOT VERIFIED**. See the [PostgreSQL fault-test report](g1-postgres-revalidation-fault-progress-2026-12-06.md).

## G1 scoped review — 2026-12-06

Reviewed the five changes in the [G1 recovery and request-boundary report](g1-recovery-and-request-boundaries-progress-2026-12-06.md), with three parallel reviews and separate cross-review. This update is scoped to those diffs; older findings and evidence below remain dated.

| Gate | Result | Evidence |
|---|---|---|
| Saved-auth recovery cannot restore incomplete runtime data or fall back around invalid native data | PASS | Complete User/AuthResult validation; 17 focused tests, 203 frontend tests, build and five mocked-Tauri production-preview scenarios. |
| Request bounds and schema validation occur before state changes | PASS | Second JSON decode must reach EOF on the same 64 KiB-limited reader; eight endpoint cases preserve session/capability after rejected bodies. Existing WebSocket limits are unchanged. |
| Backup/restore targets agree with accepted Compose URLs | PASS | Shared decoded-query/path guard; full deployment and maintenance fixtures; mock assertions reject overrides before Docker/signaling probes. |
| Normal database startup logs omit credential-bearing driver errors | PASS | Shared OpenPostgres wrapper; synthetic URL/configuration/timeout tests across error formatting, standard logging and slog; real wrapper failure smoke with synthetic data. Original causes remain available for programmatic comparison and must not be logged after unwrapping. |
| Failed migration is reported as failure | PASS | Offline invocation/dot-source/process-exit fixture, directory/environment cleanup, PATH-selected Go and CI dependency preparation. |
| Hidden operation, silent install, autostart, shell execution, input authorization or expired-session handling changes | PASS, scoped diff review | These changes introduce no such features and do not modify native capture/input authorization or session-token policy. The local migration runner remains an operator-invoked development/maintenance command. |
| Real Credential Manager, physical Windows pair, long-duration recovery and public-network security acceptance | NOT VERIFIED | No new local physical-device, native IPC, database runtime or public infrastructure evidence in this batch. Hosted run `47618442501` passed all eight jobs, including the isolated Compose job; this is separate from production or physical-device acceptance. |

At the five-fix review revision, active WebSocket identity queries lacked a deadline. The follow-up above adds a cooperative deadline; established-database-blackhole and physical cleanup timing still need separate verification before long-duration service-loss acceptance.

Reviewed 2026-11-25 against the local engineering branch. The product has two session-creation paths: owner-authenticated **My Devices** direct sessions and authenticated, single-use eight-digit **Remote Assist** code sessions. This source review does not constitute a penetration test.

## PASS — reviewed and tested

- **My Devices** requires the controller and target device to belong to the same live account. The native host receives an owner-validated acceptance from the service.
- **Remote Assist** requires authenticated code creation and join. The host itself generates and presents the one-time code, so revealing it consents to this session. The join consumes the pending code capability.
- The shared native capture path validates the approval response, session ID, active state, bounded expiry and host-device ID for direct sessions. Each input event remains token-, lease-, timestamp-, structure- and rate-validated.
- After a session is active, an authorized controller's WebSocket ping is acknowledged locally. Regression tests verify timestamp correlation, token omission, and that the host does not receive the controller's probe.
- The host stays visible. Disconnect, logout, device revocation, peer heartbeat loss and expiry release pressed inputs and stop capture.
- release-all is a sequence barrier: older lossy pointer messages are rejected after local control release. Reliable button releases remain accepted.
- Zero reported bandwidth triggers adaptation; missing/invalid estimates remain distinct.
- Local summary serialization uses a field whitelist, local random IDs, bounded retention and validated dates. It excludes codes/tokens/addresses/device names/screenshots/video/input contents.
- Local persistence is opt-in per account. Default records remain in memory for the current login. Late termination callbacks can write only to their original account's opted-in store.
- Corrupt local records/storage failures cannot prevent control revocation. Save versus delete failures show different retry messages.
- Diagnostic trends retain only bounded aggregate samples; missing data is not fabricated and static low bitrate/fps does not imply a broken connection.
- No hidden operation, shell/command execution, autostart, silent installation or screen/keyboard recording was added.
- Actual local browser lifecycle tests and unit regressions passed; historical unverified deployment claims were not promoted to PASS.

The eight-digit code API is intentionally active for **Remote Assist**. It is not used by **My Devices**. Both paths still use short-lived host/controller capabilities, server session state and the host's native lease.

## Configured-service CSP and TLS decision — 2026-11-28

RemoteAssist supports user-operated signaling servers, so desktop and Android Tauri `connect-src` directives allow the HTTPS and WSS schemes instead of pinning one publisher-owned origin. The remaining CSP policies keep documents self-only, disable objects and framing, and restrict scripts to the bundled source. Scheme-wide HTTPS/WSS sources are not an exact host allowlist. A script already running in the app context could attempt a connection to another HTTPS/WSS host, subject to browser CORS and server authorization.

The user-configured transport path is constrained elsewhere:

- The shared service-address dialog normalizes input to an HTTPS root origin, without credentials, paths, queries or fragments. Explicit LAN test builds may use private IPv4 HTTP. The underlying `SignalingClient` independently rejects insecure non-LAN schemes, credentials, paths, queries and fragments before issuing requests.
- API requests omit browser cookies and attach bearer credentials only to the selected service URL. WebSocket URLs preserve the configured host and port while upgrading HTTPS to WSS.
- The Go server validates browser CORS and WebSocket origins against exact `APP_ORIGINS` entries. Deployment validation rejects wildcard origins. Native WebSocket connections may omit `Origin`, but still pass normal session-token and lease checks.
- Normal Android builds use the HTTPS WebView scheme and set cleartext traffic to false. The Android LAN test build trusts a generated test CA for the selected address. The Windows desktop LAN test build separately permits private-LAN HTTP at one compiled IPv4 origin.
- The production Windows Tauri config no longer includes the localhost backend HTTP/WS sources. Development uses an explicit `tauri.dev.conf.json` overlay limited to `localhost:8080` and `127.0.0.1:8080`. The desktop dev script rejects non-loopback HTTP endpoints. The current Release executable and the executable extracted from the current NSIS package were scanned and contain none of these development backend URLs. The production build and the debug overlay build both pass.
- HTTPS certificate validation uses the platform's normal trust store. The LAN Android test CA is limited to its package's selected host and does not replace system trust.

Regression coverage is in `connectionSecurityConfig.test.ts`, `signaling.test.ts`, `mobileInput.test.ts`, `lanTest.test.ts`, Go `TestCORSAllowsExactConfiguredOriginAndRejectsOthers`, Go `TestWebSocketCheckOriginUsesExactAllowlist`, and the deployment verifier. This decision supports user-managed endpoints while retaining secure transport, app-document isolation, and server-side origin validation.

## Dependency advisory follow-up

- Go `govulncheck ./...` on Go 1.26.11 reported no reachable vulnerabilities after upgrading the vulnerable Go toolchain and dependencies. The local Go Race suite also passed.
- RustSec audit reports zero vulnerabilities after upgrading `url`, `cookie`, and `rustix`. It continues to report informational advisories for transitive `chrono`/`proc-macro-error` maintenance status and GTK `glib` soundness. The GTK package is outside the Windows target graph, and the Windows-target audit reports zero vulnerabilities.

## Dependency advisory refresh — 2026-11-28

- `npm audit --audit-level=high` scanned all 88 lockfile packages and reported zero vulnerabilities.
- `go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./...` with Go 1.26.11 reported `No vulnerabilities found` across the server packages.
- Rust `cargo-audit` 0.23.0 scanned `src-tauri/Cargo.lock` and 447 resolved crate dependencies against 1,571 RustSec advisories. It reported zero vulnerabilities. The lockfile contains three separate findings: unmaintained `chrono` 0.4.45 (RUSTSEC-2026-0543), unmaintained `proc-macro-error` 1.0.4 (RUSTSEC-2024-0370), and `glib` 0.18.5 unsoundness (RUSTSEC-2024-0429). The `src-tauri` Windows/MSVC dependency graph does not include `glib` or GTK, as confirmed by `cargo tree --locked --target x86_64-pc-windows-msvc --invert glib` and its `gtk` counterpart. These are maintenance/platform findings, not reported vulnerability advisories.
- The RustSec advisory database was refreshed to commit `c5279d0b0c9e8b70df666eb6d1edbabcfd1176bd`. The audit binary was built under ignored `.local` with no project manifest or lockfile change.

## Limits

The interactive same-account and code flows remain unverified on two physical Windows PCs. Public TURN behavior, revocation during live cross-account assistance, production/Compose PostgreSQL migration, and hardware codec selection remain unverified. Per-account local browser storage is not OS-level isolation from other users of the same profile. No full penetration test, privacy audit, accessibility certification, cloud deployment or hardware codec capability validation is claimed.
