# G1 serde_json Security Patch — 2026-12-07

Task: `G1-SEC-SERDE-JSON-01`

Status: **PASS — local advisory scan, Rust regression checks, independent review, exact-source hosted CI and Windows package preparation. G1 remains IN PROGRESS; G2 remains NOT STARTED.**

Source revision: `c26bf178be9f83119389496ec0ee6f3128a65398`, pushed normally to the continuation branch. The source commit changes only [`src-tauri/Cargo.lock`](../src-tauri/Cargo.lock) and the generated [`docs/third-party-components.csv`](third-party-components.csv).

## Quick start: repeat the patch checks

Use Windows with the repository's Rust/Tauri build dependencies, stable toolchain, Node.js and the existing isolated `cargo-audit 0.23.0` binary available. From the repository root:

```powershell
& .\.local\audit-tools\cargo-audit-0.23.0\bin\cargo-audit.exe audit --file src-tauri/Cargo.lock
cargo +stable fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo +stable check --locked --manifest-path src-tauri/Cargo.toml
cargo +stable test --locked --manifest-path src-tauri/Cargo.toml
npm run licenses:check
git diff --check
```

The audit binary is a local tool, not a tracked repository dependency. CI installs the same version before running `cargo audit --file src-tauri/Cargo.lock`. Advisory results depend on the database revision; retain that revision and do not substitute an earlier successful scan for a fresh one. These commands do not install or launch the packaged application. The existing desktop-capture smoke remains ignored.

## What changed and why

Two previously unobserved documentation-build CI runs failed their Rust audit while the remaining seven jobs succeeded:

| Source | CI run | Result |
|---|---|---|
| `e23753b4407a11fe7acab599cdd134117d4e73a6` | `47787058386` | **FAILURE**, 11m55s; only `rust-audit` failed. |
| `ee9b79e4da02e7c71a5af7c7ace6f9600eb6860a` | `47787999867` | **FAILURE**, 7m23s; only `rust-audit` failed. |

The public job pages show successful installation of `cargo-audit 0.23.0`, followed by an audit exit code of 1. Their detailed logs were not read. An independent debugger reproduced the failure locally with the same audit-tool version and identified the locked `serde_json 1.0.154` as the affected package.

The official RustSec entries were reported on **December 6, 2026**, and issued on **December 7, 2026**:

