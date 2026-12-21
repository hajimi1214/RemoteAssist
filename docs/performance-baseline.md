# Performance Baseline

## Native NV12 capture transport

Supported even-sized SDR displays now use same-device D3D11 Video Processor BGRA-to-BT.709 NV12 conversion before CPU map. The NV12 staging planes travel over the existing native-to-WebView Tauri packet path and WebGL uploads Y plus interleaved UV planes, then converts to RGB for the existing CanvasCaptureMediaStreamTrack/browser WebRTC encoder. Odd dimensions, HDR/scRGB, unsupported conversion capability or processing failures use the existing BGRA path. Damage rectangles expand to even chroma boundaries and merge to one bounded box; large coverage falls back to a full frame. Pixel format changes always start with a full baseline.

For the maximum accepted 33,177,600 pixels, packed NV12 packet payload is 49,766,400 bytes versus 132,710,400 BGRA bytes before packet headers: a theoretical 62.5% reduction in copied pixel payload. This is an arithmetic estimate, not measured GPU-to-CPU transfer time, IPC throughput, end-to-end latency, WebRTC bitrate or image quality. One explicit operator-only Windows x64 Desktop Duplication smoke at 2560×1600 completed 12 requests: 10 empty timeouts and two full pixel frames, one NV12 and one BGRA; payload and format-adjusted raw equivalent both totaled 22,528,040 bytes. This near-idle sample is not a throughput comparison; sustained NV12 behavior, fallback cause, color fidelity and performance impact remain NOT VERIFIED.

## Current engineering run — 2026-11-25

Source baseline `2e4806f57ecef4bc295a6cdda2e9639a930443a8`, local branch `codex/overnight-engineering-hardening`; initial worktree clean. Host OS Windows 11 x64. Primary output 2560×1600 SDR. Installed GPUs AMD Radeon 780M and NVIDIA RTX 4060 Laptop GPU.

M28 follow-up source state continues from commit `bd9334c8daeeccec4d81157330d575aec89e9fa7`. It adds capability-gated, asynchronous WebGL GPU timing and updates Go/Rust dependency versions after advisory scans. No release version change or push was made.

M30 follow-up adds one-click direct-device entry and full-window control, and limits each DXGI acquire wait to the sender frame interval. It changes request scheduling but does not itself demonstrate a measured latency or sustained-FPS improvement.

M30 follow-up on 2026-11-26 changes the automatic encoder policy startup from `Sharp` to `Balanced`. For a 3840×2160 source, the configured initial bitrate ceiling changes from 40 Mbps to 20 Mbps. The policy still uses measured WebRTC headroom before upgrading, while a manually selected sharp profile keeps its previous ceiling. This is a bounded startup-load change; no physical before/after session was measured.

A same-browser Chromium WebRTC loopback then observed the initial Balanced HostPeer profile before a controller-selected game profile. For the synthetic 640×360 source, the game target ceiling was 1,120 kbps. A separate generated-canvas preview confirmed the viewer filled a 1280×720 viewport and auto-enabled input after video metadata. These checks cover browser behavior only, not a physical Windows session.

### DXGI request samples

Two opt-in smokes on 2026-11-26 failed before receiving a frame. In each, `DuplicateOutput1` rejected the preferred BGRA format with `DXGI_ERROR_UNSUPPORTED (0x887A0004)`; the `DuplicateOutput` compatibility fallback returned `E_ACCESSDENIED (0x80070005)`. The smoke wrote no pixels. A read-only `OpenInputDesktop` probe also failed with Win32 access denied (5), so the test runner cannot access the interactive desktop. These runs are FAIL for the runner and do not classify a user-launched desktop client. Further capture attempts await an accessible interactive desktop.

The explicit visible smoke pulls one DXGI frame at a time, validates the packet, and reports numeric counters only. It never writes or prints pixel data. Request-window throughput is a sequential native request burst, not negotiated WebRTC FPS. Native response time includes DXGI acquire/wait, D3D11 copy/map, packet assembly and Tauri IPC response.

