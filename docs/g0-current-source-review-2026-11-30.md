# G0 Current-Source Review

Audit date: 2026-11-30

## Scope and source revision

This review refreshes the G0 evidence against the latest public source and updates the earlier [`G0 open-source audit`](g0-open-source-audit.md). The earlier report remains a historical record and is not replaced.

- Repository: `hajimi1214/RemoteAssist`, public GitHub repository.
- Application version: `0.15.1-alpha`.
- Latest `main` at review: `25b13dfcc88081a384bc42bd61f5fa50d3a025fa`, confirmed by fetch and the advertised `HEAD`/`main` refs.
- Checkout at task entry: `codex/publication-final-status` at `54d8e09b5b6217bcf8d5c0f02a60f8b319b06b9f`, clean. It was one documentation commit ahead of `origin/main`; the difference touched only `STATUS.md` and `docs/publication-readiness.md`.
- Review branch: `codex/g0-current-source-review`, based on the latest `origin/main` commit.

The outer backup directory also contains untracked historical bundles and a deployment environment backup. They were left untouched. The application repository itself had a clean working tree at task entry.

The review covered the existing source, security and verification reports, React/TypeScript client, Tauri/Rust Windows layer, Go service, PostgreSQL migrations, WebRTC, deployment files, dependency inventory, GitHub workflow and distribution notes. The current refresh made documentation changes only. It is not a penetration test, legal opinion, or physical-device acceptance.

## Feature and verification status

The detailed [`verification matrix`](verification-matrix.md) remains the source of evidence. This review confirmed the following boundaries.

| Area | Status | Evidence boundary |
|---|---|---|
| React workflows, preferences, input queues, telemetry and URL validation | AUTOMATED | Frontend tests and production build pass. |
| Go authentication, device ownership, session lifecycle, signaling and TURN credential issuance | AUTOMATED | Go package tests, `go vet`, and module checksum verification pass. The service uses in-memory active-session state. |
| PostgreSQL migrations | VERIFIED, local database | Historical local PostgreSQL 18.2 checks passed. A current production or Compose database deployment is not established. |
| Windows primary-display DXGI capture | VERIFIED, limited historical sample | A visible-host smoke captured frames. The current automation runner cannot access the interactive desktop, so no new capture or installed-client result is claimed. |
| Dirty-region processing and SDR/HDR conversion | AUTOMATED | Unit coverage exists. Natural-game dirty-region behavior and real HDR output remain unverified. |
| WebRTC video path and selected codec | IMPLEMENTED | The client uses browser canvas capture and WebRTC. Physical codec selection and sustained encode/decode behavior remain unverified. |
| Native Windows input authorization and release | AUTOMATED | Authorization, expiry, queue and release tests pass. A physical two-PC input test remains unverified. |
| Direct P2P and TURN route selection | AUTOMATED | Route-selection tests exist. Public-network P2P and Coturn relay operation remain unverified. |
| Windows installer build and checksum | AUTOMATED, build only | CI has produced a recorded unsigned installer artifact and checksum. An independent installation and launch on another PC remain unverified. |
| Docker Compose configuration | AUTOMATED | Current Compose rendering passes. Docker Engine-backed service and recovery behavior were not verified in this refresh. |
| System audio | UNSUPPORTED | No system-audio capture, audio track, playback, mute, or A/V synchronization path is implemented. |
| Multi-monitor selection and resolution management | UNSUPPORTED | Current capture targets the primary display and has no display-selection or resolution-management feature. |
| Secondary-display, rotation and HDR fidelity | UNVERIFIED | The source review does not establish behavior for secondary displays, rotated displays, or real HDR output. |
| Android controller | IMPLEMENTED | An Android build path exists. Current physical-device behavior remains unverified. |
| Linux and macOS desktop clients | UNVERIFIED | The repository does not establish a supported desktop release for either platform. |

## Security and operational review

The reviewed code and existing tests cover account/device ownership, authenticated WebSocket setup, one-time assistance authorization, short-lived TURN credentials, bounded input messages and rates, and native session-lease checks. The host remains visible and can stop sharing. The reviewed implementation does not add remote shell, arbitrary command execution, hidden capture, default autostart, UAC bypass, credential capture, or post-session recording. These findings are limited to source review and the recorded tests.

One additional operational finding was confirmed in the current source. `GET /healthz` always returns `{"status":"ok"}` in `server/internal/httpapi/server.go`. The signaling service health check in `deploy/docker-compose.yml` calls that endpoint. It does not test PostgreSQL connectivity, so Compose may continue to report the signaling container healthy when the database is unavailable. Track a database readiness check as P2 deployment debt.

Active session state is process-local. A signaling process restart interrupts sessions, and the current design is single-instance. This is documented and remains appropriate to disclose until a deliberate persistence or coordination design exists.

