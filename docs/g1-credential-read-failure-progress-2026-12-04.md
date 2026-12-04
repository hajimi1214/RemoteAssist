# G1 Windows credential read failure handling — 2026-12-04

## Task record

`G1-AUTH-04` distinguishes an absent remembered credential from failures reading the Windows Credential Manager.

## Finding

`CredReadW` failures were all mapped to `Ok(None)`, so access-denied or other native errors looked identical to a user with no saved sign-in. The React hook swallowed restoration failures, leaving no visible explanation if native retrieval, legacy migration, or saved-state parsing failed.

## Change

Only Win32 `ERROR_NOT_FOUND` maps to an absent credential. Other native failures return `credential_store_read_failed`. A successful native call with a NULL output pointer fails as malformed data. The app shows a generic saved-login recovery message in the guest workspace, keeps explicit login available, and clears that message after a successful login-state update.

## Verification

- Windows Rust mapping tests cover successful reads, missing credentials, and `ERROR_ACCESS_DENIED`.
- `cargo +stable test --locked`: 38 passed, 1 desktop-only visible-desktop test ignored.
- `cargo +stable fmt --all -- --check`: passed.
- `npm test`: 188 passed.
- `npm run build`: passed.
- `git diff --check`: passed.
- Tests inject Win32 result values and do not access actual credentials.

The actual Credential Manager outage and packaged Tauri/WebView behavior remain UNVERIFIED. No production credential, `.100`, or `.101` was accessed.

## Commit

Pending local commit.
