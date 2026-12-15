# Packaged Windows Authentication Acceptance

Task: `G1-PACKAGED-AUTH-01`

Status: **NOT VERIFIED — this is an execution procedure, not a completed run.**
G1 remains **IN PROGRESS**; G2 remains **NOT STARTED**.

## What this run establishes

Use the installed Windows client to test real WebView, Tauri IPC and Windows Credential Manager behavior: remembered sign-in after application restart, logout followed by restart, and switching between independent services A and B. Record each case separately as PASS, FAIL or NOT VERIFIED.

Build success, installer creation, native API tests and mocked browser tests do not complete these cases. This run creates no remote session: do not connect to devices, generate assistance codes, start capture or send remote input. Two-PC media/input, active-session teardown, public deployment and P2P/TURN remain separate gates.

## Required isolated environment

- Provide a clean, rollback-capable Windows 10/11 x64 VM, or an **already available** Windows Sandbox, with a fresh guest user profile that has never run RemoteAssist. Record the guest edition/build and WebView2 version. Do not assume Sandbox is installed or enable it as part of this procedure.
- Create a clean snapshot before testing. Do not map the host user profile, Credential Manager, browser profile or real account directories into the guest. Copy only the installer and public provenance/license material.
- Install and launch only inside the guest. Do not launch the existing host app or read, enumerate, export, delete or replace the host's `com.remoteassist.desktop.auth` credential. Copying an EXE, changing its directory or Tauri identifier does not isolate this fixed production target.
- Keep the guest and its profile unchanged within each restart case. Closing Sandbox, restoring a snapshot, reinstalling the app or clearing storage between observations invalidates that case.
- Use operator-controlled, reachable HTTPS services with valid certificates matching their origins and normal Windows trust. Keep CSP, TLS verification and authentication enabled. Do not change host CA/firewall/security settings or use TLS-ignore flags.
- If a private CA is necessary, the operator may prepare trust **only in the disposable guest**, verifying the public certificate fingerprint and recording setup/cleanup under the [LAN certificate procedure](lan-two-pc-runbook.md#start-an-isolated-local-signaling-service). Never copy the server private key into the client guest. Missing network/TLS prerequisites mean NOT VERIFIED, not a reason to weaken validation.

The normal app uses its production credential target inside the isolated guest. Do not add credential-target overrides, production test switches, test IPC, token interception or manual WebView storage edits to make a case pass.

## Prepare independent services A and B

1. Provide two independent RemoteAssist signaling processes and identity stores, at different HTTPS root origins. Different ports are sufficient; two reverse-proxy origins pointing to the same store are not. Do not use an unknown public service, historical device address or an existing deployment's accounts.
2. Prepare visibly different, disposable ordinary accounts A and B, with random passwords kept privately by the operator. Use the installed app's **创建账号** (Create account) flow, or prepare accounts on those test services without retaining API response tokens. Never use production credentials or an administrator seed.
3. Keep both processes, their identity stores and signing keys alive throughout every application restart. The in-memory service loses accounts and refresh state when stopped. Record service-run continuity without recording secrets; an unexpected service restart invalidates the affected case.
4. Confirm HTTPS reachability and normal certificate validation from the client guest before login. Keep actual origins/account values in private execution notes; use A/B aliases in a public report.

An optional path uses the existing LAN script on a separate controlled Windows service VM with Go already available, an assigned RFC1918 IPv4 address, and a valid IP-matching certificate. In **each of two separate foreground PowerShell terminals**, run this block from the repository root; choose 8443 for A and 9443 for B:

```powershell
$ServiceAddress = Read-Host 'Current private IPv4 assigned to this service VM'
$ServerCertFile = Read-Host 'Test service certificate PEM path'
$ServerKeyFile = Read-Host 'Test service private-key PEM path'
$TestPort = [int](Read-Host 'Port: 8443 for A, 9443 for B')
.\scripts\dev-lan.ps1 -Address $ServiceAddress -Port $TestPort -TlsCertFile $ServerCertFile -TlsKeyFile $ServerKeyFile
```

These are independent Go processes with independent in-memory identity stores. Keep both terminals open. The script clears inherited database, administrator seed, token-secret and TURN settings; it requires an assigned private IPv4 and TLS material. Do not use its insecure-HTTP or hidden test parameters.

`dev-lan.ps1` also clears `ACCESS_TOKEN_TTL` and `REFRESH_TOKEN_TTL` overrides. It uses the defaults: **15-minute access tokens and 30-day refresh tokens**. Setting a short TTL before invoking this script does not shorten R1b. If using another reviewed server setup, record its actual TTL and continuity instead.

## Bind the installer to its source

Build in a trusted environment with existing build dependencies; the client guest does not need development tools. Start from a clean checkout and record the full SHA. A version string alone cannot distinguish an old package from current source.

The normal script without `-SignalingUrl` produces a release package whose service can be set in the UI. From the repository root:

```powershell
$ErrorActionPreference = 'Stop'
$SourceSha = (git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $SourceSha -notmatch '^[0-9a-f]{40}$') { throw 'Source SHA unavailable' }
if (@(git status --porcelain).Count) { throw 'Use a clean checkout for the acceptance build' }
$BuildStarted = [DateTimeOffset]::UtcNow
.\scripts\package-windows.ps1
$Config = Get-Content -LiteralPath .\src-tauri\tauri.conf.json -Raw | ConvertFrom-Json
$Installer = Join-Path '.\src-tauri\target\release\bundle\nsis' ("RemoteAssist_{0}_x64-setup.exe" -f $Config.version)
$File = Get-Item -LiteralPath $Installer
if ($File.LastWriteTimeUtc -lt $BuildStarted.UtcDateTime) { throw 'Installer predates this build' }
$InstallerSha256 = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
$SignatureStatus = (Get-AuthenticodeSignature -LiteralPath $Installer).Status.ToString()
if ($SignatureStatus -ne 'NotSigned') { throw 'Unexpected signature state; review this artifact provenance' }
[pscustomobject]@{ SourceSha=$SourceSha; File=$File.Name; Bytes=$File.Length; SHA256=$InstallerSha256; Signature=$SignatureStatus }
```

Retain the successful build result and start/end times with the source SHA, installer filename, byte length, SHA256, and signature status. The script throws on native build failure and expects both installer and portable EXE. Test the installed app here; a portable run is separate evidence. Select the exact versioned installer, never the first EXE found in a directory.

An exact-SHA CI artifact is another source option: record its run ID and verify the included checksum. Its configured `https://configure-your-server.invalid` origin is a placeholder, not a test service. Configure A through the guest UI before login. A normal build may also embed A with the script's validated `-SignalingUrl` parameter; record that choice.

Current package-preparation record: source `4e022c5df0f1e833c154c121d5a9903266cfb3c7` built successfully (exit 0) with the normal script on 2026-12-08, 02:59:06–03:00:37 Asia/Shanghai. The source SHA stayed unchanged and the worktree was clean at both build boundaries. The build set `VITE_LAN_TEST=false` and supplied no `-SignalingUrl`; configure A through the UI in the clean guest.

| Artifact | Bytes | SHA256 | Authenticode |
|---|---|---|---|
| Installer `RemoteAssist_0.15.1-alpha_x64-setup.exe` | 2,443,646 | `80f1b132a771e28148894ae4b2eb9d2f92b3787f5a1136a8f5ccaf0d8ec9242d` | **NotSigned** |
| Portable `remoteassist.exe` | 10,628,096 | `0efa80bfd332b416a28a7bb21bd00f79712c0cd0963d6a69f28d7472814ff9b5` | **NotSigned** |

Independent static inspection matched both artifacts, the regenerated installer checksum sidecar, the final transfer checksums and the installer/public-material allowlist. The initial transfer checksum manifest failed independent verification because it included its own stale hash. The corrected manifest excludes itself and verifies the other seven payload files; neither binary was rebuilt for this correction. These artifacts remain bound to source `4e022c5df0f1e833c154c121d5a9903266cfb3c7` when later documentation-only commits change the checkout HEAD. Neither artifact has been copied into the guest, hash-checked there, installed or launched. R1a/R1b/R2/R3 remain **NOT VERIFIED**; build success and static inspection are preparation evidence only.

The separate [installer payload supplement](g1-windows-installer-payload-progress-2026-12-08.md) records the NSIS inventory, extracted product executable and bounded marker interpretation. It adds static evidence only; the historical preparation result and R1a/R1b/R2/R3 execution requirements remain separate.

The previous source `c26bf178be9f83119389496ec0ee6f3128a65398` installer was 2,444,448 bytes, SHA256 `ff6643ad2e425ea94fa8735fe85efcf2f26bf5c4f9aa6f47c62d02692fbc1ed3`, **NotSigned**, built on 2026-12-07, 17:35:37–17:38:29 Asia/Shanghai. That historical preparation and its earlier `69f2e752c13bef2c7d6ccc62f455d3b33cc5c20e` predecessor remain recorded in the [serde_json patch report](g1-serde-json-security-patch-progress-2026-12-07.md#rebuilt-local-windows-package). The unchanged `0.15.1-alpha` version string alone cannot distinguish these packages; use the full source SHA and installer checksum.

Copy only the exact installer, source SHA, expected SHA256 and public license material to the guest. Verify again **inside the guest** before installation:

```powershell
$GuestInstaller = Read-Host 'Exact installer path inside this guest'
$ExpectedSha256 = (Read-Host 'Expected builder/CI SHA256').Trim().ToLowerInvariant()
if ($ExpectedSha256 -notmatch '^[0-9a-f]{64}$') { throw 'Invalid expected SHA256' }
if ((Get-FileHash -LiteralPath $GuestInstaller -Algorithm SHA256).Hash.ToLowerInvariant() -cne $ExpectedSha256) { throw 'Installer hash mismatch' }
if ((Get-AuthenticodeSignature -LiteralPath $GuestInstaller).Status.ToString() -ne 'NotSigned') { throw 'Unexpected installer signature state' }
```

Run the normal installer interactively in the guest and record its result and installed path privately. Current packages are unsigned: record **NotSigned**. If normal guest policy blocks installation, record the blocker; do not disable protection. Launch and restart the same installed path and same guest user throughout a case.

## Common baseline and UI map

1. Start from the clean guest/profile. On first launch, wait for **恢复登录中…** (Restoring login) to finish; the guest state shows **自由浏览** and a **登录** (Sign in) button. An unexpected account or old address means contamination: stop and record NOT VERIFIED rather than inspecting or clearing credentials to continue.
2. In **设置** (Settings) → **连接服务** (Connection service), choose **修改服务地址** (Change service address). The **连接服务设置** dialog has a **服务地址** field and **保存并重新载入** (Save and reload). Enter A's HTTPS origin without credentials, path, query or fragment; let reload complete.
3. Confirm the displayed address matches A. Its category follows the address: **本机服务**, **局域网服务**, or **公网 HTTPS 服务**. A category is not proof of reachability, operator identity or public-network operation.
4. The sign-in form uses **用户名或邮箱**, **密码**, and **在这台电脑上记住登录** (Remember login on this computer), checked by default on native Windows. The top-bar exit action is **退出登录** (Sign out). After sign-in, wait for **服务在线** (Service online), the expected account/device registration, and no credential warning.
5. For each restart, close the visible app normally, confirm that installed app's process has ended, then relaunch it from the same installed path. Keep Windows, the guest profile and A/B running. Do not sign out of Windows, restore a snapshot, uninstall or delete storage during a case.
6. Record a bounded observation window, for example 30 seconds after launch. If UI does not settle, record elapsed time and the actual error; separate a service/TLS environment failure from a reproducible client failure. Do not infer background success from an optimistic signed-in screen.
7. If the app reports that saved credentials could not be read and offers **重试读取凭据** (Retry credential read), record the first failure, then the explicit retry result separately. This retries only the local read; it does not submit credentials, change the service, or connect. Do not edit or clear Credential Manager/storage to make the retry pass.

Use only UI outcomes, timestamps and booleans as primary evidence. Optional existing server observation may record endpoint category, status and count in the relevant time window. Do not enable request bodies, headers, token/query logging or raw packet capture.

## R1a Remembered login across immediate app restart

1. At A as a guest, sign in with account A and keep **在这台电脑上记住登录** checked.
2. Wait for account A, address A and service-online state to agree, with no save/restore warning. Do not sign out.
3. Close the app normally and reopen within the known access-token TTL. A's process/store must remain unchanged.
4. After restoration finishes, confirm account A, address A and online state without entering credentials. A second normal restart may be recorded as a repeat.

**PASS:** the real installed process restarts and restores those results without intervention or credential warnings. **FAIL:** a valid, stable environment yields guest state, wrong identity/address, or a persistence/restore error. **NOT VERIFIED:** no real restart, unknown installer provenance, changed profile, server restart, or unresolved network/TLS failure.

Immediate restoration can use a still-valid access token; it does not establish the refresh-token branch.

## R1b Recovery after access-token expiry

1. In a separate clean run, sign in to A with remember-login enabled and confirm the same stable baseline.
2. Close the app and record the time. Wait beyond the known access TTL with clock margin, while remaining well within refresh TTL; for the default 15-minute access TTL, wait at least 17 minutes after closing.
3. Keep A, guest and clocks stable. Do not change system time, stop A, or read/edit tokens or the credential blob.
4. Reopen the installed app and confirm account A/address A/online state without credentials or warnings.

**PASS:** the documented TTL wait and real restart recover the expected account. **FAIL:** recovery fails in the valid, continuous environment. **NOT VERIFIED:** TTL, elapsed time, process continuity or clock stability is unknown.

If safe endpoint-status evidence exists, record the observed `/api/v1/auth/me` and `/api/v1/auth/refresh` outcomes. Without it, report only “restored after the access-TTL wait”; do not invent a precise request sequence.

Optional R1c: in another clean profile/run, uncheck remember-login before signing in; a normal restart should show guest state. Unchecking deletes previously saved auth, so do not use that altered run to judge R1a's earlier save.

## R2 Logout followed by app restart

1. Start from an A/account A state already restored successfully by R1a. Keep services running.
2. Click **退出登录**. Wait for guest state and **已退出登录，可以继续浏览。** (Signed out; browsing remains available).
3. Treat any saved-credential/legacy-cleanup warning as a failed normal path. In particular, **本机保存的登录凭据尚未删除** means the UI is a guest while saved login may remain.
4. Close and restart the installed app normally. After restoration ends, expect guest state, an available **登录** button and address A; account A must not return automatically.

**PASS:** no cleanup warning and guest/address A remain after actual restart. **FAIL:** account A returns, address changes unexpectedly, or cleanup fails in the valid environment. **NOT VERIFIED:** no restart, changed guest/profile, A restarted, or conditions cannot distinguish client behavior from environment failure.

Normal sign-out clears local persisted auth with a visible failure warning if necessary, then attempts server logout. The logout request is best effort: its failure is ignored by the sign-out flow and has a 15-second request timeout. Guest UI alone does not prove remote revocation.

Record remote logout separately as observed success/failure/timeout/NOT VERIFIED. Even an observed `/api/v1/auth/logout` HTTP 200 proves only successful handling: unknown tokens can return idempotent success. This procedure does not replay tokens, prove a specific refresh token unusable, revoke every account session or invalidate every issued access token.

## R3 Switch A to B, reload and restart

1. In a clean run, remember account A at A and complete a successful app-restart restoration. Verify A/B have independent identity stores.
2. Without starting a remote session, open the service dialog. Optional cancellation control: enter B then close the dialog; A/account A must remain with no reload. Open it again.
3. Enter B's valid HTTPS origin and select **保存并重新载入**. Wait for cleanup and reload; do not start another login or close the app during this transition.
4. After reload, expect B's address and guest state; account A must not appear. View and close service settings without changing anything.
5. Close and restart the installed app. It must remain B/guest. Then sign in independently to B as account B, remember login, wait for online/no-warning state, and restart again: expect B/account B.
6. Optional return switch: change back to A through the UI. After reload expect A/guest, not restoration of either saved identity. Current storage has one auth slot, not separate remembered identities per server.

**PASS:** B/guest survives reload and restart, and B's independent remembered login restores only account B. **FAIL:** B restores A, address B is not retained, reload leaves the old identity, or native/persistence/teardown errors occur in the valid environment. **NOT VERIFIED:** shared stores, uncontrolled B, invalid TLS, missing provenance, changed profile, no real restart, or manual storage edits replace the UI flow.

Switching requires strict **local** persisted-auth clearing before saving B and reloading. A local-clear failure stops the switch; later address-save failure can leave auth cleared without saving B. After local clear succeeds, server logout remains best effort and does not become fail-closed.

Address/identity UI results do not prove zero old-token transfer to B, zero requests to A, full native resource cleanup, memory zeroization or physical-peer authorization release. No active media/input session is created here, so its teardown remains NOT VERIFIED.

## Failures, retries and guest cleanup

- Preserve the first failure's step, generic error, expected/actual result, duration and artifact hash. If **重试本机凭据操作** appears, record any operator retry as a separate result; do not replace the first failure with a later pass.
- Do not manufacture access denial by changing credential-store permissions, policies or ACLs. Native store failures, legacy-data migration and concurrent-session teardown need separate tests.
- For an environment interruption, mark the affected case NOT VERIFIED and repeat from a clean baseline under a new run label. For a reproducible client failure, keep minimal sanitized reproduction details for debugging.
- At completion, sign out through the guest UI, close the app, stop only this run's test services and discard/roll back the guest under the operator's VM procedure. Follow any guest-only temporary-CA cleanup already recorded. Never purge host credentials, app data or WebView data.

## Sanitized execution record

Copy this template before execution. A prepared environment or a successful package build leaves all runtime cases NOT VERIFIED until actually run.

```text
Task: G1-PACKAGED-AUTH-01
Run label / date / timezone:
Overall status: NOT VERIFIED
Blocker or scope actually executed:
Source SHA (full) / clean production source:
Build success and start/end / local build or CI run ID:
Installer exact name / bytes / SHA256:
Builder and guest hash match / Authenticode NotSigned:
Guest Windows edition/build / WebView2 version:
Fresh guest profile / rollback boundary:
Host profile, credentials, CA and firewall untouched:
Independent service A/B origins and stores (values omitted):
A/B uninterrupted process/store lifetime / access and refresh TTL:
Accounts: disposable A/B only; values omitted
R1a immediate remembered restart: NOT VERIFIED
  Identity A / address A / online / no warning:
R1b closed-app TTL wait/recovery: NOT VERIFIED
  Known TTL / measured wait / stable clocks / endpoint evidence scope:
R1c optional remember-unchecked restart: NOT VERIFIED
R2 logout then restart: NOT VERIFIED
  Guest / address A / no warning / first failure and separate retry:
Remote logout observation: NOT VERIFIED
Specific refresh-token revocation: NOT VERIFIED
R3 A->B reload/restart then independent B login/restart: NOT VERIFIED
  B guest retained / B identity restored / optional A guest return:
Error step / bounded duration / expected versus actual (sanitized):
Active media/input teardown: NOT VERIFIED
Zero token transfer / all sessions revoked / memory zeroization: NOT VERIFIED
Two-Windows / public deployment / P2P/TURN: NOT VERIFIED
G1: IN PROGRESS; G2: NOT STARTED
```

Public records contain only aliases, source/artifact hashes, booleans, bounded timings, status codes and generic errors. Omit actual origins, accounts, passwords, tokens, credential blobs, device identifiers, screen contents and user input. If screenshots are needed, redact in the guest and follow the project's thumbnail/contact-sheet rules.

Implementation references: `src/App.tsx`, `src/AuthDialog.tsx`, `src/serverSwitch.ts`, `src/authPersistence.ts`, `src/signaling.ts`, `src/serviceProfile.ts`, `src-tauri/src/lib.rs`, `server/internal/identity/service.go`, `scripts/dev-lan.ps1`, `scripts/package-windows.ps1`, and `.github/workflows/ci.yml`. See also the [native credential report](g1-native-credential-roundtrip-progress-2026-12-07.md), [auth race report](g1-auth-clear-switch-race-progress-2026-12-06.md), and [acceptance checklist](acceptance-checklist.md).
