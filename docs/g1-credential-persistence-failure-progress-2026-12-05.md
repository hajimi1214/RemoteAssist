# G1 Windows credential persistence failures — 2026-12-05

## Task record

`G1-AUTH-05` makes saved-login persistence failures visible and retryable while preserving the strict server-switch commit rule.

## Finding

Ordinary Windows credential writes and deletes were caught by the storage queue, then reported as success. Signing out could leave an undeleted credential without a visible warning. Legacy `localStorage` credentials were also removed before the replacement credential had been written.

## Change

- Credential writes and deletes now report failure in the workspace and offer a retry action.
- An ordinary sign-out still clears the in-memory session when credential deletion fails. The notice explains that the saved login may return after restart.
- A server switch still commits neither the cleared auth state nor the new URL when credential cleanup fails.
- Legacy credentials are removed after the Windows credential write succeeds. A failed migration keeps the old value available for the current session and a later retry.
- A retry repeats the last queued persistence action. Credential operations remain serialized after failures.
- Sign-out click handling consumes asynchronous failures instead of leaving an unhandled rejection.

## Verification

- `npm test`: 194 passed.
- `npm run build`: passed.
- `git diff --check`: passed.
- Node tests use injected persistence callbacks for write and delete failures, retry success, migration ordering, preserved legacy values, and queue ordering. They do not use Credential Manager.
- No Docker runtime, `.100`, or `.101` was accessed.

The rendered Tauri warning state and real Windows Credential Manager failure behavior remain UNVERIFIED. GitHub Actions run `47495040213` passed all 8 jobs.

## Commit

Commit `b8c91ac` was pushed to `codex/g1-lan-self-hosting-continuation`. GitHub Actions run `47495040213` completed successfully with all 8 jobs, including Windows tests, installer packaging, isolated Compose, and deployment validation.