The desktop and Android CSP permits configured HTTPS/WSS endpoints by scheme rather than by hostname. URL validation, server origin checks, and system certificate verification reduce the reachable scope. This is a recorded residual risk, not a hostname allowlist or penetration-test result.

No P0/P1 source-code security finding was established by this review. The review is not a penetration test. Public deployment, second-PC installation, physical control, and real TURN operation remain unverified.

## License and open-source foundation

RemoteAssist-authored code uses the root Apache-2.0 license. The earlier report records the Apache-2.0 and MIT evaluation and the reason Apache-2.0 was selected. The project license does not change third-party terms. The owner confirmed that the bundled icons were self-generated.

`npm run licenses:check` passed and reported **557 components**. The inventory covers 88 npm packages, 446 Cargo crates, 7 Go modules, 5 container references, 5 GitHub Actions, Gradle, the optional Python certificate helper and its packages, and the Windows WebView2 runtime. Cargo target review distinguishes the Windows and Android runtime paths, including MPL-2.0 obligations.

The license coverage is substantial but not complete for every redistributable artifact:

- The current CI workflow builds an unsigned Windows x64 installer, creates `SHA256SUMS.txt`, and uploads the installer with `LICENSE`, `LICENSES.md`, the component CSV, and MPL-2.0 text in a temporary artifact retained for 14 days. The service URL is a placeholder, and CI does not create a GitHub Release.
- Those notice files are siblings in the artifact ZIP. They are not embedded in the NSIS installer. The full set of required notice and source-material obligations has not been verified against the packaged binaries.
- Five upstream container image SBOM snapshots cover linux/amd64. The project-built signaling image was not scanned because Docker Engine was unavailable for that review. Fourteen Coturn Debian package license mappings remain unresolved, and non-amd64 image contents are not covered.
- A current formal, configured binary release has not been published. The CI package is unsigned and expires.

The earlier G0 report's installer-artifact gap is therefore partially resolved by the later CI job. Its statement that CI produced no installer/checksum predates that job. The remaining issue is complete, verified distribution notices and a release-ready configured package.

## Current checks

Local verification environment: Windows amd64, Node 24.14.1, Go 1.26.4, Cargo 1.97.1, and Docker Compose 5.1.3.

| Check | Result |
|---|---|
| `npm test` | PASS, 128/128 |
| `npm run build` | PASS |
| `npm audit --audit-level=high` | PASS, 0 vulnerabilities reported |
| `npm run licenses:check` | PASS, 557 entries |
| `go test ./...` | PASS across server packages |
| `go vet ./...` | PASS |
| `go mod verify` | PASS |
| `cargo fmt --all -- --check` | PASS |
| `cargo test --locked` | PASS, 25 passed and one visible-desktop smoke ignored |
| `docker compose --env-file deploy/.env.example -f deploy/docker-compose.yml config --quiet` | PASS |

The Go race detector was not rerun in this environment because CGO is disabled and no C compiler is available. The earlier 2026-11-28 report records a passing race run with Go 1.26.11 and LLVM-MinGW. The live GitHub Actions API query in this refresh was blocked by the anonymous API rate limit, so the prior documented remote-run result was not independently refreshed.

## Updated technical debt and release risks

1. **P1 — Real user acceptance remains incomplete.** Independent second-PC installation, a real two-PC video/input session, public P2P and TURN paths, and input-to-display latency remain unverified. Do not describe those as verified capabilities.
2. **P2 — Signaling health is not database readiness.** `/healthz` reports success without checking PostgreSQL, and Compose uses it for the service health check.
3. **P2 — Third-party distribution notices need a release-time verification pass.** CI supplies a temporary ZIP with inventory and MPL text, while the NSIS payload contains no embedded notice files. The complete required notice/source set has not been verified.
4. **P2 — Container license coverage is incomplete.** The signaling image and non-amd64 images lack SBOM review, and 14 Coturn package mappings remain unresolved.
5. **P2 — No formal configured Windows release exists.** The available CI artifact is temporary, unsigned, and configured with a placeholder endpoint.
6. **P2 — Media and platform claims remain bounded.** Hardware encoder selection, sustained performance, audio, multi-monitor use, Linux/macOS desktop support, and physical Android behavior have not been accepted.

The project-level license and private vulnerability-reporting channel are present. The reproducible dependency inventory passes. No license file was created or changed by this refresh.

## G0 disposition

The earlier G0 acceptance on 2026-11-28 remains historical. The owner formally accepted this current-source refresh on 2026-11-30 at commit `d856c3237e9ecd17357d3137dbdb79f1a85d906b` on `codex/g0-current-source-review`. G1 then resumed on `codex/g1-lan-self-hosting-continuation`, based on the accepted G0 source and merged with the prior G1 branch. No G1 implementation was part of this report's G0 review scope.
