# Third-Party Notices and License Inventory

RemoteAssist-authored project code is licensed under Apache-2.0. See the root [`LICENSE`](LICENSE) file. This project license does not replace, relicense, or supersede any third-party component license. Each third-party component remains under its own recorded terms.

## Dependency inventory

[`docs/third-party-components.csv`](docs/third-party-components.csv) lists the resolved npm, Cargo, and Go modules in the checked lockfiles, plus the container images, GitHub Actions, Android Gradle distribution, and Windows WebView2 runtime referenced by the current build and deployment configuration.

The current linux/amd64 image snapshots are in [`docs/container-image-sbom/`](docs/container-image-sbom/README.md), with Caddy-module, Go-toolchain/vendored, Coturn package/CPE/copyright-text, and PostgreSQL component crosswalks that record license evidence and scope.

The [`Cargo target/license scope`](docs/cargo-target-license-scope.csv) crosswalk distinguishes Windows and Android runtime dependencies from build-only crates and optional target alternatives. A copy of the Mozilla Public License 2.0 text used by the runtime crates is at [`docs/third-party-licenses/MPL-2.0.txt`](docs/third-party-licenses/MPL-2.0.txt). The copy normalizes one trailing space in the official text, and both the original and LF-normalized SHA-256 values are recorded in the crosswalk.

Regenerate it with `npm run licenses:generate` after changing dependencies or build components. Run `npm run licenses:check` to verify it matches the current manifests and lockfiles. CI runs the drift check.

The PostgreSQL driver is a local replacement of `github.com/lib/pq v1.10.9`, with the `remoteassist-bounded-cancel-1` patch. The complete upstream module snapshot and its MIT notice are preserved in [`server/third_party/libpq/`](server/third_party/libpq/). RemoteAssist's added cancellation hook and hermetic test file are Apache-2.0; the patched component is therefore listed as `MIT AND Apache-2.0`. The nested module declares Go 1.21 because its local hook uses `context.AfterFunc`. Its immutable upstream identity, per-file byte hashes, declared changes, exact patch diff, and update/removal procedure are recorded in [`server/third_party/libpq-provenance/`](server/third_party/libpq-provenance/README.md). `npm run licenses:check` verifies that source as well as the CSV, and rejects unreviewed Go replacements. `go mod verify` alone does not authenticate local replacements.

The inventory is generated from `package-lock.json`, `cargo metadata --locked`, `go list -m all`, the pinned LAN certificate helper requirements, and the container image references. SPDX license expressions come from package metadata or the upstream module license. `MIXED` container-image entries identify images whose operating-system and application packages have separate licenses. Generate an image SBOM for each release before publishing binaries or redistributable images.

The npm lockfile currently resolves 88 packages, Cargo resolves 446 third-party crates, and the Go module graph resolves 7 third-party modules. Re-run the inventory after dependency or build-image changes. Review new, missing, changed, or dual-licensed entries before distribution.

The optional LAN certificate helper uses the pinned Python packages in [`scripts/requirements-lan-cert.txt`](scripts/requirements-lan-cert.txt). Python is a local tool for LAN test certificate generation and is not bundled with the Windows client or signaling service.

## License observations

- npm package metadata declares a license for all 88 resolved packages.
- Cargo package metadata declares SPDX license expressions for all 446 third-party crates. The graph includes MPL-2.0 crates and `r-efi` expressions that offer LGPL-2.1-or-later alongside permissive alternatives. Check the exact selected license obligations and source redistribution duties when defining a binary distribution process.
- The Go application uses the standard library and seven external modules. Upstream module licenses are identified in the CSV. The locally included lib/pq snapshot retains its full MIT license at `server/third_party/libpq/LICENSE.md`; preserve that notice together with the Apache-2.0 license for local additions when redistributing the patched driver. The earlier archive audit did not retain standalone top-level license files for the other modules, so preserve their upstream attribution/source references in release notices.
- `LICENSES.md` is not a substitute for the full license text of dependencies. Preserve notices and license texts required by each component when redistributing installers, Android packages, or container images.
- The bundled PNG and ICO are each a 16×16 RGBA solid-color image, present in Git history since the initial MVP commit `4c4b175` dated 2026-06-07. The project owner confirmed on 2026-11-28 that they generated both images. No third-party artwork is visible in the pixel data.
- No external web font, downloaded image library, copied remote-desktop implementation, proprietary codec SDK, or third-party UI source was found in the reviewed frontend/native source and build manifests. This is a source review, not a forensic scan of every generated Android/Windows build artifact.

## Build and runtime components

- Gradle Wrapper uses Gradle 9.6.1 and pins the distribution SHA-256 in `src-tauri/gen/android/gradle/wrapper/gradle-wrapper.properties`.
- The Windows client relies on the Microsoft WebView2 Evergreen Runtime installed on the user's system. This repository does not bundle that runtime.
- GitHub Actions are pinned to immutable commit SHAs in the workflow. Review those pins deliberately when updating action versions.
- The Go/Alpine build and runtime images and the PostgreSQL/Coturn/Caddy services are pinned by multi-platform OCI index digest in `server/Dockerfile` and `deploy/docker-compose.yml`. On 2026-11-28, all five references matched their current registry index digests. Their package licenses vary. The component CSV reads the pinned image references from those build files, and the SPDX snapshots cover linux/amd64 only.

## Upstream license references

- Gorilla WebSocket: <https://github.com/gorilla/websocket/blob/main/LICENSE>
- lib/pq: [`server/third_party/libpq/LICENSE.md`](server/third_party/libpq/LICENSE.md), identical to the v1.10.9 module archive; upstream commit `2a217b94f5ccd3de31aec4152a541b9ff64bed05`
- Go crypto, net, sys, term, and text modules: <https://go.googlesource.com/crypto/+/master/LICENSE>, <https://go.googlesource.com/net/+/master/LICENSE>, <https://go.googlesource.com/sys/+/master/LICENSE>, <https://go.googlesource.com/term/+/master/LICENSE>, <https://go.googlesource.com/text/+/master/LICENSE>
- Rust crate license expressions: crates.io package metadata and `cargo metadata --locked`
- npm package license expressions: resolved `package.json` metadata recorded in `package-lock.json`