| Scene | Pixel frames | Full / delta | Delta regions | Packet bytes / full equivalent | Request window / request rate | Pixel FPS during burst | Reply P50/P95/P99/max |
|---|---:|---:|---:|---:|---:|---:|---:|
| Visible animated UI pattern, 120 pulls | 120 | 1 / 119 | 359 total, 119 multi-region packets | 338,778,700 / 1,966,082,400, 82.8% fewer | 512.8ms / 234.0 requests/s | 234.0 | 3.99 / 5.15 / 5.90 / 18.77ms |
| Ambient desktop after pattern closed, 30 pulls | 3 | 1 / 2 | 3 total, 1 multi-region packet | 18,887,416 / 49,152,060, 61.6% fewer | 1,338.1ms / 22.4 requests/s | 2.2 | 46.35 / 50.99 / 51.13 / 51.13ms |

The synthetic UI sample is not a game or sustained stream test. The ambient run still contained incidental desktop activity, so it is not a strictly static image. A prior quiet-window run yielded 30 empty timeout responses and zero pixel frames. This is expected when DXGI sees no changed pixels; zero changed-frame FPS is not a capture failure. None of these runs provides an optimization A/B comparison.

### Outbound STUN UDP smoke — 2026-11-26

Before public STUN was removed from the server default, five RFC 5389 Binding Requests to `stun.l.google.com:19302` returned valid transaction-matched responses. Probe RTT samples were 188, 187, 203, 203 and 188 ms (median 188 ms, max 203 ms). This verifies only this machine's direct path to that public STUN endpoint. It is not WebRTC peer RTT, a selected candidate pair, TURN validation or input-to-display latency. The current server sends STUN URLs only when `STUN_URLS` is explicitly configured.

An earlier smoke implementation logged DXGI format details for each smoke frame. Console redraws contaminated that run, producing a full-frame-only sample; it is excluded from the table. Format logging is now separately gated by `REMOTEASSIST_CAPTURE_FORMAT_DEBUG=1` and emits only when the source format changes. The normal smoke flag no longer enables format logging.

### Capture and presentation diagnostics

- The capture window tracks requests, pixel frames, full/delta packets, dirty-region count, cursor-only packets, empty timeout responses and failed pulls. Summaries are bounded and ride the existing authenticated two-second heartbeat.
- Initial DXGI acquisition still follows the sender frame interval; after the first frame, steady capture uses a bounded 100 ms `AcquireNextFrame` wait rather than waking at the sender FPS while idle. [Microsoft documents](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgioutputduplication-acquirenextframe) desktop bitmap and hardware pointer changes as frame-ready events, while noting waits are not cancellable; the bound also caps stop-signal polling during idle. This is a scheduling change, not a measured IPC reduction or latency improvement. No controlled performance A/B or physical input-to-display measurement has been performed.
- Automatic sessions now begin at the balanced sender profile. The 4K configured ceiling is 20 Mbps, half the former sharp startup ceiling of 40 Mbps. Configured ceilings are not observed throughput or achieved FPS. No two-PC comparison is available yet.
- Capture response and WebGL parse/draw-command submission P50/P95 are available after 10 samples. P99/max are withheld until 100 samples. The reported draw metric is CPU-side command submission; it is not a GPU timestamp.
- When `EXT_disjoint_timer_query` is exposed, GPU upload/draw execution is sampled once per 30 drawn pixel updates, with a maximum of eight pending queries. Results are read only after availability is reported. P50/P95 require 10 GPU results; P99/max require 100. Unsupported, disjoint, malformed or missing samples stay unavailable. No packaged WebView2 runtime sample was captured in this turn.
- The receiver reports WebRTC decoded FPS and optional `requestVideoFrameCallback` cadence separately. The callback summary is computed at most four times per second from a 2-second bounded window. It does not measure panel scanout.
- A copyable diagnostic report exports the current metrics using a field whitelist. It omits credentials, candidate addresses, session identifiers, image/video data and input contents. The clipboard action itself has unit coverage for serialization, while packaged-client clipboard permission/behavior has not been verified.
- A sample with a reset counter, zero sample window, stale callback or unavailable browser API remains unavailable. No missing value is rewritten as zero.

### GPU timer-query capability smoke

