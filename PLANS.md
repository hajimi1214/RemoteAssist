# RemoteAssist Roadmap

RemoteAssist is being developed as an open-source remote desktop platform that people can inspect, run on a LAN, and deploy on infrastructure they control. The project does not operate or require an author-run public signaling or TURN service. A user must deliberately configure the service used by their clients.

## Current source

- Application version: `0.15.1-alpha`
- GitHub `main` rechecked on 2026-11-30: `25b13dfcc88081a384bc42bd61f5fa50d3a025fa`
- Task-entry checkout: `codex/publication-final-status` at `54d8e09b5b6217bcf8d5c0f02a60f8b319b06b9f`; clean, with documentation-only changes beyond `main`
- Current-source G0 refresh branch: `codex/g0-current-source-review`
- G0 refresh report: [`current-source review`](docs/g0-current-source-review-2026-11-30.md). The earlier [`G0 audit`](docs/g0-open-source-audit.md) remains the historical report.

## Staged roadmap

Complete and review each stage before starting the next one. Each stage needs a report, updated evidence, and a separate commit. Do not claim completion based on code presence or synthetic tests when the stage requires real-device or public-network evidence.

| Stage | Scope | Current status | Gate |
|---|---|---|---|
| G0 | Source/security review, dependency and license inventory, feature-status matrix, technical debt, open-source release risks | Current-source refresh complete on 2026-11-30 and awaiting owner acceptance for this task. Historical G0 acceptance on 2026-11-28 remains recorded. See the [current-source review](docs/g0-current-source-review-2026-11-30.md). | Accept the refreshed evidence before further staged work |
| G1 | Trusted LAN use, safe self-hosted signaling/database/TURN deployment, server configuration and recovery, two-Windows LAN acceptance | Prior work remains on `codex/g1-lan-self-hosting`; this G0 refresh did not extend it | Real two-PC LAN media/input, live Compose database recovery, and self-host server acceptance after the current G0 gate |
| G2 | End-to-end capture, encode, network, decode, presentation and input latency measurement and optimization | NOT STARTED | Repeatable measured performance on documented physical endpoints and network conditions |
| G3 | Additional remote-desktop capabilities such as multi-display, audio, clipboard and file transfer | NOT STARTED | Design and acceptance for each feature, with authorization/privacy controls |
| G4 | Security, long-duration stability, recovery, platform capability matrices and maintenance | NOT STARTED | Security/stability evidence for each supported platform |
| G5 | Public project docs, CI/release automation, signed-or-clearly-unsigned artifacts, contributor workflow and community support process | NOT STARTED as a formal stage. Public docs and CI groundwork predate the stage gate. | Enter after G4 acceptance. Then complete an independent new-user installation, deployment and contribution walkthrough |

## Existing implementation that informs the stages

The current source already contains a React/TypeScript client, a Tauri 2 desktop shell, Windows Rust capture/input code, a Go signaling service, PostgreSQL migrations, WebRTC transport, Coturn integration, and a Docker Compose deployment. This is implementation evidence, not acceptance of G1–G5.

The current verification matrix records scope and evidence for implemented features. Important remaining manual checks include an independently installed second Windows client, real P2P and TURN paths, public TLS/deployment, sustained media performance, physical input-to-display latency, and long sessions.

## Review discipline

- Preserve the current React, Tauri, Rust, Go, PostgreSQL, WebRTC, Coturn and Caddy architecture unless measurements justify a scoped change.
- Keep the host visibly in control of sharing. Do not add hidden operation, default autostart, shell execution, UAC bypass, credential capture or post-session capture.
- Keep `VERIFIED`, `AUTOMATED`, `IMPLEMENTED`, `UNVERIFIED`, and `UNSUPPORTED` evidence labels distinct.
- Preserve Apache-2.0 for project-authored code. Continue checking asset provenance and third-party obligations before redistributing artifacts.
- Do not publish a Release or claim public network support from local builds or synthetic tests.
