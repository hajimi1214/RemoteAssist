# G1 Hosted Release Guest UI Observation — 2026-12-08

Status: **AUTOMATED — hosted startup Base PASS; guest login-control observation NOT VERIFIED.** G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**.

## Exact-source hosted result

Commit `6793986373c2a5e6e980fbd4d5ec018828d40a1c` adds a read-only Windows UI Automation probe to [`scripts/test-packaged-startup.ps1`](../scripts/test-packaged-startup.ps1). GitHub Actions run [`48039074622`](https://github.com/hajimi1214/RemoteAssist/actions/runs/48039074622) completed successfully with **8/8 jobs**; its `windows-installer` job succeeded in **11m45s**.

The probe starts the same-job portable Release executable, then looks only within that process's main-window subtree for a visible `Text` named `自由浏览` and a visible `Button` named `登录`. It performs no UI interaction, login, screenshot, credential read, or WebView debugging.

The public fixed notice reports **Base PASS** for a visible window and normal root-process exit. It reports guest login UI observation **NOT VERIFIED** with failure code `guest_login_controls_not_observed`, and authentication/R1a **NOT VERIFIED**. This means the probe did not observe both expected UI Automation controls. It does not establish whether those controls were absent from the rendered page or exposed under different UI Automation names/types.

This report records the first UI Automation iteration, which used the default UIA view. A separate bounded follow-up using an explicit raw-view query is being evaluated; it does not change the result of run `48039074622`.

The run page did not expose detailed job logs or the contents of `startup.json`; no artifact contents are claimed as independently inspected. The exact-source CI result verifies the workflow completed, while the limited UI-control result is taken from its fixed public notice.

## Scope and limits

Local PowerShell parsing, static scope assertions, independent review and `git diff --check` passed. The hosted probe still tests a portable Release executable, not a visibly installed NSIS package. It does not verify broad guest UI behavior, real WebView authentication, Credential Manager persistence, remembered-login restart (R1a), logout/restart (R2), service-switch cleanup (R3), second-PC LAN use, P2P, TURN or public deployment. Those remain **NOT VERIFIED**; follow the [packaged-auth runbook](packaged-auth-acceptance-runbook.md) for isolated real-installation acceptance.

The preceding [2026-12-07 startup report](g1-hosted-release-startup-progress-2026-12-07.md) remains the historical record of the original window-startup probe and its exact-source run.