On 2026-11-25, a standalone WebGL 1 page in the installed Playwright Chromium browser used valid shaders and 100 triangle draw calls inside one `EXT_disjoint_timer_query` interval. Chromium reported the NVIDIA GeForce RTX 4060 Laptop GPU through ANGLE/Direct3D 11, the timer-query extension was available, the result was not disjoint, and `gl.getError()` returned `NO_ERROR`. This one smoke query returned 1.090336 ms and became available after two polls. It establishes that the Chromium runtime/driver pair can return a valid asynchronous query. It is not a RemoteAssist WebView2 runtime measurement, an A/B benchmark, or a sustainable-workload latency sample.

### Media path and encoder feasibility

The existing BGRA fallback remains DXGI Desktop Duplication → D3D11 staging texture → CPU map and BGRA packet → Tauri IPC → WebGL texture upload/draw → `CanvasCaptureMediaStreamTrack` → browser-managed WebRTC encoding. Damage metadata chooses bounded non-overlapping delta packets with cost-checked full-frame fallback. scRGB HDR is tone-mapped to SDR on CPU; supported SDR may use the native NV12 transport described above.

`getStats()` now records the negotiated codec and browser-reported encoder/decoder implementation when exposed. The host reports an RTX 4060 Laptop GPU and Radeon 780M. Production sessions still use browser-managed WebRTC encoding; there is no native encoder integrated into the DXGI/Tauri production path. The isolated Windows Media Foundation probe uses `MFT_ENUM_FLAG_HARDWARE` and stops after activation, D3D manager binding and type negotiation; it submits no frames. Five NV12→H.264 candidates were found. The NVIDIA H.264 Encoder MFT is async; after binding an `IMFDXGIDeviceManager` backed by a D3D11 device on the RTX 4060 and setting `MF_TRANSFORM_ASYNC_UNLOCK`, 1280×720 types negotiated successfully. The primary-display capture adapter and probe device report the same LUID `00000000:0001148d`; the COM D3D11 devices are separate and no texture is shared. A synchronous H264 Encoder MFT also negotiated. Two AMD candidates failed activation. An earlier temporary synchronous-MFT experiment emitted 119 output samples (248,583 H.264 bytes) from 120 synthetic inputs, but did not exercise the NVIDIA async MFT and did not establish physical GPU-engine use. `nvidia-smi` showed zero encode sessions; no per-process GPU VideoEncode sample was captured. Actual hardware selection, zero-copy behavior, performance benefit and production/WebRTC integration remain UNVERIFIED.

