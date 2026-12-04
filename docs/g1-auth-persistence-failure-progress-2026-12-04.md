# G1 Credential Persistence Failure — 2026-12-04

## Finding

The service-switch flow clears the saved Windows Credential Manager entry before saving a new server address. `useStoredAuth.setAuth(..., requirePersistedStorageSuccess=true)` previously called `setAuthState(null)` before awaiting the native deletion. If deletion failed, `signOut` restored only `authRef.current`, leaving React state as logged out while the old credentials and server URL remained.

A production-preview smoke also showed that if `localStorage.setItem("remoteassist.serverURL", ...)` failed after credentials had already been removed, the previous URL remained but the user was signed out. This is a realistic partial-failure path when browser storage becomes unavailable during switching.

## Change

For operations requiring durable credential cleanup, `useStoredAuth` now waits for the serialized credential operation to succeed before committing the new React auth state. A failure leaves the current UI auth state unchanged, allowing the caller to abort the service switch without showing a guest state. Ordinary sign-in/sign-out retains its existing optimistic UI behavior.

The ordering invariant is isolated in `src/authPersistence.ts`. Tests verify that successful persistence precedes state commit and failed persistence never invokes the commit callback.

The server switch now first writes the candidate URL to a unique, disposable localStorage probe key and removes it. A probe failure aborts before session teardown and credential deletion. Probe cleanup failure has a distinct error. After the probe, native session/input cleanup and durable auth deletion still precede the actual URL commit. If the final URL write fails after auth deletion, the dialog explains that the user must sign in again. Credential Manager and localStorage cannot form a single atomic transaction, so the late-failure message reports which operation already committed.

Task `G1-AUTH-02` adds a Windows-only Rust test that injects a native `ERROR_ACCESS_DENIED` result through the stored-auth deletion wrapper. The wrapper and test share the same error-mapping path. The test uses a random test target and a closure, so it never calls `CredDeleteW` or accesses the production credential target.

## Verification

- `npm test`: 185 passed, 0 failed.
- `npm run build`: passed.
- `npm run licenses:check`: passed, 557 components.
- `cargo +stable test --locked`: 35 passed, 1 desktop-only test ignored.
- `cargo +stable fmt --all -- --check`: passed.
- `git diff --check`: passed.
- A guest production-preview storage-failure smoke denied writes to the temporary server URL probe key. The dialog stated that the URL was unchanged, retained the old URL and left no probe key in storage. Coordinator unit tests confirm session teardown and auth deletion are not called after probe failure.
- `serverSwitch` tests confirm the probe runs before session teardown and credential removal, and that a late address-save failure does not reload silently.
- GitHub Actions run `47266829314` for commit `6ccbd75` passed all 8 jobs, including the Windows installer and isolated Compose jobs.

The injected Rust test verifies the stored-auth deletion wrapper's target forwarding and error mapping. It does not invoke the Windows Credential Manager. The current test environment has no installed packaged Tauri client, and real Credential Manager failure behavior remains UNVERIFIED.

## Commit

Task `G1-AUTH-02` source and test are recorded in commit `4619fb6c34a9c655555ff617cc8e279b50f2146c`.
