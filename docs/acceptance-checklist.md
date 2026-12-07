# Acceptance Checklist

Status snapshot: 2026-12-06, G1 continuation branch. `AUTOMATED` means tests or a synthetic/local integration cover the behavior; it does not prove operation between independent physical computers. `VERIFIED` applies only to the stated runtime and scope. See the [verification matrix](verification-matrix.md) for detailed evidence and limits.

## Stage status

| Stage | Status | Evidence |
|---|---|---|
| G0 — source audit and open-source foundations | **PASS — accepted** | [Current-source review](g0-current-source-review-2026-11-30.md) |
| G1 — trusted LAN use and self-hosting | **IN PROGRESS** | Deployment, database recovery and client hardening have automated and limited single-host evidence. The physical two-Windows gate and public-network evidence below remain open. See [roadmap](../PLANS.md) and [G1 progress](g1-progress-2026-11-30.md). |
| G2 — end-to-end performance measurement and optimization | **NOT STARTED** | G1 has not passed its acceptance gate; see the [roadmap](../PLANS.md). |

## Evidence available

| Area | Status | Evidence and scope |
|---|---|---|
| Frontend, Go signaling and native regression suites; production frontend build | **AUTOMATED** | Current-source test coverage and its limits are summarized in the [verification matrix](verification-matrix.md). A successful build or test suite is not physical-device acceptance. |
| Saved authentication and server-switch race handling | **AUTOMATED** | Frontend tests pass 216/216, the production build passes, and mocked production-preview scenarios cover stale refresh, strict credential-delete failure, and new login during pending teardown/logout/deletion. Windows Credential Manager and packaged WebView behavior remain unverified. See the [auth race report](g1-auth-clear-switch-race-progress-2026-12-06.md). |
| Compose and running-container database configuration for maintenance | **AUTOMATED** | Synthetic Compose rendering and Docker CLI mocks check both current effective settings and the database-related startup environment of running PostgreSQL/signaling containers. Drift fails before maintenance side effects; later PostgreSQL commands use the inspected container ID. The original 48 × 4 configuration rejection matrix and new backup/restore drift cases pass locally. GitHub Actions run `47654134585` passed all eight jobs for the exact source commit; no real Docker/database operation or stale-container scenario was run, and the initialized volume's actual roles/data are not verified. Active-database restore still requires signaling to stay stopped throughout the operation. See the [Compose render report](g1-maintenance-effective-config-progress-2026-12-06.md) and [runtime drift report](g1-postgres-container-drift-progress-2026-12-06.md). |
| Isolated self-host Compose startup, migrations, role separation, database backup/restore and recovery | **VERIFIED, isolated test environments** | Disposable local Compose and hosted CI evidence cover service health, API persistence, a dedicated recovery database and simulated existing-volume role upgrade. No operator-owned production database was used. See the [role-separation report](g1-postgres-role-separation-progress-2026-12-02.md), [archive report](g1-postgres-archive-hardening-progress-2026-12-03.md), and [verification matrix](verification-matrix.md). |
| LAN HTTPS and installed Windows client on the test host | **VERIFIED, one host only** | Local Schannel validation, sign-in and device registration were observed on the test host. This does not verify a peer PC, media/input or a peer-selected network route. See [G1 progress](g1-progress-2026-11-30.md) and [LAN HTTPS progress](g1-lan-https-progress.md). |
| Session identity revalidation and PostgreSQL lock-wait cleanup | **AUTOMATED** | Cooperative-store, loopback-socket and isolated PostgreSQL table-lock regressions are covered by tests and hosted CI. Established-connection network-blackhole timing and native cleanup remain unverified. See the [revalidation report](g1-session-revalidation-deadline-progress-2026-12-06.md) and [PostgreSQL fault-test report](g1-postgres-revalidation-fault-progress-2026-12-06.md). |
| Real signaling process SIGTERM handling | **AUTOMATED** | Hosted Linux CI runs an isolated real-main subprocess with synthetic accounts, loopback sockets and in-memory identity storage. Both ready peers receive WebSocket close code `1001`, and the process exits successfully. This does not satisfy deployed restart, native/UI recovery or the physical two-Windows gate. See the [SIGTERM report](g1-signaling-sigterm-progress-2026-12-06.md). |
| Real signaling process rejects an occupied listener | **AUTOMATED, Linux server job** | An isolated real-main child fails with exit code `1` and fixed log markers while a parent holds its loopback port. Server job `146360869352` passed for source `08c5197b3199c2ba46b7503bc8a1a7f801fa00d6`; full run `47737498640` completed successfully with all eight jobs passing. This is one startup-failure path and does not satisfy deployment or physical-device gates. See the [bind-failure report](g1-signaling-bind-failure-progress-2026-12-06.md). |

## Acceptance still required

| Gate | Status | Evidence or next step |
|---|---|---|
| Install and launch the current Windows client on a second Windows 10/11 PC | **NOT VERIFIED** | Follow the [two-Windows LAN runbook](lan-two-pc-runbook.md); record the exact build and checksum. |
| Peer-side CA trust and HTTPS/WSS reachability; two-PC authorization, video, mouse/keyboard, disconnect and recovery | **NOT VERIFIED** | Complete both same-account and one-time-code flows in the [runbook](lan-two-pc-runbook.md), and record results against the [verification matrix](verification-matrix.md). |
| Selected direct P2P route and public TURN relay on an external network | **NOT VERIFIED** | The client has automated route-label coverage, but public P2P/TURN operation needs operator-controlled external infrastructure. See [known limitations](known-limitations.md) and [public deployment guide](public-server-deployment.md). |
| Public self-host deployment, public DNS/TLS and firewall reachability | **NOT VERIFIED** | These require an operator-controlled deployment and network. See the [public deployment guide](public-server-deployment.md). |
| Real Windows Credential Manager and packaged WebView auth recovery | **NOT VERIFIED** | The recent race regressions use mocked storage/IPC; see the [auth race report](g1-auth-clear-switch-race-progress-2026-12-06.md). |

Do not mark G1 complete or begin G2 until its documented gates are accepted. Do not infer real-device or public-network results from automated tests, local single-host checks, or isolated Compose runs.
