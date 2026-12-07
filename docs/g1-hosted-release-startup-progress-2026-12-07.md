# G1 Hosted Release Startup Probe — 2026-12-07

Task: `G1-HOSTED-STARTUP-01`

Status: **AUTOMATED — hosted Base PASS, independent review and static acceptance PASS; exact-source CI SUCCESS, 8/8 jobs. G1 remains IN PROGRESS; G2 remains NOT STARTED.**

Probe source: `3a526377278561281c34b65978eac7912a66eb8d`, committed and pushed normally after the separate security-patch documentation commit `b579a58851e5039bad439100ca175d7c3365a59c`. Only [`scripts/test-packaged-startup.ps1`](../scripts/test-packaged-startup.ps1) and [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) change in the probe commit.

## Quick start: locate the scoped result

Open [CI run `47795866331`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47795866331) for the exact source revision, then its [`windows-installer` job](https://github.com/hajimi1214/RemoteAssist/actions/runs/47795866331/job/146549311718). The new `Verify hosted Release startup and normal exit` step runs after installer checksum generation and before the existing installer upload. Its command is:

```powershell
.\scripts\test-packaged-startup.ps1
```

This command is for that disposable GitHub-hosted Windows job only. It refuses other environments before launching the application. There is no local bypass option; do not reproduce the hosted environment flags on an operator machine.

Read the probe step separately from the build and artifact-upload steps. The dedicated `RemoteAssist-hosted-release-startup-evidence` upload is configured to include only `startup.json`, retained for 14 days; the artifact contents were not independently read in this observation. A build or upload success alone is not a startup result. The earlier [serde_json patch CI](g1-serde-json-security-patch-progress-2026-12-07.md) covers a different source revision and does not establish this new probe's runtime behavior.

## Behavior reference

The probe reuses the ordinary Release executable built by the same job; it does not install the NSIS package or add a product test mode. The existing installer build uses the deliberate placeholder origin `https://configure-your-server.invalid`.

Before native checks or launch, the script requires the GitHub-hosted Windows `windows-installer` job, a valid run identity, the fixed workspace executable, non-reparse paths and a matching checked-out source SHA. Only after these checks does it test whether the one fixed production credential target is absent in the disposable runner. An existing entry or an unconfirmed absence fails closed; the helper does not inspect or copy credential fields, delete an entry or enumerate credentials. It also refuses an already running `remoteassist` process.

The application launches visibly through a non-shell `ProcessStartInfo`. Inherited `WEBVIEW2_*` overrides are removed from this child process's environment. Within 45 seconds, a window belonging to the retained root process must be visible continuously for at least three seconds, match the fixed `RemoteAssist` title and not use the native dialog or console class. Actual title and class strings are not retained. Losing visibility resets the continuous interval.

The probe then requests normal window closure and requires the root process to exit with code `0` within 20 seconds. A retained process object and start time constrain failure cleanup to this root process. If graceful cleanup times out, forced root termination can be attempted, but it cannot produce a PASS. Root exit does not establish complete WebView or other descendant teardown.

## Evidence contract

There is no new HTTP endpoint, WebSocket message, Tauri IPC command or product credential interface. The script has no user parameters; its inputs are the guarded CI environment and fixed same-job Release path. The job allows three minutes for this mandatory step and does not use `continue-on-error`.

| Evidence | Meaning and limit |
|---|---|
| `sourceSha`, `executableSha256` | Checked-out source identity and same-job executable checksum; not the checksum of an independently installed NSIS package. |
| OS/image values, installed WebView2 file versions, process integrity label | Bounded environment details. The installed runtime file versions do not prove which runtime the application selected. |
| Credential-target absence, stable-window and fixed-title booleans | Preconditions and window observations; no credential blob, title text, profile, DOM, screenshots or IPC are retained. |
| `normalExit`, `exitCode`, root cleanup and forced-termination fields | Root-process closure result. Complete descendant cleanup remains **NOT VERIFIED**. |
| `baseResult`, `failureCode` | Scoped PASS/FAIL and a fixed stage code. Exception text is not copied into this evidence. |
| CDP, guest UI and authentication fields | **NOT VERIFIED**; no CDP attachment, login or remote session is attempted. |

JSON is written to the runner's fixed temporary evidence directory after the guarded probe path. Environment or path rejection can occur before that directory or JSON exists. The following evidence-upload step deliberately treats a missing file as an error, so an early refusal can produce both a probe failure and an upload failure. This does not weaken the startup gate, but it limits the retained evidence for those earliest failures to the fixed public reason code.

## Review and verification

| Check | Result and scope |
|---|---|
| Independent source review | **PASS — no blocking findings.** The early-failure missing-JSON behavior above was raised as an observability suggestion and retained explicitly. |
| PowerShell parser and extracted C# helper compilation | **PASS**, independently repeated. Only the extracted helper was compiled; no helper/native method or complete probe was run on the development host. |
| Independent static acceptance | **PASS — 13 acceptance cases, 0 failures**, including guards, fixed process/window rules, closure, workflow placement and scope labels; parser, extracted C# compilation and diff checks also pass. |
| Existing CI preservation | **PASS — static YAML comparison**: all eight jobs and prior steps retain their semantics when the two added steps are removed. |
| Product configuration agreement | **PASS — source inspection**: the main window title is `RemoteAssist`, defaults to visible, and its close handler does not prevent closing. |
| `git diff --check` | **PASS** for the reviewed probe change. |
| Actionlint | **NOT RUN**: no existing executable was available in the inspected local tool locations; none was installed. YAML structure and old-step equivalence checks passed separately. |
| Hosted runtime | **AUTOMATED — Base PASS**: mandatory startup step succeeds, and its fixed visible-window/normal-exit notice is directly visible on the public job page. |

Ignored local static evidence is recorded in `.local/g1-hosted-startup-probe-static-2026-12-07.json`, `.local/g1-hosted-startup-ci-static.json` and `.local/g1-hosted-startup-independent-static-2026-12-07.json`. These files are not part of the public source.

## Exact-source hosted observation

[Run `47795866331`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47795866331) completed **SUCCESS**, with **8/8 jobs** passing in **10m00s**, for source `3a526377278561281c34b65978eac7912a66eb8d`. The full SHA and terminal result were checked on 2026-12-07 at 18:14:33 Asia/Shanghai; the remote branch matched that source SHA.

The coordinating agent independently read the public [`windows-installer` job `146549311718`](https://github.com/hajimi1214/RemoteAssist/actions/runs/47795866331/job/146549311718) step results at 18:15:20 Asia/Shanghai:

| Step | Result | Public UTC interval on 2026-12-07 |
|---|---|---|
| 8 — Verify hosted Release startup and normal exit | **SUCCESS** | 10:10:55–10:11:04; nine seconds for the complete probe step, not an application performance measurement. |
| 9 — Upload hosted startup evidence | **SUCCESS** | 10:11:04–10:11:05. |
| 10 — Existing Windows installer upload | **SUCCESS** | 10:11:05–10:11:08. |

The fixed public notice was directly visible: `Base PASS; visible window and normal exit; CDP NOT VERIFIED; auth NOT VERIFIED`. Together with the mandatory step's successful conclusion, this establishes the scoped automated Base PASS.

The public run page lists `RemoteAssist-hosted-release-startup-evidence` at **628 bytes**, with listed SHA256 `9f8dd10dd561f91c0f052ed58de954b55d515c09809993d254349b5610347b62`. This is artifact-listing information only. The artifact was not downloaded or its digest independently recomputed; `startup.json` contents and raw detailed job logs were not read. The listed digest is not an observed executable or internal JSON checksum. No actual process integrity, selected runtime, runtime file version or executable hash is inferred from that listing.

Ignored local observation records are `.local/g1-hosted-startup-ci-result.json`, `.local/g1-hosted-startup-public-steps.json` and `.local/g1-hosted-startup-artifact-observation.json`.

## Remaining acceptance

This startup PASS covers only visible portable Release root-process startup and normal exit on the tested hosted runner. It does not establish installed-app behavior, WebView page content, remembered login, recovery after token expiry, logout/restart, service switching, complete descendant cleanup, physical two-Windows media/input, peer CA trust or public P2P/TURN. A hosted Windows Server image is not the Windows 10/11 guest required by the [packaged-auth runbook](packaged-auth-acceptance-runbook.md), nor an independent physical peer.

The [acceptance checklist](acceptance-checklist.md), [two-PC LAN runbook](lan-two-pc-runbook.md) and [public deployment guide](public-server-deployment.md) retain their gates. The probe does not change security settings, inspect credential contents, establish a remote session or publish a Release. G1 stays **IN PROGRESS** and G2 stays **NOT STARTED**.

## This change

- Adds a mandatory same-job Release startup/normal-exit check and a separate safe JSON artifact upload.
- Preserves the existing application, build, installer checksum and eight-job CI checks.
- Adds this dated report and scoped references in verification, limitations, acceptance and roadmap documents.
- Records runtime evidence separately from static review and from earlier security-patch results.
- Records exact-source CI **SUCCESS, 8/8**, the mandatory probe's **Base PASS**, successful evidence upload and the limits of the unread artifact.
