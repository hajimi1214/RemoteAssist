# G1 Effective Client Service Address — 2026-12-07

Task: `G1-CLIENT-EFFECTIVE-URL-01`

Status: **AUTOMATED — local frontend/browser tests and hosted CI; G1 remains IN PROGRESS**

Source revision: `3d17e00e4a96a3429f60b9e8434aa07756565ccd`.

Hosted CI: run `47758394631` completed successfully for this exact source revision, with **8/8 jobs passing**. A later documentation commit is separate from the tested source.

## Finding and correction

The signaling client chooses a local override, then `VITE_SIGNALING_URL`, then an eligible development default when its module initializes. The mobile service links and address dialog previously read only the local override, so a preconfigured package could connect to an address while displaying “尚未配置”. The settings error fallback could also describe a saved value that differed from the existing client instance.

The mobile home, guest page, settings card and address dialog now read the existing `SignalingClient` through the small `readServiceAddress()` display helper. The client address priority, initialization snapshot and request validation are unchanged. The application passes the existing instance to the three affected component call sites.

This supersedes the raw-storage display fallback described in the historical [December 4 report](g1-service-address-profile-progress-2026-12-04.md); that report remains unchanged as a dated record.

## User-visible behavior

| Selected client configuration | Display and dialog behavior |
|---|---|
| Valid built-in HTTPS address without an override | All address views show the same normalized address and service category. |
| Valid saved override | The override selected by the signaling client is shown, including root-address trailing-slash normalization. |
| No selected address | Views show “尚未配置”; the dialog input is empty. |
| Invalid or disallowed selected address | Views show “地址无效或不安全”; the initial dialog input is empty so it can be corrected. The raw URL is not echoed and another server is not substituted. |
| Storage changes after instance creation | Views continue to describe that instance. The supported server-change flow is required to change services. |
| Open, edit and cancel | The selected address returns when the dialog reopens. These actions do not save or delete storage, log out, or reload the document. |

Editing a dialog draft updates its category. Submission still uses the existing address normalizer and server-change callback; this change does not reorder the storage probe, session/native teardown, credential cleanup, address save or reload.

## Source and internal contract

| File | Responsibility |
|---|---|
| [`src/serviceProfile.ts`](../src/serviceProfile.ts) | `readServiceAddress({ serviceURL(): string })` reads the selected client once and returns `{ address, profile }`. The specific not-configured error maps to `unconfigured`; other thrown values map to `invalid`, with an empty address. |
| [`src/MobileHome.tsx`](../src/MobileHome.tsx) | Mobile home, guest entry and dialog use the selected instance; invalid initial input stays empty while its category remains invalid. |
| [`src/SettingsPage.tsx`](../src/SettingsPage.tsx) | Uses the same display helper and removes the local-storage fallback. |
| [`src/App.tsx`](../src/App.tsx) | Passes the existing client instance into the three component call sites. |
| [`src/serviceProfile.test.ts`](../src/serviceProfile.test.ts) | Covers one-read display behavior and fail-closed handling of known, unexpected and non-`Error` exceptions. |
| [`src/serviceAddress.test.ts`](../src/serviceAddress.test.ts) | Loads real React components through the existing Vite SSR API and checks initial rendering, selected-instance consistency and absence of storage reads/writes. |
| [`scripts/test-effective-service-url.mjs`](../scripts/test-effective-service-url.mjs) | Optional repeatable browser matrix against isolated production builds. |

No HTTP API or IPC contract is added. The production signaling URL parser, build-mode TLS policy, address normalizer and server-switch implementation are unchanged.

## Regression evidence

### Negative controls

- Before the production fix, the new SSR regression failed all nine component behavior subtests. These exercise actual component rendering rather than source-text matching. SSR uses explicitly selected instances; it does not independently establish build-environment priority or interactive cancellation.
- A separate production-preview negative control loaded the four affected production modules from baseline `83cf384b8376a5a1e2930e3e34529510564b4acf`. With a synthetic built-in HTTPS address and no saved override, the real mobile entry displayed “尚未配置，连接前请设置”; the expected-address assertion failed with exit code `1`. No remote service was contacted. That temporary baseline harness is local evidence, not a committed reproduction script.

### Local checks

Environment: Windows, Node `v24.14.1`; browser matrix uses Playwright `1.62.1` and Chrome `158.0.8127.108`.

