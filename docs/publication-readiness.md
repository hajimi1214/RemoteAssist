# GitHub Publication Readiness

Status checked 2026-11-30 against the public GitHub repository and the current development branch.

## Repository and source

- Repository: [hajimi1214/RemoteAssist](https://github.com/hajimi1214/RemoteAssist)
- GitHub visibility: public
- Default branch: `main`
- Development branch: `codex/g1-lan-self-hosting`
- Current application version: `0.15.1-alpha`
- Project-authored code license: Apache-2.0 in the root [`LICENSE`](../LICENSE)
- Private vulnerability reporting: enabled at [GitHub Security Advisories](https://github.com/hajimi1214/RemoteAssist/security/advisories/new)
- Community entry points: [GitHub Discussions](https://github.com/hajimi1214/RemoteAssist/discussions), public bug/feature forms, Pull Requests and the support guide

The project license applies to RemoteAssist-authored code. Third-party dependencies and runtime components remain under their recorded licenses. Review [`LICENSES.md`](../LICENSES.md) before redistributing source bundles, installers or container images.

## New-user route

1. Check [Releases](https://github.com/hajimi1214/RemoteAssist/releases). No official binary release is published yet.
2. Until an installer is published, build a Windows x64 client from source using the English or Chinese README. Pull-request CI also creates an unsigned test installer with a SHA-256 manifest. Its artifact is retained for 14 days and uses a placeholder service address that must be changed before use.
3. Deploy an HTTPS signaling endpoint and, when required by the network path, your own TURN service. The project does not operate a public signaling or media-relay service.
4. Configure both clients to use the same HTTPS service and sign in.

## Automated checks

PR CI covers frontend tests/build, Go tests with the race detector, `go vet`, module verification and Go vulnerability analysis, Rust format/check/tests, Cargo advisory scanning, third-party inventory consistency, Compose validation, and Windows x64 installer packaging with a checksum.

## Remaining before a supported binary release

- Run and review the first public Pull Request workflow. Local lint/build success does not substitute for GitHub-hosted CI.
- Inspect the final Windows installer and Android package for every required third-party license and notice. The current inventory and MPL target crosswalk identify obligations, but the packaged notice bundle has not been verified.
- Publish a configured Windows installer with its checksum and explicit unsigned status. Do not use the CI package's placeholder service address as a user release.
- Complete the G1 self-hosting and public deployment evidence. Compose database recovery, public TLS, real TURN relay, and current two-PC media/input behavior remain subject to their documented verification status.
- Keep performance, platform, and feature claims aligned with [`verification-matrix.md`](verification-matrix.md) and [`known-limitations.md`](known-limitations.md).

No GitHub Release is created automatically by CI.
