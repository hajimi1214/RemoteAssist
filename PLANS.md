# RemoteAssist Roadmap

RemoteAssist is being developed as an open-source remote desktop platform that people can inspect, run on a LAN, and deploy on infrastructure they control. The project does not operate or require an author-run public signaling or TURN service. A user must deliberately configure the service used by their clients.

## Current source

- Application version: `0.15.1-alpha`
- GitHub `main` rechecked on 2026-12-06: `25b13dfcc88081a384bc42bd61f5fa50d3a025fa`
- G0 accepted on 2026-11-30 at `d856c3237e9ecd17357d3137dbdb79f1a85d906b` on `codex/g0-current-source-review`
- Current G1 branch: `codex/g1-lan-self-hosting-continuation`, created from the accepted G0 commit and merged with the prior `codex/g1-lan-self-hosting` history
- G0 refresh report: [`current-source review`](docs/g0-current-source-review-2026-11-30.md). The earlier [`G0 audit`](docs/g0-open-source-audit.md) remains the historical report.

## Staged roadmap

Complete and review each stage before starting the next one. Each stage needs a report, updated evidence, and a separate commit. Do not claim completion based on code presence or synthetic tests when the stage requires real-device or public-network evidence.

| Stage | Scope | Current status | Gate |
|---|---|---|---|
| G0 | Source/security review, dependency and license inventory, feature-status matrix, technical debt, open-source release risks | PASS — current-source refresh formally accepted on 2026-11-30 at `d856c3237e9ecd17357d3137dbdb79f1a85d906b`. See the [current-source review](docs/g0-current-source-review-2026-11-30.md). Historical G0 acceptance on 2026-11-28 remains in the earlier report. | Complete |
| G1 | Trusted LAN use, safe self-hosted signaling/database/TURN deployment, server configuration and recovery, two-Windows LAN acceptance | IN PROGRESS on `codex/g1-lan-self-hosting-continuation`. Prior G1 implementation and evidence were merged from `codex/g1-lan-self-hosting`; see the [G1 progress report](docs/g1-progress-2026-11-30.md) and [PostgreSQL role-separation report](docs/g1-postgres-role-separation-progress-2026-12-02.md). | Isolated Compose startup, one-shot migrations, database-role separation, API persistence, dedicated-database backup/restore, database-loss health recovery, and the existing-volume upgrade against a simulated pre-split role/schema state are verified. No operator-owned production volume was used. Remaining gate: second-Windows reachability and CA trust, peer-side HTTPS/WSS validation, two-PC video/input, authorization, disconnect and recovery; packaged WebView sign-in persistence/recovery, logout followed by restart and service-switch auth cleanup under the [isolated packaged-auth runbook](docs/packaged-auth-acceptance-runbook.md). Public deployment and public-network P2P/TURN evidence remain unverified. |
| G2 | End-to-end capture, encode, network, decode, presentation and input latency measurement and optimization | NOT STARTED | Repeatable measured performance on documented physical endpoints and network conditions |
| G3 | Additional remote-desktop capabilities such as multi-display, audio, clipboard and file transfer | NOT STARTED | Design and acceptance for each feature, with authorization/privacy controls |
| G4 | Security, long-duration stability, recovery, platform capability matrices and maintenance | NOT STARTED | Security/stability evidence for each supported platform |
| G5 | Public project docs, CI/release automation, signed-or-clearly-unsigned artifacts, contributor workflow and community support process | NOT STARTED as a formal stage. Public docs and CI groundwork predate the stage gate. | Enter after G4 acceptance. Then complete an independent new-user installation, deployment and contribution walkthrough |

## Source-review debt queued for its stage

- **G1 — recovery and request boundaries.** Five fixes and their local/hosted evidence are recorded in the [2026-12-06 report](docs/g1-recovery-and-request-boundaries-progress-2026-12-06.md). A [follow-up](docs/g1-session-revalidation-deadline-progress-2026-12-06.md) adds a cooperative deadline to WebSocket identity revalidation. Cooperative-store and [actual PostgreSQL table-lock regressions](docs/g1-postgres-revalidation-fault-progress-2026-12-06.md) cover both writer exits, capability invalidation, socket cleanup and restricted-query recovery; all eight jobs pass in run `47627984950` for `b74a7f8`, with a mandatory no-skip PostgreSQL runner. An established database network blackhole and native cleanup timing remain unverified. G1 still awaits physical two-Windows acceptance; no long-duration service-loss result is claimed.

