# G1 Device Identity and LAN Packaging Hardening — 2026-12-03

## Scope

This follow-up closes three locally actionable G1 gaps found during the continuation audit: ordinary Windows packaging could inherit the LAN debug opt-in, certificate-generation tests were absent from CI, and the two-PC runbook could remove pre-existing firewall rules with matching names. A separate device-registration review found that denied browser storage could prevent local-device registration entirely.

## Changes

- `scripts/package-windows.ps1` sets `VITE_LAN_TEST=false` while building a normal Release package and restores the caller's process value in `finally`. `scripts/test-package-windows-env.ps1` verifies inherited `true` and unset states, including the failing build path. The installer CI step deliberately injects `VITE_LAN_TEST=true` to exercise the normal package entry point under that inherited environment.
- Windows `deployment-validation` installs Python 3.12.10 and the exact versions in `scripts/requirements-lan-cert.txt`, then runs `scripts/test_lan_test_cert.py`. Its four tests cover RFC1918 input, certificate identity and signatures, private-key ACL, CRL and validity metadata, refusal to overwrite existing trust material, and atomic publication cleanup.
- The firewall instructions in `docs/lan-two-pc-runbook.md` track only names created during the current test session. Cleanup removes only those recorded names.
- Device identity resolution preserves a valid existing localStorage value and coordinates it with a native Tauri app-local fingerprint file. The native command imports the existing UUID when it first creates that file. It writes to a unique temporary file and publishes via an atomic hard link, so concurrent launches use one complete identity. Existing persisted identity wins. Symlinks and corrupt files are rejected without replacement. When browser storage fails, the app uses this persistent native value. If no durable identity can be obtained, device registration stops and the UI displays an error instead of registering an ephemeral ID.

## Verification

- `npm test`: 168 passed, 0 failed.
- `npm run build`: passed.
- `cargo test --locked`: 34 passed, 0 failed, 1 desktop-only test ignored.
- `cargo fmt --all -- --check`: passed.
- `npm run licenses:check`: passed after refreshing the component inventory for the now-direct `uuid` dependency. The inventory continues to record `uuid` as `Apache-2.0 OR MIT`.
- `scripts/test-package-windows-env.ps1`: both environment cases passed locally.
- `scripts/test_lan_test_cert.py`: 4 tests passed locally.
- Actionlint v1.7.7 and `git diff --check`: passed.
- GitHub Actions run `47109916875` for commit `727c8d0`: all 8 jobs passed, including the Windows installer built with inherited `VITE_LAN_TEST=true`, certificate-generator tests, and isolated Compose validation.

## Remaining acceptance

This work does not establish second-PC CA trust, two-PC video/input, public deployment, or real P2P/TURN media routing. The user previously declined tests against `.100` and `.101`, and neither address was accessed. A retained local Compose harness still awaits Docker Engine recovery so its project labels can be checked before cleanup.

## 2026-12-04 pure-browser storage follow-up

Pure browser builds now fall back to IndexedDB when localStorage cannot provide a stable identity. One read-write transaction loads the existing value or imports a valid browser candidate, and concurrent tabs converge on the committed value. If even reading localStorage throws, IndexedDB checks its durable record and creates a UUID inside the transaction only when no existing ID is present. The app waits for transaction completion before registering the device. An IndexedDB open, write, or transaction failure stops registration rather than returning an unpersisted fingerprint. Tauri builds continue to use the native app-local fingerprint file.

The frontend suite passes 178/178 and `npm run build` passes. Unit tests cover IndexedDB reuse, import, creation, concurrent calls including empty-store races, storage-read failure, unavailable/open failure, missing candidates, and quota failure. GitHub Actions run `47247023075` for commit `2a88f24` passed all 8 jobs, including the lazy-generation and concurrent empty-store follow-up.

## 2026-12-04 production frontend service-setting smoke

A local `vite preview` session on `127.0.0.1` exercised the guest service-address dialog. Saving `https://assist.example.invalid` reloaded the page and preserved the address. The UI classified it as a public HTTPS service. HTTP and an HTTPS address with a path were rejected without changing the stored value. When `Storage.prototype.setItem` was injected to fail for `remoteassist.serverURL`, the dialog displayed its save error, retained the previous address and stayed open. No account was used, and the `.invalid` origin was never contacted. This validates the production frontend settings path, not the packaged Tauri runtime or native credential deletion path.

## 2026-12-04 browser device-registration integration smoke

A second production-preview smoke intercepted requests to a reserved `.invalid` signaling origin with an explicit mock account/device API. It denied both localStorage operations for `remoteassist.deviceFingerprint`. Login and `/me` succeeded through the mock; the App created a UUID through IndexedDB, sent one `/devices/register` request, stored the same fingerprint in IndexedDB, received a successful heartbeat, and rendered the local device online. A second run made `indexedDB.open` throw. Login still completed, the App showed the stable-identity persistence error, and the mock confirmed that `/devices/register` was never called. No real account, signaling service or remote origin was contacted.
