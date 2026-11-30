# GitHub Publication Readiness

Status checked 2026-11-30 against the public GitHub repository and the current development branch.

## Repository and source

- Repository: [hajimi1214/RemoteAssist](https://github.com/hajimi1214/RemoteAssist)
- GitHub visibility: public
- Default branch: `main`
- Publication PR: [#1](https://github.com/hajimi1214/RemoteAssist/pull/1), merged after all seven PR checks passed
- Download-path PR: [#2](https://github.com/hajimi1214/RemoteAssist/pull/2), merged after all seven PR checks passed
- Post-merge main CI: all seven checks passed
- Current application version: `0.15.1-alpha`
- Project-authored code license: Apache-2.0 in the root [`LICENSE`](../LICENSE)
- Private vulnerability reporting: enabled at [GitHub Security Advisories](https://github.com/hajimi1214/RemoteAssist/security/advisories/new)
- Community entry points: [GitHub Discussions](https://github.com/hajimi1214/RemoteAssist/discussions), public bug/feature forms, Pull Requests and the support guide
- Formal GitHub Releases: none published

The project license applies to RemoteAssist-authored code. Third-party dependencies and runtime components remain under their recorded licenses. Review [`LICENSES.md`](../LICENSES.md) before redistributing source bundles, installers or container images.

## New-user route

1. Check [Releases](https://github.com/hajimi1214/RemoteAssist/releases). No formal binary release is published yet.
2. A temporary [Windows x64 test installer](https://github.com/hajimi1214/RemoteAssist/actions/runs/46360018706) and SHA-256 manifest are available through 2026-12-14. The installer is unsigned and uses a placeholder service address that must be changed in Settings before use.
3. Build a client from source using the English or Chinese README.
4. Deploy an HTTPS signaling endpoint and, when required by the network path, your own TURN service. The project does not operate a public signaling or media-relay service.
5. Configure both clients to use the same HTTPS service and sign in.

The current CI installer is 2,439,263 bytes with SHA-256 `d9e35e62772af289a62280796880060d932ae6fb6c2bb163444aa6c52613b7b4`. Its downloaded ZIP checksum was independently verified. Authenticode status is `NotSigned`. The artifact contains `LICENSE`, `LICENSES.md`, the third-party inventory and the MPL-2.0 text.

## Automated checks

PR CI covers frontend tests/build, Go tests with the race detector, `go vet`, module verification and Go vulnerability analysis, Rust format/check/tests, Cargo advisory scanning, third-party inventory consistency, Compose validation, and Windows x64 installer packaging with a checksum.

## Remaining before a supported binary release

- Inspect the final Windows installer and Android package for every required third-party license and notice. The current inventory and MPL target crosswalk identify obligations, but the packaged notice bundle has not been verified.
- Publish a configured Windows installer with its checksum and explicit unsigned status. Do not use the CI package's placeholder service address as a user release.
- Complete the G1 self-hosting and public deployment evidence. Compose database recovery, public TLS, real TURN relay, and current two-PC media/input behavior remain subject to their documented verification status.
- Keep performance, platform, and feature claims aligned with [`verification-matrix.md`](verification-matrix.md) and [`known-limitations.md`](known-limitations.md).

No GitHub Release is created automatically by CI.