- **G1 — auth persistence and service switching.** Task `G1-AUTH-08` is in commit `f7281b8` and is covered by successful eight-job run `47646484806`. It coordinates asynchronous auth-state changes with the serialized credential store and verifies the identity generation both after session teardown and before switching services. Unit regressions and a mocked production-preview Chrome flow cover a delayed refresh, strict credential-delete failure, and a new login overtaking switches waiting for credential deletion, server logout or native session teardown. The [native Windows follow-up](docs/g1-native-credential-roundtrip-progress-2026-12-07.md) adds automated read/write/replace/delete evidence on isolated synthetic Credential Manager targets. Packaged WebView persistence/recovery, logout/restart and service-switch cleanup remain unverified; use the [isolated packaged-auth runbook](docs/packaged-auth-acceptance-runbook.md). Actual native access-denied/store failures and two physical Windows endpoints also remain unverified. See the [auth-clear and server-switch report](docs/g1-auth-clear-switch-race-progress-2026-12-06.md) for the earlier mocked scope.

- **G1 — maintenance configuration agreement.** Task `G1-OPS-CONFIG-01` is in commit `6f91614` and is covered by successful eight-job run `47646484806` for final branch HEAD `f7281b8`. It compares rendered PostgreSQL/signaling/migration settings with exact case against the selected env file before backup or restore side effects. Its native Docker mock exercises 48 configuration faults across four entry points and existing maintenance cases, and the deployment fixture renders synthetic Compose settings. See the [maintenance configuration report](docs/g1-maintenance-effective-config-progress-2026-12-06.md).

- **G1 — running-container configuration drift.** Follow-up `G1-OPS-CONTAINER-DRIFT-01` checks the inspected PostgreSQL container's database environment and, when present, the running signaling container's `DATABASE_URL` against the validated Compose render. It pins later PostgreSQL operations to the inspected container ID. Local maintenance/deployment fixtures pass, and GitHub Actions run `47654134585` passed all eight jobs for exact source commit `67731869df347a0096384b66e43a1164f54d1336`. Those mock results alone do not establish a real stale-container case or validate initialized volume roles/data. The later [real-container follow-up](docs/g1-postgres-real-container-drift-progress-2026-12-07.md) records a successful hosted gate for two representative drift fixtures through backup and restore (source `f4323e6`, run `47772305801`); detailed step logs were not directly read, and initialized-volume historical state remains unverified. The signaling-state check is a snapshot rather than an inter-process lock, so signaling must remain stopped during active-database restore and validation. See the [runtime drift report](docs/g1-postgres-container-drift-progress-2026-12-06.md) for the earlier mock scope.

- **G2 — Signaling database load.** Active direct-session WebSocket messages revalidate the session through `LiveDevicePair`, which reads the user and device list from the identity store. The connection state loop repeats the check every second. Measure query rate, latency, and connection-pool impact under concurrent sessions before optimizing or making scale claims. See `server/internal/httpapi/server.go` and `server/internal/identity/service.go`.
- **G4 — Refresh-token rotation failure path.** Refresh currently consumes the old token before issuing and storing its replacement. If replacement storage fails, the old token is already consumed and the user must sign in again. Add failure-injection coverage and review the desired recovery behavior before security and stability acceptance. See `server/internal/identity/service.go`.

## Existing implementation that informs the stages

The current source already contains a React/TypeScript client, a Tauri 2 desktop shell, Windows Rust capture/input code, a Go signaling service, PostgreSQL migrations, WebRTC transport, Coturn integration, and a Docker Compose deployment. This is implementation evidence, not acceptance of G1–G5.

The current verification matrix records scope and evidence for implemented features. Important remaining manual checks include an independently installed second Windows client, real P2P and TURN paths, public TLS/deployment, sustained media performance, physical input-to-display latency, and long sessions.

## Review discipline

- Preserve the current React, Tauri, Rust, Go, PostgreSQL, WebRTC, Coturn and Caddy architecture unless measurements justify a scoped change.
- Keep the host visibly in control of sharing. Do not add hidden operation, default autostart, shell execution, UAC bypass, credential capture or post-session capture.
- Keep `VERIFIED`, `AUTOMATED`, `IMPLEMENTED`, `UNVERIFIED`, and `UNSUPPORTED` evidence labels distinct.
- Preserve Apache-2.0 for project-authored code. Continue checking asset provenance and third-party obligations before redistributing artifacts.
- Do not publish a Release or claim public network support from local builds or synthetic tests.
