# RemoteAssist

![CI](https://github.com/hajimi1214/RemoteAssist/actions/workflows/ci.yml/badge.svg?branch=main)

RemoteAssist does not provide or require an author-operated public signaling or TURN service. Use it with a signaling service you operate or a trusted LAN test service. No community service is currently provided; if one becomes available, users will need to choose it explicitly. The desktop release does not silently select a third-party public server. See the [self-hosted deployment guide](docs/public-server-deployment.md) and [LAN test runbook](docs/lan-two-pc-runbook.md).

Read the [Chinese project overview](README.zh-CN.md), [community guide](docs/community.md), [contribution guide](CONTRIBUTING.md), [support notes](SUPPORT.md), or [security policy](SECURITY.md). Report vulnerabilities through the [private reporting form](https://github.com/hajimi1214/RemoteAssist/security/advisories/new), not public Issues.

Current GitHub publication status and remaining distribution work are summarized in the [publication readiness report](docs/publication-readiness.md).

## Project status

The current development version is `0.15.1-alpha`. RemoteAssist project code is licensed under [Apache-2.0](LICENSE). Third-party components remain under their own licenses. The dependency inventory and distribution notes are in [LICENSES.md](LICENSES.md) and [`docs/third-party-components.csv`](docs/third-party-components.csv). Windows packages are unsigned, and no formal binary release has been published yet. For a matched client and self-hosted server, use the combined first-use kit described in [Quick start](#quick-start). CI artifacts expire after 14 days. The client uses an example service URL and must be configured before use.

## Quick start

1. For a matched Windows client and self-hosting kit, open the [Windows CI workflow](https://github.com/hajimi1214/RemoteAssist/actions/workflows/ci.yml) and select the latest successful run on the branch containing the code you want, with a successful `windows-installer` job. Download the single **`RemoteAssist-Start-Windows-x64`** artifact, extract the downloaded artifact, verify the included ZIP against its `.sha256` sidecar, then extract that ZIP and follow `START-HERE.txt`. The kit includes the matching client, optional NSIS installer, server source, deployment scripts, and setup guide; it is an unsigned development package, not a formal release, and CI artifacts expire after 14 days. Use the separate `RemoteAssist-Windows-x64-unsigned` artifact only when you already have a service; use `RemoteAssist-SelfHosted-Windows-x64` from the `self-hosted-bundle` job only when you need the server kit without a client. You can also [build the client from source](#build-the-windows-client).
2. Start an HTTPS signaling service that you operate or have explicitly chosen. Follow the [self-hosted deployment guide](docs/public-server-deployment.md) for Go, PostgreSQL, Coturn and Caddy. The project does not run a public service for clients.
   Before the first mutating startup, you can run `scripts\start-self-hosted.ps1 -PreflightOnly` to validate the deployment configuration, Docker Engine, existing signaling status and host ports without starting or migrating anything.
3. In `Start-RemoteAssist.cmd`, choose **4. Check package files and client hashes**, then **2. Start the portable client**; installation is optional. Open **Settings → Connection service**, enter your signaling service's HTTPS root URL, and select **Test connection**. Once the test passes, select **Save and reload**. Both computers must use the same server.
4. Sign in to the same account on both Windows computers and connect from **My Devices**. To assist another user, the host creates a one-time code and the controller signs in with a separate account to use it.

An HTTPS service is required for normal use. A development server uses loopback HTTP only on the local computer. For two computers on one trusted LAN, follow the certificate-validated [LAN test runbook](docs/lan-two-pc-runbook.md).

Connection settings infer whether the address is a local development endpoint, a LAN endpoint, or a public HTTPS endpoint; the label describes the address and does not verify who operates it. Use only a service you operate or trust. Community servers are not currently provided, and the client does not select one by default.

## What works today

- **Primary desktop target:** Windows 10/11 x64. Other desktop platforms are not verified.
- **Connection flows:** same-account Windows devices and host-generated, single-use Remote Assist codes.
- **Media and input:** one selected primary display remains interactive over WebRTC, with supported mouse and keyboard input. During an authorized host session, the host can explicitly choose that display and share up to two additional attached displays as separate read-only streams; this is not a combined multi-display desktop and controllers cannot select displays remotely. A host stays visible and can pause or stop control.
- **Manual transfers:** select or drag files into a queue of up to eight items (32 MiB per file); later selections append without replacing queued or active files, and any items beyond available capacity are reported. Each file is sent only after its own **Send this file** click, and only one outgoing file can be active at a time. Failed, declined, cancelled, expired, or disconnected transfers stay in the in-memory queue for an explicit retry while the controller screen remains open. The recipient explicitly accepts one request at a time; an unsaved received file remains available through disconnect, and must be saved or removed before accepting the next file. Text clipboard transfer keeps a manual text-only path: the sender can type text or explicitly read it into a draft before clicking **Send**, and the recipient can explicitly click **Copy**; the separate synchronization toggle is opt-in.
- **Clipboard:** plain text can be typed or explicitly read into a draft. The sender and recipient can each explicitly opt into clipboard synchronization for the active authorized session: while the app is in the foreground, the opted-in sender polls only its local clipboard for new non-empty text, while the opted-in recipient writes an incoming proposal to its local clipboard. Hidden windows pause polling until they return to the foreground. Manual send/copy remains available, empty and over-limit text is rejected, and browser/WebView clipboard permission failures stay manual and visible.
- **Networking:** peers attempt direct WebRTC connectivity. TURN can relay traffic when direct connectivity fails. The server does not configure a public STUN provider by default. Same-LAN, public-network and TURN behavior have different verification status.
- **Self-hosting:** the repository includes a Go signaling server, PostgreSQL persistence, Coturn, Caddy TLS proxy, Docker Compose configuration, migrations and backup/restore procedures.

The product is alpha software. The Windows CI workflow is configured to attach an unsigned portable x64 ZIP artifact; it requires an already installed WebView2 Runtime, stores app data in the current Windows user profile, and is not a signed formal Release. Opt-in Windows system-audio capture is implemented as an experimental host control, but native compilation, physical WASAPI capture and packaged WebView playback are not verified. The host can explicitly share up to two secondary displays per session as separate read-only streams alongside the primary; real multi-display capture, WebView rendering, rotated-display behavior, DPI mapping and device performance remain unverified. Clipboard synchronization requires an explicit toggle on each side plus local clipboard permission. Real-device/WebView transfer behavior, sustained high-resolution performance, physical input-to-display latency, a new-user installation on another PC, and public TURN operation remain unverified. See the [verification matrix](docs/verification-matrix.md), [known limitations](docs/known-limitations.md) and [architecture](docs/architecture.md).

Version 0.15.1 adds a five-section settings center with search, precise mouse sensitivity input, confirmed preference reset and visible save outcomes. Local storage failures retain usable in-memory preferences for the current run. See the [settings UX design and validation notes](docs/settings-ux-0.15.md).

When fresh controller feedback matches the active sender target, host capture and encoding frame-rate ceilings follow the viewer's measured presentation cadence with a small headroom. Stale or mismatched feedback falls back to the selected profile; physical Windows/WebView behavior and performance gains remain unverified.

Version 0.15 adds opt-in relative mouse capture for game camera control, a bounded coalescing path that preserves accumulated mouse deltas, a game-oriented encoder target, and fixed the draw-before-requestFrame ordering for partial desktop updates. The explicit game profile can request up to 1440p90 / 24 Mbps in Sharp and 900p90 / 12 Mbps in Balanced; sustained pressure can still lower the profile and native capture follows the selected sender frame-rate ceiling up to 90 fps. These are configured limits, not verified output. See [game-streaming research and acceptance notes](docs/game-streaming-research.md) and [Aliyun deployment](docs/aliyun-game-deployment.md). Physical game and real ECS/WAN behavior remain unverified. This version is video-only and the Windows SendInput mouse path is not physical HID/Raw Input, so it is not yet a complete game-streaming replacement.

Version 0.8 opens directly into a guest workspace and asks for login in a dismissible dialog when a protected feature is used. It adds custom window controls, responsive page layouts, local copyable feedback, bounded pointer retries and adaptation to sender queue pressure. Session creation/join now require an authenticated account on the server too; upgrade service and clients together. See [0.8 behavior and validation](docs/guest-workspace-0.8.md).

Version 0.9 adds the Android ARM64 controller APK for viewing and operating an approved Windows host. Configure your HTTPS signaling service in Android settings; phones and Windows hosts must use the same service. Build/install and verification limits are documented in [Android controller setup](docs/android-controller.md).

Version 0.7 refines the VelaMost-inspired light workspace, adds real local session summaries with opt-in retention, and presents bounded diagnostic trends with readable status hints. It also fixes zero-bandwidth adaptation and delayed pointer motion after releasing input. See [0.7 details](docs/workspace-refinement-0.7.md) and [validation](docs/validation-0.7.md).

Version 0.6 adds measured video diagnostics, host quality preferences, gradual quality changes, correlated heartbeat timeouts, negotiation deadlines, and latest-position mouse delivery. Read [communication and quality decisions](docs/communication-quality-0.6.md). The responsive workspace, themes and viewer controls are documented in [0.5 research](docs/research-and-decisions-0.5.md).

RemoteAssist provides two separate connection flows. In **My Devices**, an online Windows computer under the same account opens directly without a code. In **Remote Assist**, the host creates a one-time eight-digit control code and another signed-in user enters it to connect. The host stays visible and can end either session. Closing the client or signing out revokes capture/input. Escape pauses the viewer.

## Local Development

Use Node 24, Go, and the stable Rust Windows toolchain. Node 24 runs the TypeScript regression tests without another test runtime.

Install the frontend dependencies once with `npm ci`. Run the local service and the client in **two terminals**:

```powershell
# Terminal 1: local signaling service, kept in the foreground.
.\scripts\dev.ps1 -Mode Server
```

```powershell
# Terminal 2: the native Windows client (Desktop is the default mode).
.\scripts\dev.ps1
```

`Server` binds only to `127.0.0.1:8080` and uses in-memory accounts and devices. `Desktop` runs Tauri, which starts its own Vite frontend; it connects to the existing signaling service at `http://localhost:8080`. It does not launch another service. Stop a mode with Ctrl+C in its terminal. Commands run in the foreground and return their exit status; the script restores its environment changes and the caller's working directory on exit. The script also works from another directory when invoked by its absolute path.

For a LAN service, use the certificate-validated HTTPS setup in the [two-PC LAN runbook](docs/lan-two-pc-runbook.md). The separate `lan-test` debug installer and `-InsecureHttpTest` server mode send test credentials and tokens without transport encryption and are only for disposable, isolated tests.

For a browser-only UI preview, use `Browser` **instead of** `Desktop` in terminal 2, then open `http://127.0.0.1:1420`:

```powershell
.\scripts\dev.ps1 -Mode Browser
```

Both frontend modes use port 1420, so run only one at a time. Browser preview supports UI checks; Windows capture and remote input require the desktop client. To connect a frontend to an already deployed server, pass `-SignalingUrl https://your-signaling-domain.example`; this option applies only to `Desktop` and `Browser`. It does not configure a production server.

First launch opens the guest workspace. Protected actions show a closable login dialog. After registration or login, the client binds the current device and starts heartbeats; the Windows host is then available to devices under the same account.

### Local preview administrator

If `.local/admin-seed.json` already exists, `Server` loads it automatically on every start. The seed stores an Argon2id password hash, not a plaintext password; the script does not create, print, or overwrite it. `.local/` is excluded from Git. Keep the seed local: it is a preview account fixture, not a public deployment configuration.

Restarting this memory-backed service recreates the seeded administrator, but does **not** restore other registered accounts, device bindings, refresh tokens, or active sessions. Sign in again after a restart; the seeded account receives a new internal user ID, so previously retained per-account local history is not automatically attached to it. Without the seed file there is no automatically created administrator, and ordinary registration still works.

Public registration always creates the `user` role and keeps its normal minimum password requirement. Clients cannot request the `admin` role. The current administrator capability is the authenticated, read-only `GET /api/v1/admin/status` endpoint; there is no account-management console. The endpoint checks the stored role and disabled state on each request. Administrator status grants no cross-account device access or extra remote-control privileges.

The seed bootstrap is accepted only for a numeric loopback listener with in-memory storage. It is rejected for PostgreSQL or a public listener and refuses to overwrite or promote an existing conflicting account. For a persistent PostgreSQL deployment, an operator with a private bootstrap database URL set in the environment can explicitly promote an existing account with `go -C server run ./cmd/provision-admin -username operator -confirm PROMOTE_ADMIN`. The command never creates an account, changes a password, enables a disabled account, starts services or changes device ownership; it requires the exact confirmation and does not print the database URL. The `Server` development mode isolates itself from inherited deployment configuration, clearing database, TLS, signing-key, ICE/TURN and server-policy overrides while it runs, then restoring the caller's environment. It uses the local administrator seed only when the ignored seed file is present. Use the deployment procedure below for persistent server operation.

## Tests

```powershell
.\scripts\test.ps1
```

## Windows Package

### Build the Windows client

There is no published installer yet. A Windows x64 development build requires Node.js 24, Go 1.26.12 and the stable Rust MSVC toolchain. Point it at an HTTPS signaling service you control:

```powershell
.\scripts\package-windows.ps1 -SignalingUrl https://remoteassist.example.com
```

The unsigned NSIS installer is written under `src-tauri\target\release\bundle\nsis\`. Successful packaging refreshes adjacent `.sha256` files for both the portable executable and the matching installer. Verify the SHA-256 before sharing them. Windows may show an unknown-publisher warning because the project does not have a code-signing certificate.

To combine existing client builds with the self-hosted service into one first-use kit:

```powershell
.\scripts\package-self-hosted-bundle.ps1 -IncludeWindowsClient
```

This writes `src-tauri\target\release\RemoteAssist-Start-Windows-x64.zip`. Extract the full ZIP and open `Start-RemoteAssist.cmd` for package verification, service management, or an explicit client launch. `START-HERE.txt` covers configuration, sign-in, assistance, and recovery in Chinese. The packager checks both client checksum files; it does not rebuild or run the client or deploy services. The CI `windows-installer` job also uploads the `RemoteAssist-Start-Windows-x64` artifact, pairing the client and service from that workflow's checkout. Docker deployment, trusted HTTPS, and two-computer media/input checks still require an operator's real environment.

For a CI download, use the same branch and run-selection steps in [Quick start](#quick-start). Service menu option **15** shows the configured HTTPS address to enter on both clients; option **0** returns to the first-use menu. The package checksum detects file changes but does not authenticate its publisher. Docker deployment, trusted HTTPS, and two-computer media/input checks still require an operator's real environment.

## Public Server Deployment

```powershell
Copy-Item deploy/.env.example deploy/.env
notepad deploy/.env
./scripts/verify-deploy-config.ps1
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait postgres
docker compose --env-file deploy/.env -f deploy/docker-compose.yml build signaling
docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps signaling-migrate
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --no-build
```

Do not hardcode TURN credentials in source. Put deployment secrets only in `deploy/.env` or equivalent server environment variables.

TURN is optional for computers that can establish a direct connection, including typical same-LAN tests. When direct connectivity is blocked, configure your own Coturn service and advertise it through `TURN_URLS`. Keep `TURN_SECRET` private. The server issues short-lived TURN credentials to authenticated clients. Do not treat a successful signaling health check as evidence that a TURN allocation or media path works.

Version 0.4 changes the signaling authentication protocol. Upgrade the server and both clients together; build the Windows package with your actual HTTPS signaling domain. Example-domain packages only validate packaging and cannot connect to your server.

Version 0.6 clients use correlated DataChannel heartbeat probes; upgrade both endpoints to 0.6 together. The existing 0.4+ signaling server protocol remains compatible.

See [research and decisions](docs/research-and-decisions-0.4.md) for the WebRTC standards, Sunshine behavior, and recent papers behind the changes, and [validation](docs/validation-0.4.md) for the real-browser loopback test and its limits.

## Safety Boundaries

RemoteAssist does not provide remote shell, script execution, silent install, hidden operation, default autostart, UAC bypass, Defender evasion, credential capture, key logging, or post-session capture.

## License and third-party notices

RemoteAssist-authored project code is available under Apache-2.0. This grant does not replace the separate licenses that apply to third-party libraries, images, build tools or runtime components. Review [LICENSES.md](LICENSES.md) before redistributing binaries or container images. Release artifacts must include any notices and source offers required by their components.
