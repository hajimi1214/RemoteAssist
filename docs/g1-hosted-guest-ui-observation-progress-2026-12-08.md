# G1 Hosted Release Guest UI Observation — 2026-12-08

Status: **AUTOMATED — hosted startup Base PASS; guest login-control observation NOT VERIFIED.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Exact-source hosted result

Commit `6793986373c2a5e6e980fbd4d5ec018828d40a1c` adds a read-only Windows UI Automation probe to [`scripts/test-packaged-startup.ps1`](../scripts/test-packaged-startup.ps1). GitHub Actions run [`48039074622`](https://github.com/hajimi1214/RemoteAssist/actions/runs/48039074622) completed successfully with **8/8 jobs**; its `windows-installer` job succeeded in **11m45s**.

The probe starts the same-job portable Release executable, then looks only within that process's main-window subtree for a visible `Text` named `自由浏览` and a visible `Button` named `登录`. It performs no UI interaction, login, screenshot, credential read, or WebView debugging.

The public fixed notice reports **Base PASS** for a visible window and normal root-process exit. It reports guest login UI observation **NOT VERIFIED** with failure code `guest_login_controls_not_observed`, and authentication/R1a **NOT VERIFIED**. This means the probe did not observe both expected UI Automation controls. It does not establish whether those controls were absent from the rendered page or exposed under different UI Automation names/types.

## Raw-view follow-up

Commit `5f50a501b50bc8bbc50012311dffe495d37340b7` added an explicit RawView condition while keeping searches within the PID-verified main-window subtree. Exact-source GitHub Actions run [`48043100273`](https://github.com/hajimi1214/RemoteAssist/actions/runs/48043100273) completed successfully with **8/8 jobs**; its `windows-installer` job took **10m24s**. The public fixed notice again reports **Base PASS**, guest login UI observation **NOT VERIFIED** (`guest_login_controls_not_observed`), and authentication/R1a **NOT VERIFIED**. This follow-up did not change the result of the first iteration or establish whether the controls are absent or mapped differently.

The final bounded diagnostic uses commit `5d75d9f5d0f5dc525eb603e3bd9e058ce287c425`. It searches for three fixed accessible names (`RemoteAssist 工作台`, `自由浏览`, and `登录`) under the PID-verified window root. For matches it records booleans for name presence, expected control type and visibility, plus fixed status/error codes. A PASS still requires a visible `Text` for `自由浏览` and a visible `Button` for `登录`. Exact-source GitHub Actions run [`48046690806`](https://github.com/hajimi1214/RemoteAssist/actions/runs/48046690806) completed with **8/8 jobs**; its `windows-installer` job took **11m23s**. The fixed public notice is: `Base PASS; visible window and normal exit; guest login UI observation NOT VERIFIED (failure code: guest_login_labels_not_observed); no UI interaction; authentication/R1a NOT VERIFIED`. No individual label, type or visibility result can be concluded from that notice. Detailed logs and artifact JSON were not inspected.

Further condition-only UIA iterations are deferred until an isolated Windows environment can provide direct evidence of the accessibility mapping. The three runs leave guest login-control observation **NOT VERIFIED**.

## Scope and limits

Local PowerShell parsing, focused static assertions, independent review and `git diff --check` passed for the recorded iterations. The hosted probe still tests a portable Release executable, not a visibly installed NSIS package. It does not verify broad guest UI behavior, real WebView authentication, Credential Manager persistence, remembered-login restart (R1a), logout/restart (R2), service-switch cleanup (R3), second-PC LAN use, P2P, TURN or public deployment. Those remain **NOT VERIFIED**; follow the [packaged-auth runbook](packaged-auth-acceptance-runbook.md) for isolated real-installation acceptance.

The preceding [2026-12-07 startup report](g1-hosted-release-startup-progress-2026-12-07.md) remains the historical record of the original window-startup probe and its exact-source run.
