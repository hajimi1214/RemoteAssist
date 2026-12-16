# G1 manual one-time-code join and recovery progress — 2026-12-15

## Scope

This increment documents the user-controlled Remote Assist path:

1. Open Remote Assist and check the selected service address.
2. Sign in, enter or paste the other user's one-time code, and submit it manually.
3. Explain a failed join with a next action that matches the failure: check the service address, ask for a new code, or explicitly reauthenticate.
4. Return to the Remote Assist page after reauthentication so the user can obtain and enter a new code.

The code remains a one-time authorization. The client does not store it in the login continuation, retry it after a service switch, reconnect after reauthentication, or silently change the service address.

## User flow

### Entry and input

The Remote Assist guest page shows the current service address and the existing service-settings action. After sign-in, the helper sees an 8-digit code field and submits it with **连接电脑**. The input also accepts the supported formatted invite on paste. A malformed or incomplete paste is rejected and clears the current value rather than truncating it. When the invite identifies a different service address, the code is cleared and the page offers **检查服务地址**.

Pasting a valid code only fills the field. It does not start a join. The form guard prevents two synchronous submissions from starting two join attempts.

### Failed join

The client keeps failure classes separate:

- The protected request first uses the existing access-token refresh/replay behavior. If the final one-time-code request still returns HTTP 401, it offers **退出并重新登录**. The action is explicit and is available only for the one-time-code authentication failure path; a replay after an authentication rejection is distinct from retrying a code already accepted and consumed by the host.
- An invalid, expired, or already-used code explains that the other user must generate a new code and allows the helper to return to code entry. The old code is not retried.
- A service mismatch or service failure offers the existing service settings when the current failure qualifies for that recovery. Opening settings does not submit the old code or start a connection.
- A service WebSocket close or a bounded resume failure ends the current attempt after cleanup and presents the existing settings or manual retry guidance according to the failure. A code that was consumed remains unusable.

### Reauthentication and return

For the one-time-code 401 path, the app clears persisted authentication before opening the sign-in dialog. A successful sign-in returns to **Remote Assist**, clears any old code, and shows the instruction to have the other user generate a new code. The user must enter that code and press **连接电脑**.

If the sign-in dialog is cancelled, the old code is discarded and the page shows **重新登录已取消。旧操控码已丢弃，不会自动重试；请重新登录后让对方生成新码，再手动输入。** The follow-up **重新登录并输入新码** action opens sign-in again. A credential-store failure prevents the login dialog from opening and leaves a fixed recovery error.

For same-account device control, a final HTTP 401 also offers an explicit **退出并重新登录** action after the existing authentication recovery path. If the user cancels the sign-in dialog, the app returns to **My Devices** and shows **重新登录已取消。当前未连接任何设备；请重新登录后从我的设备手动选择电脑，不会自动连接。** The **重新登录并查找设备** action reopens sign-in. After successful login, the user must manually select a device and start the connection; no previous connection is resumed. If service settings are opened during this recovery, only the user-selected address is used and the app does not change it automatically.

If the user changes the service address during this flow, the continuation is bound to the new address and preserves the Remote Assist/new-code intent plus the explicit remember-login boolean when available. It contains no credentials or one-time code. The app still requires sign-in and manual code entry after reload; it does not reuse a code from the previous service.

The same-account device-reauthentication continuation records only the **My Devices** destination and a boolean recovery intent. It does not store the target device, credentials, or a connection request. After a service switch and reload, the user signs in and chooses a device manually.

### Result and next recovery

Once the join request accepts the one-time code, that code is consumed for the session attempt. If the peer does not become ready or the first video frame does not arrive, the existing status and diagnostics actions end the attempt safely; the consumed code cannot be reused. Returning to Remote Assist asks the other user for a newly generated code. The host-side end-session action remains explicit so screen sharing and remote input can be stopped by the visible user.

## Source evidence

- `src/WorkflowPages.tsx` renders the service summary, code entry, invite-paste validation, service-mismatch action, duplicate-submit guard, and new-code prompt.
- `src/App.tsx` owns one-time-code joining, failure classification, safe disconnect, explicit reauthentication, service-switch continuation, and the post-failure return actions.
- `src/connectionReauthentication.ts` limits the one-time-code reauthentication offer to HTTP 401 and requires persisted-auth cleanup before opening sign-in.
- `src/loginContinuation.ts` preserves the destination, new-code/reauthentication flags, and optional remember-login boolean for the selected service address without storing credentials, a target device, or the one-time code.
- `src/assistInvitePaste.ts` defines the accepted formatted invite and code parsing rules.

The original implementation checkpoint was `3beff73`. The first aggregate test runs used the local worktree rooted at `2944211bf421e017e92f32e1f59a04d42302658f`, with uncommitted continuation, test, and stylesheet changes. The docs-only runbook/checklist commit `c65fa0964a90506f72cf7468f4ea26c4a9d6adea` was then pushed. The focused rerun and build covered the TypeScript/test changes now committed as `51ba4dcb29466155571c7faae6edb832d1f9c165`; the working tree also contained a separate uncommitted `src/mobile.css` cleanup. Tests do not render CSS, while the production build included that stylesheet cleanup.

## Verification record

