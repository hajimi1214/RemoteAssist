# G1 invalid saved-auth state handling — 2026-12-05

## Task record

`G1-AUTH-06` hardens startup recovery when the native credential exists but cannot be parsed or validated.

## Finding

A malformed or structurally invalid Windows credential prevented startup from checking the legacy localStorage credential, but it also left that older token on disk. Startup read failures that arrived after an explicit login began could overwrite the newer recovery state. A new credential operation could also leave a previous operation's warning visible while its own result was pending.

## Change

- A non-null native credential remains authoritative. Invalid native JSON or required fields do not fall back to localStorage.
- Invalid native data produces the recovery message and queues removal of any legacy auth copy. Failed cleanup uses the visible retryable persistence issue already present in the workspace.
- Legacy storage is read lazily only when native storage reports no credential.
- Startup read rejection checks the same generation and cancellation guard as successful startup reads.
- Starting a new auth persistence operation clears the prior persistence warning before scheduling the new operation.

## Verification

- `npm test`: 199 passed, including malformed native JSON, invalid native field shape, no legacy fallback, cleanup failure and retry, lazy legacy lookup, stale read rejection, and stale persistence warning cases.
- `npm run build`: passed.
- `git diff --check`: passed.
- Tests use synthetic payloads and injected persistence callbacks. They do not read or modify Windows Credential Manager.
- No Docker runtime, `.100`, or `.101` was accessed.
- Playwright production-preview UI smoke with mocked Tauri detection and IPC: `read_stored_auth` returned malformed JSON while browser localStorage contained a synthetic legacy user/token. The UI stayed in guest mode, showed the native restore error and legacy-cleanup retry warning, and did not display the legacy user. The first mocked `removeItem` raised `SecurityError`; after clicking “重试本机凭据操作”, the cleanup warning disappeared and `remoteassist.auth` was removed. Calls were limited to window-initialization IPC and `read_stored_auth`.

GitHub Actions run `47497963935` passed all 8 jobs. This smoke verifies the production frontend with mocked Tauri behavior. Packaged WebView presentation and real Tauri, Credential Manager, and native IPC behavior remain unverified.
