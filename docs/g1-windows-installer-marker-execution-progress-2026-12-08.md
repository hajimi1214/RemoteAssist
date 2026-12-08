# G1 Frozen Windows Installer Marker Execution — 2026-12-08

Status: **VERIFIED — NSIS marker patch execution for the identified frozen artifact only.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Evidence

The frozen build is bound to source commit `4e022c5df0f1e833c154c121d5a9903266cfb3c7` and source tree `9be4d95eb74129969d239357a7f80ccfb4065394`. Its retained build record reports exit code `0` and a clean working tree. The SHA-256 of the recorded `build.log` is `412a9f759951aeacf501790a2016a9816fe9426632ed13a514251787e7201fc2`.

That log records the bundler message `Patching ... remoteassist.exe with bundle type information: nsis`. The output installer and portable executable are bound to the same frozen build record and are identified in the [bounded payload inspection](g1-windows-installer-payload-progress-2026-12-08.md).

The separate static inspection bound its inputs to the same source commit and installer hash. Its 47 checks passed. A complete comparison of the installer-extracted executable with the portable executable found the three-byte marker change from `UNK` to `NSS`, with no other byte differences. This matches the NSIS marker behavior in the inspected official `tauri-bundler 2.10.6` source.

Together, the build log, frozen output hashes, extracted payload and complete byte comparison verify that the marker patch ran for this frozen artifact.

## Limits

This evidence does not identify the exact source used to build the npm package's native Tauri CLI binary. It does not establish a reproducible build or prove that every build uses the same bundler source. It also does not verify installation, application startup, WebView behavior, credentials or authentication.

Packaged R1a/R1b/R2/R3, two-PC LAN use, public deployment and public P2P/TURN remain **NOT VERIFIED**. No installer or product application was executed for this evidence.
