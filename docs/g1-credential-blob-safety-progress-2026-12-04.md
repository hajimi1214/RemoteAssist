# G1 Windows credential blob safety — 2026-12-04

## Task record

`G1-AUTH-03` validates Windows Credential Manager blob pointer/length metadata before decoding stored authentication state.

## Finding

The Windows `CredReadW` success path passed `CredentialBlob` and `CredentialBlobSize` directly to `std::slice::from_raw_parts`. Rust requires a non-NULL, aligned pointer even for a zero-length slice. A malformed or empty native credential with a NULL blob pointer could therefore reach undefined behavior.

## Change

Stored authentication blobs are now decoded through a helper that rejects NULL pointers, zero-length values, lengths over 5,000 bytes, and invalid UTF-8 before constructing a slice. The write-side size limit uses the same constant. Valid UTF-8 values retain the existing decoding behavior.

## Verification

- `cargo +stable test --locked`: 37 passed, 1 desktop-only visible-desktop test ignored.
- `cargo +stable fmt --all -- --check`: passed.
- `git diff --check`: passed.
- Tests exercise pointer/length combinations directly. They do not invoke or modify Windows Credential Manager entries.
- No production credentials, `.100`, or `.101` were accessed.

GitHub Actions run `47352031905` for commit `b3e7f96` passed all 8 jobs, including Windows Rust tests and installer packaging. Actual Credential Manager behavior and packaged Tauri IPC failure injection remain UNVERIFIED.

## Commit

Source and tests are recorded in commit `d8f05bfe14548b4485d664d86e3791dd3146498e`.
