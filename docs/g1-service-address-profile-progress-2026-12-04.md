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

GitHub Actions run `47280336252` for the follow-up source revision `19efbb3` completed successfully with all 8 jobs, including frontend, Windows Rust tests, installer, Compose, and deployment validation. Two-PC LAN installation, trusted peer certificate, video, input, disconnect, and recovery acceptance remain open G1 gates.

## Commit

Source, tests, and evidence are recorded in commit `dbc784e6d1fb1b9a6f45235537e7329498f9b0c7`.

## Follow-up — unconfigured Settings state

`G1-ADDR-02` fixes the production settings crash for an unset or legacy-invalid service address.

A local production-preview check found that opening Settings before configuring a service called `SignalingClient.serviceURL()` without handling its expected `signaling_service_not_configured` error. The settings component now falls back to the raw saved address for display. An empty saved value shows `尚未配置`, and a legacy invalid saved address remains visible and is classified as invalid. This does not change request behavior, which continues to reject attempts to use an unset or invalid endpoint.

The rebuilt production preview opened Settings and the connection-service section in both the empty and legacy-invalid address states. It rejected `http://localhost:8080` in the server dialog, and did not save the submitted value or contact a signaling service. The browser emitted a 404 for the default `/favicon.ico`; the settings view itself rendered without an application exception. `npm test` passed 188/188, `npm run build` passed, and `git diff --check` passed. Source and evidence are recorded in commit `606df7f`. GitHub Actions run `47325224788` for commit `fbf1d49` passed all 8 jobs, including frontend, Rust, Windows installer, Compose and deployment validation.
