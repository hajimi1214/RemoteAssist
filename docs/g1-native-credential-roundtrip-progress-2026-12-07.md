# G1 Native Windows Credential Round Trip — 2026-12-07

Task: `G1-AUTH-NATIVE-ROUNDTRIP-01`

Status: **AUTOMATED — local Windows native API checks, independent source review and hosted CI; G1 remains IN PROGRESS**

Source revision: `b1288b12c3b7d6a395bab17c41faa5d41dc913d1`, pushed normally to the continuation branch. This source commit changes only [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs).

Reviewed and independently tested `lib.rs` SHA256: `081886609FC41CE9D4A6D51CB23664AF9AABDCBD4F686E2F54969B0EB8AE18BD`.

Hosted CI: [run `47765576896`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47765576896) completed successfully for this exact source revision, with **8/8 jobs passing**. The coordinating agent matched the full source SHA and all eight final job conclusions in the public Actions HTML. A later documentation commit is separate from the tested source. Installer job success does not establish installed-app or packaged WebView acceptance.

## Quick start: repeat the native checks

Use Windows with the repository's Rust/Tauri build dependencies and stable toolchain already installed. From the repository root:

```powershell
Set-Location .\src-tauri
cargo +stable test --locked stored_auth_native -- --test-threads=1
cargo +stable test --locked stored_auth_native -- --test-threads=1
cargo +stable test --locked
cargo +stable fmt --all -- --check
cargo +stable check --locked
```

Each targeted run must report **2 passed, 0 failed, 0 ignored**. The full Windows suite at this source reports **40 passed, 0 failed, 1 ignored**. The existing ignored test is `desktop_capture::tests::primary_display_capture_smoke`; this task does not enable its desktop/environment opt-in. A native store error fails these tests rather than turning the result into a skip. The tests are Windows-only, so a non-Windows run that selects zero tests does not provide this evidence.

The commands above create and remove only synthetic entries under a dedicated test prefix. They do not launch the app or require a service account, server, remote peer, credential enumeration or security-setting change.

## Behavior covered by the native tests

| Operation | Required observation |
|---|---|
| Acquire a test target | Generate `com.remoteassist.test.native-roundtrip.` plus `Uuid::new_v4()`, reject the production target, then successfully read and assert absence before constructing the cleanup guard. An existing or unreadable entry cannot acquire deletion ownership. |
| Write and read | Call the production private helpers, which invoke actual `CredWriteW` and `CredReadW`; compare a short opaque synthetic UTF-8 value containing Unicode without printing the blob. |
| Replace and read | Write another short synthetic value to the same owned test target and read back that replacement. |
| Reject oversize input | A 5,001-byte write returns `stored_auth_too_large` before the native write; the prior value is still readable and unchanged. The shared limit remains 5,000 bytes. |
| Delete and repeat | Actual `CredDeleteW` succeeds; a later read returns `None`, and repeating deletion succeeds. |
| Clean up during unwind | A separate owned test entry is written, `catch_unwind` catches a deliberate panic, and a later native read confirms `None` after the guard drops. |

The tests `stored_auth_native_round_trip_uses_an_isolated_target` and `stored_auth_native_test_guard_cleans_up_during_unwind` use actual Windows Credential APIs. They do not mock native storage. Their values are opaque strings, so this is no evidence for the frontend's JSON serialization, saved-auth schema or complete sign-in restoration.

Normal deletion and post-unwind absence are asserted. The guard's Drop deletion is best effort; abort, forced kill, process termination or power loss may prevent it from running. This report does not claim crash-proof cleanup or stronger zeroization than the pre-existing post-write buffer fill.

## Internal contract and review scope

| Boundary | Contract at the tested source |
|---|---|
| Existing Tauri commands | `read_stored_auth()`, `write_stored_auth(auth_state: String)` and `delete_stored_auth()` retain their signatures and always use `AUTH_CREDENTIAL_TARGET` (`com.remoteassist.desktop.auth`) in production. |
| Private Windows helpers | `read_stored_auth_for_target`, `write_stored_auth_for_target` and `delete_stored_auth_for_target` accept an internal target for reuse by tests. They are `cfg(windows)`, have no command attributes and are absent from Tauri IPC registration. No HTTP or IPC interface is added. |
| Native read/write/delete handling | Existing native-result normalization, missing/invalid blob handling, UTF-8 and byte-limit checks, buffer lifetime, `CredFree`, persistence settings and post-write buffer fill remain in place. |
| Test ownership and privacy | Test targets use fresh UUIDs and are confirmed absent before ownership begins. Tests do not enumerate credentials or access the production entry. Blob comparisons are boolean assertions, which omit blob contents from assertion failures. |
| Application and system scope | This task does not change input/capture authorization, system security settings, app startup behavior or remote-control flows. No app launch, screen capture or remote-control session was performed for this evidence. |