Automated and real-device evidence are separate. The earlier focused/full-suite counts below are from 2026-12-15 before the test-harness repair; later focused reruns cover the repaired harness and remember-choice mapping. The source/test changes are committed and pushed in `51ba4dc` and `c431f67`; the separate `src/mobile.css` cleanup remains uncommitted and was not included in those commits.

| Check | Result | Evidence to add |
|---|---|---|
| Initial focused invite-entry/recovery batch | **77 PASS, 10 FAIL; harness cause identified and corrected** | `node --experimental-transform-types --test --test-concurrency=1 src/loginContinuation.test.ts src/serviceSwitchNoticeLoginCta.test.ts src/assistInvitePaste.test.ts src/assistInvitePasteSettingsCta.test.ts src/assistCodeInput.test.ts src/assistCodeSubmitGate.test.ts src/connectionReauthentication.test.ts src/authDialogDraft.test.ts src/assistJoinRecovery.test.ts src/assistCodeDiagnosticReturn.test.ts src/expiredAssistCodeRenewal.test.ts`. The ten `assistJoinRecovery.test.ts` failures came from its test harness omitting the fake `signaling` prop passed by `ControlComputer`; this caused the stub join request not to run and made the downstream error assertions misleading. No production connection behavior was changed for this fix. |
| Current focused recovery/continuation regression set | **PASS — 39/39** | `node --experimental-transform-types --test --test-concurrency=1 src/assistJoinRecovery.test.ts src/loginContinuation.test.ts src/serviceSwitchNoticeLoginCta.test.ts src/authDialogRequest.test.ts`. The first 10 cases now pass with the missing fake-signaling prop injected. The remaining cases cover continuation serialization and restore mapping, manual service-switch recovery, and auth-dialog behavior. |
| Current connection-failure/diagnostics recovery repair set | **PASS — 38/38** | `node --experimental-transform-types --test --test-concurrency=1 src/connectionFailureDiagnostics.test.ts src/deviceServiceRecovery.test.ts src/deviceDiagnosticsReturn.test.ts src/relayPreflightDiagnosticReturn.test.ts src/sessionHistoryRecovery.test.ts`. This covers the 29 cases that failed in the earlier full run plus the surrounding passing cases in those files. The repair updates test harness seams for current effects, signaling props, diagnostic-return setters and the device-recovery button guard; production connection code was not changed. |
| Same-account device HTTP 401 reauthentication and cancellation recovery | **PASS — 89/89 combined focused cases** | On 2026-12-16, `node --experimental-transform-types --test --test-concurrency=1 src/deviceReauthReturnSearch.test.ts src/loginContinuation.test.ts src/deviceHttpReauthentication.test.ts src/connectionReauthentication.test.ts src/assistJoinRecovery.test.ts src/sessionStartNavigation.test.ts src/deviceActivation.test.ts src/deviceRecoverySelection.test.ts src/assistCodeSubmitGate.test.ts src/failedTargetReturnSearch.test.ts src/assistCodeDiagnosticReturn.test.ts src/serviceSwitchNoticeLoginCta.test.ts` passed 89/89. This set verifies the explicit cancellation notice and re-login action, service-bound intent round-trip and restore through service settings without a stored device target, and existing manual selection/code-entry recovery paths. |
| Full frontend suite | **PASS — 816/816** | On 2026-12-16, after the device-reauthentication cancellation recovery change and service-settings continuation regression, `node --experimental-transform-types --test --test-concurrency=1 src/*.test.ts` completed with 816 passing, zero failing, cancelled, or skipped tests. The concurrency option precedes the file pattern, so test-file execution was serialized. |
| TypeScript check and production build | **PASS** | On 2026-12-16, after the device-reauthentication cancellation recovery change, `npm run build` completed `tsc` and the Vite production build. Vite emitted the existing warning that a minified chunk exceeds 500 kB. |
| Diff whitespace check | **PASS** | `git diff --check` returned exit code 0 on the current tracked changes; a separate PowerShell scan also found no trailing whitespace in this untracked progress report. |
| Browser or desktop UI walkthrough | **NOT VERIFIED** | Record an actual walkthrough separately; source tests do not establish it |
| Two physical Windows endpoints with LAN HTTPS/WSS and peer CA trust | **NOT VERIFIED** | Record both endpoint roles, service address, CA trust result, and each manual flow |
| Packaged Windows WebView sign-in, cancellation, service switch, and recovery | **NOT VERIFIED** | Record the exact package/hash and observed restart/recovery behavior |
| Real video, mouse/keyboard input, disconnect cleanup, and recovery | **NOT VERIFIED** | Record the two-device run separately from automated results |

## G1 status

This increment documents the manual, user-authorized Remote Assist and same-account device recovery loops. The focused 12-file regression set passes 89/89, the five-file connection-failure/diagnostics repair set passes 38/38, the current full serialized frontend suite passes 816/816, and `npm run build` passes. The full suite used `node --experimental-transform-types --test --test-concurrency=1 src/*.test.ts` on 2026-12-16. The current code and documentation update is not yet committed. G1 remains **IN PROGRESS**. Two-Windows LAN/TLS/WSS acceptance, browser observation, and packaged WebView evidence remain **NOT VERIFIED**.
