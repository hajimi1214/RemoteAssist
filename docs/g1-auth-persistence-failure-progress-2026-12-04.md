# G1 Credential Persistence Failure — 2026-12-04

## Finding

The service-switch flow clears the saved Windows Credential Manager entry before saving a new server address. `useStoredAuth.setAuth(..., requirePersistedStorageSuccess=true)` previously called `setAuthState(null)` before awaiting the native deletion. If deletion failed, `signOut` restored only `authRef.current`, leaving React state as logged out while the old credentials and server URL remained.

## Change

For operations requiring durable credential cleanup, `useStoredAuth` now waits for the serialized credential operation to succeed before committing the new React auth state. A failure leaves the current UI auth state unchanged, allowing the caller to abort the service switch without showing a guest state. Ordinary sign-in/sign-out retains its existing optimistic UI behavior.

The ordering invariant is isolated in `src/authPersistence.ts`. Tests verify that successful persistence precedes state commit and failed persistence never invokes the commit callback.

## Verification

- `npm test`: 180 passed, 0 failed.
- `npm run build`: passed.
- `npm run licenses:check`: passed, 557 components.
- `git diff --check`: passed.

The current test environment has no installed packaged Tauri client, and native Credential Manager failure was not injected in a running application. The added regression covers the state-commit invariant, while hosted CI will verify the frontend and Windows build paths.