The independent reviewer inspected the uncommitted `lib.rs` diff against baseline `2d9b78fe6540d1c160c873fdafab9ed8cea2a8f0`, adjacent credential helpers, constants, existing tests and IPC registration. The reviewed SHA256 above matches the source now committed as `b1288b12c3b7d6a395bab17c41faa5d41dc913d1`. The review found no blocking, advisory or style findings. Its static review did not independently run cargo commands; the runtime evidence below comes from a separate test engineer.

## Local evidence

Environment: Microsoft Windows 11 Home Chinese, version `10.0.26300`, build `26300`; `rustc 1.100.1 (20ddd0171 2026-11-25)`; `cargo 1.100.1 (3acc79c0c 2026-11-05)`.

Independent runtime reruns completed on 2026-12-07 from 14:30:20 to 14:30:28, Asia/Shanghai. The test engineer recorded the same `lib.rs` SHA256 before and after, with no source edits.

| Check | Result | Evidence owner and scope |
|---|---|---|
| `cargo +stable test --locked stored_auth_native -- --test-threads=1`, first run | **PASS — 2 passed, 0 failed, 0 ignored; exit 0** | Independent test engineer; actual Windows APIs, isolated targets. |
| Same targeted command, second run | **PASS — 2 passed, 0 failed, 0 ignored; exit 0** | Independent repeat with newly generated targets. |
| `cargo +stable test --locked` | **PASS — 40 passed, 0 failed, 1 existing ignored; exit 0** | Independent test engineer; existing desktop-capture smoke remains ignored. |
| `cargo +stable fmt --all -- --check` | **PASS — exit 0** | Independently repeated by the test engineer. |
| `cargo +stable check --locked` | **PASS — developer-side check** | Run in `src-tauri`; recorded `Finished dev profile [unoptimized + debuginfo]` in 1m 40s. The independent test engineer did not rerun this command. |
| Independent source review | **PASS — no blocking, advisory or style findings** | Static diff and adjacent-boundary review; no test or credential-store access by the reviewer. |

Uncommitted local evidence is retained under ignored `.local/`: `native-credential-independent-tests.json`, `native-credential-independent-tests.log`, `native-credential-independent-review.md`, developer-side `native-credential-check.log`, and `native-credential-ci-result.json`. The committed report summarizes their commands, outcomes, environment, source identity and limits; those local files are not part of the published source.

## Hosted source CI

Run `47765576896` completed successfully for source `b1288b12c3b7d6a395bab17c41faa5d41dc913d1`. The coordinating agent checked the final public Actions result on 2026-12-07 at 14:51:42, Asia/Shanghai.

| Job | Job ID | Result |
|---|---|---|
| Frontend | `146449859606` | **PASS** |
| Server | `146449859610` | **PASS** |
| Component inventory | `146449858951` | **PASS** |
| Rust audit | `146449859486` | **PASS** |
| Desktop Windows | `146449859356` | **PASS** |
| Windows installer | `146449859252` | **PASS** |
| Compose | `146449859161` | **PASS** |
| Deployment validation | `146449859142` | **PASS** |

The workflow in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs the full Rust suite in Desktop Windows; the new native tests have no `ignore` attribute. The two targeted reruns and their exact counts above are independent local evidence. Hosted job success is recorded separately and does not establish packaged sign-in, logout/restart, server switching or a physical two-PC session.

## Remaining acceptance

| Gate | Status and limit |
|---|---|
| Native Windows API round trip on isolated synthetic targets | **AUTOMATED — local Windows PASS; hosted source CI 8/8 jobs PASS.** |
| Packaged WebView sign-in persistence and saved-login recovery | **NOT VERIFIED.** Opaque native test strings do not establish frontend JSON serialization, Tauri IPC or packaged login restoration. |
| Packaged WebView logout followed by restart | **NOT VERIFIED.** Native delete/absence/idempotence does not establish the installed app's logout flow or its response to actual store failure. |
| Packaged WebView server switching and auth cleanup | **NOT VERIFIED.** Existing race evidence uses mocked IPC/service responses; this task does not exercise native teardown and persisted-auth cleanup in an installed app. |
| Native access denied and actual store failures | **NOT VERIFIED by this native round trip.** Existing result-mapping and injected-callback tests remain separate evidence; no system-security change or actual access-denied/store failure was induced. |
| Independent physical Windows pair and public-network acceptance | **NOT VERIFIED.** Second-PC installation, peer CA trust, same-account/code authorization, media/input/recovery, direct P2P, public TURN and deployment gates remain open. |

G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**. See the [acceptance checklist](acceptance-checklist.md), [verification matrix](verification-matrix.md), [known limitations](known-limitations.md), and [two-Windows runbook](lan-two-pc-runbook.md). The [auth-race report](g1-auth-clear-switch-race-progress-2026-12-06.md) and [effective-address report](g1-client-effective-url-progress-2026-12-07.md) retain their original mocked/browser scope and hosted CI evidence.

## This update

- Add self-contained local native API evidence tied to the pushed source hash and distinguish independent reruns from the developer-side compile check.
- Record the exact source CI run and all eight successful final job conclusions after completion was confirmed.
- Split native API evidence from packaged login recovery, logout/restart and service-switch acceptance without changing the physical Windows, public-network or stage gates.