Source-document feasibility review found that NVENC can register/map externally allocated DirectX input textures, Intel VPL can import shared D3D11 surfaces and allows copy fallback, AMD AMF exposes low-latency modes and DirectX memory selection, and Media Foundation H.264 uses a defined NV12/I420/YUY2 input set. None verifies adapter interoperability or selected hardware on this machine. The current path uses D3D11 staging-to-CPU, then BGRA over Tauri IPC, WebGL upload, Canvas and browser WebRTC encode. An NVENC adapter different from the Desktop Duplication device could add cross-adapter transfer costs. Preserving WebRTC congestion handling and a tested software fallback remains a design requirement for any later prototype. No encoder implementation, codec preference or frame protocol was changed in this research step. [NVIDIA Video Codec SDK guide](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.1/nvenc-video-encoder-api-prog-guide/index.html), [AMD AMF encoder header](https://github.com/GPUOpen-LibrariesAndSDKs/AMF/blob/master/amf/public/include/components/VideoEncoderVCE.h), [Intel VPL shared surfaces](https://intel.github.io/libvpl/latest/programming_guide/VPL_prg_surface_sharing.html), [Intel VPL hardware acceleration](https://intel.github.io/libvpl/latest/programming_guide/VPL_prg_hw.html), [Media Foundation H.264 encoder](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder).

The preceding no-code-change statement describes that source-document review only. The separate MFT utility above is development tooling: it does not encode samples or touch the production capture, media or signaling path.

The optional `--surface-preflight` command additionally completed six synthetic 1280×720 solid-color BGRA→studio-range BT.709 NV12 `VideoProcessorBlt` operations on one of two distinct D3D11 devices created from the same local RTX 4060 adapter. Black, white, gray, red, green and blue center samples matched expected Y/U/V values (16/128/128, 235/128/128, 126/128/128, 63/102/240, 173/42/26 and 32/240/118) within ±3. Both devices reported `ExtendedResourceSharing` and `ExtendedNV12SharedTextureSupported`. The NV12 texture used an NT shared handle with read-only import rights and keyed-mutex handoff, was imported into the other device, then wrapped with `MFCreateDXGISurfaceBuffer`; the wrapper returned the same imported texture/device identities and subresource 0. One unsubmitted `IMFSample` container retained that same DXGI buffer/texture; the MFT's stream-info flags and sizes were queried after media-type negotiation, but `ProcessInput` and `ProcessOutput` remained uncalled. After binding the manager, its temporary `LockDevice` returned the same canonical D3D11 COM identity as the NV12 sample target, then released the lock and handle. Feature-level 11 event queries fenced the blits before mutex handoffs. The isolated package built and ran using `cargo +stable run --locked --offline --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc -- --surface-preflight`. This establishes a synthetic same-adapter cross-device resource roundtrip, six solid-color samples, MF sample-container identity and manager-device identity only: no desktop acquisition, full-gamut color proof, MFT input acceptance, encoded output, cross-process handoff or WebRTC transmission occurred. The production capture device remains separate; hardware encoding, end-to-end zero-copy behavior and performance benefit remain NOT VERIFIED.

The GPU timer measures asynchronous GPU execution between the timer-query markers, including upload/draw commands issued inside that interval. It does not measure physical scanout, browser WebRTC encoding, network time or input-to-display latency. Hardware encoding, sustained 1440p60/4K60 output and optical input-to-display delay remain UNVERIFIED. Timer query semantics are documented by [MDN](https://developer.mozilla.org/en-US/docs/Web/API/EXT_disjoint_timer_query).

## Current automated and build results

- Frontend: `npm test` PASS, 122/122. `npm run build` PASS.
- Go server: `go test ./...`, `go vet ./...`, and `go build ./cmd/signaling` PASS.
- Go module cache: `go mod verify` PASS for the modules already downloaded.
- Rust: `cargo fmt --check`, `cargo check --locked`, and `cargo test --locked` PASS. 25 tests passed and one visible-desktop smoke test is ignored by default.
- Go Race: `go test -race ./...` PASS on Go 1.26.11 using a temporary LLVM-MinGW compiler with `CGO_ENABLED=1`.
- Go symbol advisory scan: `govulncheck ./...` PASS, no reachable vulnerabilities after dependency updates.
- Rust advisory scan: PASS, zero vulnerabilities after updating `url` 2.5.9, `cookie` 0.18.3 and `rustix` 1.1.6. Three informational warnings remain for unmaintained transitive crates and Linux GTK `glib` soundness.
- PostgreSQL migrations 001–003: PASS through the Go migration runner against PostgreSQL 18.2 on loopback. Production/Compose PostgreSQL remains UNVERIFIED.
- Explicit DXGI smoke: PASS for the animated pattern with `REMOTEASSIST_CAPTURE_REQUIRE_FRAME=1`. Empty/static scene results are reported as empty responses, not as fabricated throughput.
- Compose syntax: `docker compose --env-file deploy/.env.example -f deploy/docker-compose.yml config --quiet` PASS. This does not validate an actual deployment.
- Full deployment config verifier: PASS with a removed temporary fixture. It checked required settings, exact origins, public TURN address, subnet/port-range invariants, Compose interpolation and Coturn arguments. No live deployment was exercised.
- `npm audit`: PASS, zero reported vulnerabilities.
- Fresh scans on 2026-11-26: `govulncheck v1.10.0` on Go 1.26.11 reports no reachable vulnerabilities; `cargo-audit 0.23.0` loads 1,568 advisories and exits successfully with three allowed warnings. `npm audit` reports zero vulnerabilities in the preceding result.
- Rust advisory remediation updated `url`, `cookie` and `rustix` in the lockfile. No GPU timer or runtime vendor SDK dependency was added.
- Windows x64 NSIS Release installer: PASS, 2,434,731 bytes, SHA-256 `B69ACE2BE21927E2EF9A9022AF579AA23FA42B1885D63335E9DB03539E05F685`, `NotSigned`.
- Portable Windows EXE: PASS, 10,602,496 bytes, SHA-256 `0A7119F3FE9542BD958B72F1E100D671DADDC39FFCCA9F4B8AD2021E1108DBD0`, `NotSigned`.
- LAN test NSIS installer: PASS, 3,226,303 bytes, SHA-256 `F7D071B86AD8E36CFB32CC5A37F4AF14D2DB574C0F088F6B3A0E5DB4EE627BA8`, configured for the test host's LAN signaling service on port 8080. Generated Tauri CSP and JavaScript target only that private HTTP/WS origin, IPC and loopback.
- Release artifacts contain no production signaling domain. They build and package successfully but need a configured HTTPS service before operational use.

## Verification gaps

- Go Race and Go advisory scans passed on the upgraded local Go toolchain. The temporary cross-compiler is not part of the product or repository.
- Go 1.26.11 follow-up on 2026-11-26: normal Go tests, Vet, signaling build, module verification, and fresh `go test -race -count=1 ./...` passed. The Race run used the preserved temporary LLVM-MinGW compiler with environment changes scoped to the command.
- Strict Clippy with `-D warnings` failed on five existing lint categories: test-module placement, two metadata modulo checks, one helper argument count, and two platform-cfg return expressions. This command is not an established CI gate and no functional test failed.
- Cargo audit reported three informational Rust advisories after fixing all vulnerabilities. The `glib` soundness advisory is limited to GTK's Linux target and is not in the Windows target dependency graph. The two unmaintained crates are transitive build/runtime dependencies with no fixed version currently offered by RustSec.
- No physical RemoteAssist session, two-account code session, public DNS/TLS, TURN UDP/TCP, weak-network run, 30-minute session, or route-change recovery was tested. The test host's private address is omitted here; Windows classified its network as Public. Final process cleanup stopped two pre-existing project test listeners bound to a stale LAN address on ports 8080 and 8090. An unrelated loopback development service remains active.
- LAN reachability recheck on 2026-11-26: the peer PC responded to ICMP but its ports 8080/8090 were closed; another test PC did not respond to ICMP. The test host had no current 8080/8090 listener.
- Subsequent LAN setup started signaling on the test host's port 8080 and installer serving on port 8090. Local health/download requests returned 200; peer-to-host TCP reachability remains unverified.
- Final listener check confirms those two intended services are still available; the package endpoint reports 3,229,002 bytes. The temporary browser/dev server used for UI entry tests is closed.
- Refreshed unsigned package after HRESULT logging: 3,226,303 bytes, SHA-256 `F7D071B86AD8E36CFB32CC5A37F4AF14D2DB574C0F088F6B3A0E5DB4EE627BA8`. A full local HTTP download matched the artifact hash. At the time, services were local helpers bound only to the test host; peer-PC connectivity remained UNVERIFIED.
- No sustained WebView2 encoder selection/FPS, actual monitor scanout, 4K game capture or physical input-to-photon P50/P95 was measured. A synchronized optical measurement is required for input-to-display latency.

## Historical repository baseline

The prior repository record measured a different 2560×1600 sample with 120 packets, 1 full and 119 delta, and approximately 97.3% less payload than full-frame equivalents. Prior package hashes and test counts in earlier sections of `STATUS.md` describe their recorded source revisions and are historical, not this run's build output.

## Current workspace DXGI smoke

An explicit visible-desktop smoke on a 2560×1600 Windows primary output captured 120 requested frames (2 full, 118 delta, 0 empty timeouts). It transferred 646,456,864 packet bytes versus 1,966,082,400 full-frame-equivalent bytes, with DXGI reply P50/P95/P99/max of 4.05/8.28/11.33/501.84 ms. The 1,095 ms request window yielded about 109.6 sequential capture replies per second; this is a short native Desktop Duplication burst, not a sustained video frame rate or WebRTC performance result. It does not establish input-to-display latency, an A/B speedup, 90 fps operation, or behavior on another GPU. No frame pixels were retained.
