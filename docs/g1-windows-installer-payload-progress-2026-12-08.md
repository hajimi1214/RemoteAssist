# G1 Windows Installer Payload Inspection — 2026-12-08

Status: **PASS — bounded static rerun only. G1 remains IN PROGRESS; G2 remains NOT STARTED.**

Package source: `4e022c5df0f1e833c154c121d5a9903266cfb3c7`. Later documentation-only commits do not change this package's source identity.

## Scope

Match the exact source and artifact hashes below before using the [packaged authentication runbook](packaged-auth-acceptance-runbook.md). This supplement concerns static installer inventory and embedded-executable comparison. The runbook remains the procedure for a clean Windows guest, interactive installation and real application restarts.

R1a/R1b/R2/R3 remain **NOT VERIFIED**. R1b requires the real application to remain closed beyond the known access-token TTL; with the default 15-minute TTL, wait at least **17 minutes** after closing. Static inspection does not satisfy that wait or any authentication case.

## Artifact reference

| Artifact | Bytes | SHA256 |
|---|---:|---|
| Installer `RemoteAssist_0.15.1-alpha_x64-setup.exe` | 2,443,646 | `80f1b132a771e28148894ae4b2eb9d2f92b3787f5a1136a8f5ccaf0d8ec9242d` |
| Portable `remoteassist.exe` | 10,628,096 | `0efa80bfd332b416a28a7bb21bd00f79712c0cd0963d6a69f28d7472814ff9b5` |
| Installer's extracted `remoteassist.exe` | 10,628,096 | `9cb7026a7604090eeb27636994a5e94f62ccbb2d04d8a3808a3999cf63f3e69b` |

The candidate version is `0.15.1-alpha`. The two product executables are AMD64/PE32+. The installer's outer executable is an i386 NSIS bootstrap; its machine type does not describe the embedded product executable.

The verified 7-Zip 26.06 listing reports **Type `Nsis`, SubType `NSIS-3 Unicode`, Method `LZMA:23`**, with eight entries. The earlier system-`tar` listing exited `1` because it did not recognize this NSIS input; that tool limitation was followed by successful static extraction with the verified 7-Zip tool. Neither listing nor extraction executed the installer or a product executable.

The rerun checked member paths before streaming only the unique root-level `remoteassist.exe`; the installer and portable hashes matched their frozen records. An initial Windows PowerShell 5.1 signature query could not load its security module and remains a separate tool-host **NOT VERIFIED** attempt. The same static `Get-AuthenticodeSignature` query then succeeded with existing local PowerShell 7.7 and reported **NotSigned** for all three artifacts; no host configuration was changed.

## Embedded-executable comparison

The independent complete byte comparison found one contiguous three-byte difference at file offset `8036968`, inside `.rdata`. All other file bytes are equal:

| Input | Bytes at the changed run | Marker string at offset `8036944` |
|---|---|---|
| Portable | `55 4e 4b` (`UNK`) | `__TAURI_BUNDLE_TYPE_VAR_UNK` |
| Extracted installer payload | `4e 53 53` (`NSS`) | `__TAURI_BUNDLE_TYPE_VAR_NSS` |

The two product executables have identical 1,024-byte PE header regions and six-section tables. Five section raw hashes match; `.rdata` differs only at the marker run above. Both FileVersion and ProductVersion are `0.15.1-alpha`.

The [Cargo lock](../src-tauri/Cargo.lock) selects `tauri-utils 2.10.4`. Read-only inspection of that version's `src/platform.rs`, byte-matched to its cached crate archive, establishes that the runtime initializes this marker to `UNK` and interprets `NSS` as `BundleType::Nsis`. The observed difference is **consistent with the locked runtime interpretation**.

The marker patch implementation is **VERIFIED in the official [tauri-bundler 2.10.6](https://crates.io/crates/tauri-bundler/2.10.6) source**. The 409,241-byte release crate has SHA256 `ccf5e264c7c6afc4008255ae5c0de6cf2aa79bc24e19c81526421e14192bac39`, matching the crates.io version checksum. In the crate's `src/bundle.rs:40–42,58–60,90–98`, `kmp::index_of` locates `__TAURI_BUNDLE_TYPE_VAR_UNK`, then the returned token-sized range is overwritten with `__TAURI_BUNDLE_TYPE_VAR_NSS` for NSIS and the executable is written back. The call is conditional on `binary_patching`; it defaults to `true` (`src/bundle/settings.rs:871–872`) and can be disabled. Errors returned by `patch_binary` are logged as warnings and do not abort bundling (`src/bundle.rs:155–165`); this does not cover its initial read, which uses `expect` (`src/bundle.rs:90`). The NSIS path passes the main executable to the installer template (`src/bundle/windows/nsis/mod.rs:511–514`), which includes it with `File "${MAINBINARYSRCPATH}"` (`src/bundle/windows/nsis/installer.nsi:54,693`). The observed marker difference is **consistent with this versioned implementation and the locked runtime interpretation**.

The frozen build's exact bundler source provenance and execution of this patch remain **NOT VERIFIED**. The npm lock's `@tauri-apps/cli 2.12.6` selection and the native CLI's `tauri-bundler/2.10.6` string are compatible with the inspected version, but do not establish that the native binding was built from this crate or that the frozen build executed this patch path. The source verification does not identify the process that caused the observed byte difference.

## Verification boundary

The historical **25/25 PASS** preparation inspection remains a separate dated result. This supplement does not rerun or enlarge that count, rewrite its frozen evidence, or convert static preparation into runtime acceptance.

No installer, portable executable, extracted product executable or uninstaller was executed for this supplement. Guest installation, application startup, WebView behavior, native credentials, R1a/R1b/R2/R3, two-PC operation, P2P/TURN and public deployment remain **NOT VERIFIED** by this evidence. No Release was published.