| Check | Result | Scope |
|---|---|---|
| `npm test` | **PASS — 228/228** | Includes the nine component behavior subtests and helper boundaries; independently repeated by the coordinating agent. |
| `npm run build` | **PASS** | TypeScript check and production Vite build. |
| `node --check scripts/test-effective-service-url.mjs` | **PASS** | Browser-script syntax. |
| `node scripts/test-effective-service-url.mjs` | **PASS — 17/17; exit 0** | Optional local browser integration, with an already installed Playwright package and Chrome. |
| `git diff --check` | **PASS** | Whitespace check. |
| Independent source review | **PASS** | Instance snapshot, invalid-selection handling, credential redaction and unchanged connection/switch boundaries. |

The frozen browser script SHA256 is `c852c5011d7ef7ff7f06783aea8f64319f62a694c81a8e69f9dee7e4e46cdd31`.

### Hosted source CI

Run `47758394631` completed successfully for source `3d17e00e4a96a3429f60b9e8434aa07756565ccd`; all eight job states were checked. The frontend job runs the Node suite and production build. It does not run the optional 17-scenario browser matrix above.

| Job | Job ID | Result |
|---|---|---|
| Frontend | `146426908580` | **PASS** |
| Server | `146426908954` | **PASS** |
| Component inventory | `146426908257` | **PASS** |
| Rust audit | `146426908701` | **PASS** |
| Desktop Windows | `146426908653` | **PASS** |
| Windows installer | `146426908637` | **PASS** |
| Compose | `146426908740` | **PASS** |
| Deployment validation | `146426908793` | **PASS** |

### Browser matrix

Three temporary builds force `NODE_ENV=production`: valid built-in HTTPS, no built-in address, and an invalid built-in address. Every scenario has a fresh browser context. Only local preview assets are allowed through; service HTTP and WebSocket traffic is intercepted, and the signed-in case uses synthetic responses. No system trust or security setting is changed.

| Scenarios | Assertions |
|---|---|
| Built-in HTTPS; local override; empty override | Correct selected address and category across mobile home, guest entry, settings and dialog. |
| LAN HTTPS; loopback HTTPS | Correct LAN/local classification. |
| Credential-bearing, public HTTP, loopback HTTP, malformed and path-bearing overrides | Invalid state, no fallback to the built-in address, and no credential echo in DOM or input values. |
| Missing configuration; invalid built-in address | Distinct unconfigured and invalid states. |
| Built-in then changed storage; override then invalid storage; invalid selection then repaired storage | Existing-instance snapshot remains consistent. |
| Denied local-override reads | Display matches the built-in address actually selected by the client under the existing storage-error behavior. |
| Synthetic signed-in Windows-UA browser | Visible device workspace establishes login completion; cancelling settings preserves the signed-in UI and account state. |

Each scenario checks closing, editing then Escape, reopening, unchanged browser storage, no document reload/navigation and no logout. The first scenario also confirms an insecure HTTP submission is rejected. Browser/preview cleanup reported no error, and zero owned temporary build directories remained.

## Reproduce the available checks

From the repository root, with the repository's npm dependencies already installed:

```powershell
npm test
npm run build
node --check scripts/test-effective-service-url.mjs
git diff --check
```

The optional browser script needs an already installed Playwright package and Chrome. It does not install packages or download a browser. If `playwright` is not resolvable from the repository, provide its existing absolute package path:

```powershell
$env:PLAYWRIGHT_MODULE_PATH = Read-Host "Absolute path to an installed Playwright package"
$env:PLAYWRIGHT_BROWSER_CHANNEL = "chrome"
node scripts/test-effective-service-url.mjs
```

The script builds in its own temporary `.local` directory, uses loopback preview listeners, closes owned browser/preview resources and removes only its validated temporary output path. It does not use or overwrite the ordinary `dist` build.

## Limits and remaining acceptance

- The optional browser matrix is not a GitHub Actions step. CI's frontend job runs the Node suite and production build; local browser results must not be described as hosted browser coverage.
- Synthetic authenticated browser state and a Windows user agent do not verify Windows Credential Manager, native IPC, packaged WebView or an installed application.
- The browser matrix covers display, cancellation and rejected submission. Successful server switching and native cleanup order rely on existing unit regressions and scoped source review; this batch adds no physical native teardown evidence.
- No live service connectivity, second Windows PC, media, remote input, public P2P or TURN path is established.
- G1 remains **IN PROGRESS** and G2 remains **NOT STARTED**. The [acceptance checklist](acceptance-checklist.md), [two-Windows runbook](lan-two-pc-runbook.md) and [known limitations](known-limitations.md) retain their open gates.
