# G1 Controlled Windows Build Repeat — 2026-12-08

Status: **PASS — bounded same-host build comparison. Bit-for-bit reproducibility remains NOT VERIFIED.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Build inputs and procedure

Two Windows x64 release builds used frozen source commit `4e022c5df0f1e833c154c121d5a9903266cfb3c7` (tree `9be4d95eb74129969d239357a7f80ccfb4065394`) from the same clean checkout and npm installation. Each build used a separate Cargo target directory. The working tree was clean after both runs.

The host reported Windows build `26300.9974` (26H2), with Node `24.14.1`, npm `11.11.0`, Rust/Cargo `1.100.1`, MSVC `19.51.36246`, NSIS `3.13`, and 7-Zip `26.06`. The locked Tauri CLI package was `2.12.6`; `npm audit signatures` succeeded with 27 verified registry signatures and 16 verified provenance attestations. The native CLI module SHA-256 was `E994A12E77784D89DC7C2089E6FBEF0B0BCCDDD4CE93BCD56980B61DF49832C7`.

After initializing the x64 MSVC environment with `VsDevCmd.bat -arch=x64 -host_arch=x64`, each run invoked `npm run tauri:build`. The recorded build environment set `VITE_SIGNALING_URL=https://repro.invalid`, `VITE_LAN_TEST=false`, `RUSTUP_TOOLCHAIN=stable`, and `CARGO_BUILD_JOBS=1`; `RUSTFLAGS`, `SOURCE_DATE_EPOCH`, `CARGO_INCREMENTAL`, and the listed Cargo release overrides were unset. The `package-windows` wrapper was not used because its expected output paths do not support the external `CARGO_TARGET_DIR` used to isolate these builds.

## Results

| Run | Cargo target | Build exit | Portable EXE | NSIS installer |
|---|---|---:|---|---|
| 1 | `cargo-target` | `0` | 10,684,928 bytes; SHA-256 `3308DA9D94C0A7DD0FA110E7FC1B9347E34F73AEF1D88AFE0C3CA3DA65B0D80B` | 2,458,761 bytes; SHA-256 `511668A2FC0D004ACB7FD624F72F39FA07B2B2E0D31587FCC17D9114C9F8D164` |
| 2 | `cargo-target-run2` | `0` | 10,684,928 bytes; SHA-256 `0E3AEDAA9FED4962B1D4754A22D0D3945749068B851529D10543E4D095CDB8A0` | 2,457,877 bytes; SHA-256 `8776266D2361202533F0A1DE1C716C59CA61F7F238F40C667606EE93D2D61F05` |

Both build logs show Tauri's NSIS bundle marker patch message and successful installer creation. Neither portable executable nor installer is Authenticode-signed.

The portable executables have different raw SHA-256 hashes. A full byte comparison found 24 differing bytes, all within the PE COFF timestamp, debug-directory timestamps, and CodeView PDB GUID. Zeroing only those fields for comparison produced the same SHA-256 for each file: `59B020DCFCFF29EF88563281ED794761A99C55D7A0970AE5C0272D3CFD11850F`. This is a diagnostic normalization, not a bit-for-bit match or a modified deliverable.

Each installer was extracted with 7-Zip. Its embedded executable has the same length as the corresponding portable executable and differs at exactly three bytes at offset `8,090,176`, where the marker changes from `UNK` to `NSS`. Comparing the two extracted payloads after normalizing the PE timestamp/GUID fields yields the same SHA-256: `EDBA02E7BEB46179DA4AF1BC7B27EBB740A59CF7E05DC906F80046181710B36E`.

The installer files themselves have different lengths and raw hashes. This controlled repeat does not establish installer reproducibility, and the retained comparison did not isolate every cause of those package-level differences.

## Scope and limits

This establishes two successful builds from one frozen source revision, on one Windows host, with two separate Cargo target directories and one shared npm installation. It does not demonstrate independent-machine reproducibility. Only the listed environment settings were captured; all possible host-global build inputs were not excluded. The official CLI package evidence applies to this controlled build; the exact native CLI input for the earlier frozen installer remains **NOT VERIFIED**. See the [CLI provenance report](g1-tauri-cli-provenance-progress-2026-12-08.md).

These outputs were built with the placeholder signaling URL `https://repro.invalid` and were not installed or launched. No physical-device testing was performed. Packaged WebView or authentication behavior, two-PC LAN use, public deployment, P2P, and TURN remain **NOT VERIFIED**.

Detailed logs, artifact manifests, extraction results, comparison scripts, and JSON summaries are retained locally at `D:\AI\RemoteAssistEvidence\g1-controlled-build-4e022c5-20261208`; that evidence directory is not part of the repository. The build logs are `build-run1.log` (SHA-256 `55F13B9C2389ED9C1270F502A44431DF7341818B18BE87399F167953A823F4EA`) and `build-run2.log` (SHA-256 `DC852F35E5595B3448AC30AA0E6EE5CEB89F2AFEB72753B2188D1FD4053FA2A0`).
