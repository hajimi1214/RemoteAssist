# G1 service address profile alignment — 2026-12-04

## Task record

`G1-ADDR-01` aligns service-address profile labels, address submission, signaling URL validation, and build-mode guidance.

## Finding

The service settings classified every loopback HTTP address as a local development service. The server-address normalizer only accepted HTTPS and private-IPv4 HTTP in an explicit LAN test build. Production settings could therefore display a usable local profile for an address that submission rejected.

## Change

Loopback detection is shared with the build-aware URL policy. Development builds accept HTTP only for loopback hosts. Production builds require HTTPS, with private-IPv4 HTTP remaining available only in an explicit LAN test build. The profile, submission, and signaling URL checks use the same development exception. Tests exercise both development and production behavior, including rejection of non-loopback HTTP. The service settings help and local-profile description now explain the active policy.

## Verification

- `npm test` passed 188 tests.
- `npm run build` passed.
- `git diff --check` passed.
- No live service, LAN peer, or user credential was accessed.

Hosted CI for this source change remains pending. Two-PC LAN installation, trusted peer certificate, video, input, disconnect, and recovery acceptance remain open G1 gates.

## Commit

Source, tests, and evidence are recorded in commit `dbc784e6d1fb1b9a6f45235537e7329498f9b0c7`.
