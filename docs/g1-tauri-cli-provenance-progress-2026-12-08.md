# G1 Tauri CLI Package Provenance — 2026-12-08

Status: **The official Tauri CLI 2.12.6 Windows x64 npm package provenance is verified for the package and current local installation. The exact native CLI input used by the historical frozen installer build, and reproducibility of that build, remain NOT VERIFIED.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Package and source evidence

The frozen application source commit `4e022c5df0f1e833c154c121d5a9903266cfb3c7` locks `@tauri-apps/cli-win32-x64-msvc` at version `2.12.6`. Its integrity entry is `sha512-ion7Chbj21ROxMRpjQ7G8rz5sIOaI7IoBQum1oq5sl1V5zGWyc/oYnCrQhVqO2TxK/lBDWxt648BzLi02SY3Xg==` in the [package lock](../package-lock.json#L614-L617). The current checkout selects the same package version and integrity.

The [official npm package metadata](https://registry.npmjs.org/%40tauri-apps%2fcli-win32-x64-msvc/2.12.6) reports that integrity value. The [npm provenance attestation](https://registry.npmjs.org/-/npm/v1/attestations/%40tauri-apps%2fcli-win32-x64-msvc%402.12.6) identifies `tauri-apps/tauri` source commit `9319e539f34237035cb4693bed9246660bc0a926`, workflow `.github/workflows/publish-cli-js.yml`, and publisher run `44306051801`. At that source commit, the workflow includes target `x86_64-pc-windows-msvc`; its [`Cargo.lock`](https://github.com/tauri-apps/tauri/blob/9319e539f34237035cb4693bed9246660bc0a926/Cargo.lock) pins `tauri-bundler` `2.10.6`, consistent with the bundler version inspected for the frozen artifact. This evidence applies to the stated CLI package version.

## Local package verification

On the current Windows checkout, `npm audit signatures` (npm `11.11.0`) verified registry signatures for 27 packages and provenance attestations for 16 packages; the JSON result had no `invalid` or `missing` entries. The official 2.12.6 package tarball's SHA-512 matched the lock-file integrity. The package's `cli.win32-x64-msvc.node` SHA-256 was `E994A12E77784D89DC7C2089E6FBEF0B0BCCDDD4CE93BCD56980B61DF49832C7`, identical to the file in this checkout's `node_modules`.

These checks authenticate the official package and the current installed file against the lock and npm attestation. They do not identify the dependency file used during the historical frozen build. Its retained build log records the build and NSIS patch result but not the native CLI `.node` hash or a dependency archive; see the [frozen marker execution report](g1-windows-installer-marker-execution-progress-2026-12-08.md).

## Remaining provenance and reproduction work

The historical frozen build's exact native CLI input remains **NOT VERIFIED**. Reproducibility also remains **NOT VERIFIED**: a package signature and source attestation do not show that independently repeated application builds produce identical artifacts. A controlled follow-up can use a fresh checkout at the frozen source commit, run `npm ci` and `npm audit signatures`, record the installed native `.node` hash and resulting build hashes, and compare a second independent build. This can establish a new controlled build's inputs; it cannot retroactively prove the historical build's input without its dependency hash or archive.

This evidence does not verify Windows guest installation or authentication, packaged WebView behavior, two-PC LAN use, public deployment, P2P or TURN. Those G1 gates remain **NOT VERIFIED**.

## Related exact-source CI record

The redirect integration-test change was pushed as commit `b4627aca76ac4bf8e8267b89f7ed9c176d7bbef9`. GitHub Actions run [#47994234313](https://github.com/hajimi1214/RemoteAssist/actions/runs/47994234313), workflow `ci.yml` on `push`, reports this full SHA and completed successfully with **8/8 jobs**. This validates that source revision's CI suite; it does not establish the historical frozen build's CLI input.
