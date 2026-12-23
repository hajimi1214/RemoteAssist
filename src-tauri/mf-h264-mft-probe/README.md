# Media Foundation H.264 MFT probe

The default no-argument run only enumerates hardware-flag H.264 MFTs, activates candidates, and negotiates 1280×720 NV12 input with H.264 output. For an asynchronous NVIDIA transform it creates a D3D11 device on the NVIDIA adapter, creates and resets an `IMFDXGIDeviceManager`, sends `MFT_MESSAGE_SET_D3D_MANAGER`, verifies that a short `LockDevice` returns the same D3D11 COM identity, and sets `MF_TRANSFORM_ASYNC_UNLOCK` before type negotiation. It reports raw and named input/output stream flags, sizes and alignments while preserving unknown flag bits. The default run submits zero samples to any MFT and reads zero output samples. The separate `--surface-preflight` mode also submits zero samples; only the explicit `--encode-synthetic` mode submits a synthetic sample. No mode is linked to the RemoteAssist capture or WebRTC path. The current host reports the same adapter LUID for the production primary display and the NVIDIA probe device, but these are distinct D3D11 device objects and no capture surface is shared.

When `--encode-synthetic` reaches `ProcessOutput`, the probe follows the negotiated output-stream allocation flags: an MFT that provides samples receives a null output sample; a caller-allocated stream receives a Media Foundation buffer sized and aligned from `MFT_OUTPUT_STREAM_INFO` (including the API's alignment-mask conversion). It reads per-stream status from `MFT_OUTPUT_DATA_BUFFER.dwStatus` and compares the enum values exactly as required by Media Foundation, accumulates output through `MFT_OUTPUT_DATA_BUFFER_INCOMPLETE` batches until the asynchronous drain-complete event, treats `MF_E_TRANSFORM_NEED_MORE_INPUT` as an empty drain result, and fails explicitly if the fixed negotiated output format changes or the MFT announces additional streams. This probe still does not feed encoded frames into RemoteAssist or WebRTC.

Run from the repository root in a Windows PowerShell session with a stable MSVC Rust toolchain installed:

```powershell
cargo +stable check --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc
cargo +stable run --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc
cargo +stable run --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc -- --encode-synthetic
```

## Run the GitHub Actions artifact on Windows

From the `desktop-windows` job for the desired commit, download the `RemoteAssist-mf-h264-mft-probe-<commit SHA>` artifact and extract it on a Windows host with an NVIDIA GPU. The artifact is retained for 7 days. From the extracted artifact root, run the included executable in Windows PowerShell:

```powershell
$probe = '.\target\x86_64-pc-windows-msvc\release\mf-h264-mft-probe.exe'
& $probe
& $probe --surface-preflight
& $probe --encode-synthetic
```

The first two commands enumerate candidates and run the optional surface preflight; only the last command explicitly opts in to submitting one synthetic sample. The Actions runner compiles the executable but does not run it against a GPU, so a successful artifact build does not establish that a real GPU MFT or encoding succeeds. This isolated probe is not connected to the production capture or WebRTC send path.

The opt-in encode-synthetic mode creates the synthetic cross-device NV12 sample described below, submits exactly one sample to the NVIDIA H.264 MFT, consumes its asynchronous events, drains output, and requires both non-zero encoded bytes and a valid Annex B H.264 VCL NAL (NAL unit type 1 through 5) with payload following its header. SPS/PPS parameter sets or a VCL start code/header alone do not count as an encoded picture. It never acquires desktop frames or sends network traffic and is not connected to production capture, WebRTC, Tauri IPC or WebView. Even if output bytes are produced, physical GPU Video Encode engine execution, end-to-end zero-copy, WebRTC integration and latency/throughput improvement remain NOT VERIFIED. The default and surface-preflight modes submit no sample to the encoder.

`MFT_ENUM_FLAG_HARDWARE` candidates, activation, D3D manager binding and accepted media types identify a possible native path only. They do not prove that the GPU executed an encoded frame, that the candidate avoids CPU copies, or that it connects to WebRTC. Do not report this probe as hardware-encoding or performance evidence. A later frame-output experiment must separately verify the selected GPU engine and compare against the browser/WebRTC path.

## Optional synthetic GPU surface preflight

```powershell
cargo +stable run --locked --offline --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc -- --surface-preflight
```

The explicit flag additionally checks a synthetic BGRA-to-NV12 bridge between **two distinct D3D11 devices created on the same NVIDIA adapter**. The target device is the same probe device that the later MFT capability check binds to its DXGI device manager:

- Checks BGRA input, NV12 output and full-range RGB BT.709 to studio-range YCbCr BT.709 conversion support.
- Requires both `D3D11_FEATURE_DATA_D3D11_OPTIONS.ExtendedResourceSharing` and `D3D11_FEATURE_DATA_D3D11_OPTIONS4.ExtendedNV12SharedTextureSupported` on both devices before allocating the shared NV12 texture. The source writes through its original texture object; the imported NT handle requests read-only access.
- Allocates GPU-only 1280×720 BGRA input and NV12 output textures on a separate source device. The output is created with `D3D11_RESOURCE_MISC_SHARED_NTHANDLE` and `D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX`.
- Clears the BGRA input to synthetic opaque black, holds keyed-mutex key 0 while issuing one video-processor blit, waits at most two seconds for a D3D11 event query on the source context, then releases key 1. No desktop pixels are read.
- Imports the NV12 resource into the target device with `OpenSharedResource1`, acquires key 1, and wraps that imported resource with `MFCreateDXGISurfaceBuffer`. The texture dimensions/format and canonical COM identity/device/subresource are checked; the keyed mutex is released back to key 0.
- Creates one `IMFSample` container and adds the DXGI surface buffer. In `--surface-preflight` mode, `GetBufferByIndex` is checked to return the same `IMFMediaBuffer` and imported texture; no `IMFTransform::ProcessInput` or `ProcessOutput` call occurs. In `--encode-synthetic` mode, the same synthetic sample is instead submitted once to the NVIDIA MFT. The stream flags describe buffer requirements and sample ownership only, not GPU execution or zero-copy encoding. The device-manager check opens a temporary manager handle, locks the device, compares canonical COM identity, then unlocks and closes through explicit and RAII cleanup.
- Reports the last attempted stage on stdout; unsupported sharing, missing devices, conversion, completion, mutex or identity failures return a nonzero exit code. The default no-flag run does not allocate or convert these surfaces.

The `--surface-preflight` path performs six CPU readbacks of synthetic solid-color NV12 output and checks center samples: black 16/128/128, white 235/128/128, gray 126/128/128, red 63/102/240, green 173/42/26 and blue 32/240/118 (Y/U/V, each within ±3); no desktop pixels are mapped. It performs no encoder sample submission/output and no network operation. A successful surface preflight demonstrates six synthetic color points, same-adapter cross-device resource import, MF buffer/sample-container identity and MFT stream-info availability, **not** full-gamut color fidelity, MFT acceptance of the unsubmitted sample, physical hardware-engine execution, cross-process transfer, production capture-device sharing, measured end-to-end zero-copy behavior or a latency/FPS improvement. The separate `--encode-synthetic` mode is experimental and is not verified until its Windows-target compile and synthetic output run succeed. Neither mode changes the production device, staging/IPC/browser pipeline. These preflights currently require the NVIDIA probe device and Windows 10+ D3D11.1 shared-resource APIs; they do not silently select another GPU.

API contracts: [shared texture flags](https://learn.microsoft.com/en-us/windows/win32/api/d3d11/ne-d3d11-d3d11_resource_misc_flag), [D3D11.1 extended resource sharing](https://learn.microsoft.com/en-us/windows/win32/direct3d11/direct3d-11-1-features), [NV12 sharing feature flag](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_4/ns-d3d11_4-d3d11_feature_data_d3d11_options4), [shared handle creation](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgiresource1-createsharedhandle), [cross-device import](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_1/nf-d3d11_1-id3d11device1-opensharedresource1), [format/colorspace support](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_1/nf-d3d11_1-id3d11videoprocessorenumerator1-checkvideoprocessorformatconversion), [video processing](https://learn.microsoft.com/en-us/windows/win32/api/d3d11/nf-d3d11-id3d11videocontext-videoprocessorblt), [DXGI surface buffers](https://learn.microsoft.com/en-us/windows/win32/api/mfapi/nf-mfapi-mfcreatedxgisurfacebuffer).