| Advisory | Upstream issue | Patched version |
|---|---|---|
| [RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649.html) | Deserializing `RawValue` from an untrusted `Map` can skip JSON validation. | `>=1.0.157` |
| [RUSTSEC-2026-0650](https://rustsec.org/advisories/RUSTSEC-2026-0650.html) | Crafted `Value` input can bypass the normal nesting-depth limit and overflow the stack. | `>=1.0.157` |

This establishes that the locked dependency matched the advisories. It does not establish exploitation or a project-specific reachable attack path.

The fix uses the existing `serde_json = "1.0"` manifest constraint:

```powershell
cargo update -p serde_json --precise 1.0.157 --manifest-path src-tauri/Cargo.toml
npm run licenses:generate
```

The lockfile changes only the package version and checksum; the generated component inventory changes only that package's version. No other dependency, manifest constraint, advisory-ignore rule, CI audit threshold, application code or production security setting changed.

## Local evidence and remaining warnings

The local before/after scan uses `cargo-audit 0.23.0` with **1,626 advisories**, database revision `c3bc49d6e15567a54597cb9be2abb292001b7f6e`.

| Check | Result and scope |
|---|---|
| Before patch | **FAIL**, exit 1; the two named `serde_json` vulnerability advisories. |
| After patch | **PASS**, exit 0; zero vulnerability advisories and four default-allowed warnings. An independent reviewer repeated the scan and obtained zero vulnerabilities. |
| Rust fmt and `check --locked` | **PASS**. |
| Rust `test --locked` | **PASS — 40 passed, 0 failed, 1 ignored**; the existing `primary_display_capture_smoke` remains ignored. |
| Component inventory | **PASS — 557 entries**; independently repeated. |
| Independent review | **PASS — no findings**; the version checksum matches crates.io and the patch version was not yanked at review time. |
| `git diff --check` | **PASS**. |

The scan retains these warnings without adding ignores or changing their handling:

| Package | Category | Advisory |
|---|---|---|
| `chrono 0.4.45` | Unmaintained | `RUSTSEC-2026-0543` |
| `proc-macro-error 1.0.4` | Unmaintained | `RUSTSEC-2024-0370` |
| `glib 0.18.5` | Unsound | `RUSTSEC-2024-0429` |
| `pin-project-lite 0.2.17` | Yanked version | No RustSec ID in this finding. |

Zero vulnerability advisories does not mean zero security or maintenance concerns. This task does not newly assess those warnings or all dependency behavior.

## Exact-source hosted CI

[Run `47791346946`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47791346946) completed **SUCCESS** in **8m28s** for source `c26bf178be9f83119389496ec0ee6f3128a65398`. The coordinating agent matched the full SHA and all eight public job conclusions on 2026-12-07 at 17:44:06, Asia/Shanghai.

| Job | Job ID | Result |
|---|---|---|
| Frontend | `146534074693` | **PASS** |
| Server | `146534075284` | **PASS** |
| Component inventory | `146534075138` | **PASS** |
| Rust audit | `146534075149` | **PASS** |
| Desktop Windows | `146534075361` | **PASS** |
| Windows installer | `146534075225` | **PASS** |
| Compose | `146534075290` | **PASS** |
| Deployment validation | `146534075377` | **PASS** |

Detailed raw job logs were not read. Hosted job success is separate from the local scan's exact advisory counts/database revision and the local Rust test counts. This source CI built an installer; it did not run an installed application or packaged authentication. Later documentation or startup-probe commits are separate source revisions and are not covered by this run.

## Rebuilt local Windows package

The [normal Windows packaging script](../scripts/package-windows.ps1) completed with exit 0 from source `c26bf178be9f83119389496ec0ee6f3128a65398`, without `-SignalingUrl`, on 2026-12-07 from 17:35:37 to 17:38:29, Asia/Shanghai (172.57 seconds). The worktree was clean at build start; the source SHA and lockfile hash stayed unchanged. Only the independent startup-probe script and CI wiring changed concurrently. Those test-only edits were not application-source changes.

Lockfile SHA256 before and after: `AD4CD91E5EA922B4B1A5B61F710BBBCCE2E0C892A7978F679A85C3FFE695DDFF`.

| Artifact | Bytes | SHA256 | Authenticode |
|---|---|---|---|
| `src-tauri/target/release/bundle/nsis/RemoteAssist_0.15.1-alpha_x64-setup.exe` | 2,444,448 | `ff6643ad2e425ea94fa8735fe85efcf2f26bf5c4f9aa6f47c62d02692fbc1ed3` | **NotSigned** |
| `src-tauri/target/release/remoteassist.exe` | 10,628,096 | `8bf2700d7375470b7f7fdecb2d05d0f360c265ebd1af53d33474166a72693643` | **NotSigned** |

The installer `.sha256` sidecar was regenerated and read back as lowercase SHA256, two spaces, the exact installer filename and a newline. A documentation-side recheck independently matched both artifacts' sizes, hashes and unsigned status. The artifacts, sidecar and build log remain ignored by Git.

This supersedes the earlier local `69f2e752c13bef2c7d6ccc62f455d3b33cc5c20e` package-preparation record for current patched acceptance. The application version remains `0.15.1-alpha`, so use the source SHA and checksum to distinguish the builds. The build did not pass `-SignalingUrl`; configure the controlled service through the guest UI. Neither artifact was installed or launched during this packaging check, and R1/R2/R3 remain **NOT VERIFIED**.

## Interface and acceptance scope

No HTTP endpoint, WebSocket message, Tauri IPC command, credential target, input/capture authorization boundary or deployment contract is added or changed. There is no new request/response interface to integrate.

The local regression suite includes its existing isolated native credential tests; it is not a packaged authentication run. Installation, real WebView sign-in persistence/recovery, logout/restart, service switching, physical two-Windows media/input and public P2P/TURN remain **NOT VERIFIED** under their existing gates. See the [packaged-auth runbook](packaged-auth-acceptance-runbook.md), [acceptance checklist](acceptance-checklist.md) and [known limitations](known-limitations.md).

Ignored local evidence includes `g1-rust-audit-2026-12-07.*`, `g1-serde-json-patch-results.json`, `g1-serde-json-patch-audit.json`, the fmt/check/test and inventory logs, `g1-serde-json-independent-audit.json`, and the exact-SHA CI observation record. These local files are not part of the published source.

## This change

- Patch source: `c26bf178be9f83119389496ec0ee6f3128a65398`.
- Changed source artifacts: the Rust lockfile and generated component inventory only.
- Documentation records the upstream advisories, local before/after results, retained warnings and unchanged G1 gates.
- Rebuilt local package: **PASS — build/hash/signature preparation only**, not installed-app acceptance.
- Exact-source CI run `47791346946`: **PASS — 8/8 jobs**, 8m28s; detailed raw logs were not read.
