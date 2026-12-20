# Media Foundation H.264 MFT probe

By default this standalone Windows utility only enumerates hardware-flag H.264 MFTs, activates candidates, and negotiates 1280×720 NV12 input with H.264 output. For an asynchronous NVIDIA transform it creates a D3D11 device on the NVIDIA adapter, creates and resets an `IMFDXGIDeviceManager`, sends `MFT_MESSAGE_SET_D3D_MANAGER`, and sets `MF_TRANSFORM_ASYNC_UNLOCK` before type negotiation. It submits zero samples, reads zero output samples, and is not linked to the RemoteAssist capture or WebRTC path. The current host reports the same adapter LUID for the production primary display and the NVIDIA probe device, but these are distinct D3D11 device objects and no capture surface is shared.

Run from the repository root in a Windows PowerShell session with a stable MSVC Rust toolchain installed:

```powershell
cargo +stable check --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc
cargo +stable run --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc
```

`MFT_ENUM_FLAG_HARDWARE` candidates, activation, D3D manager binding and accepted media types identify a possible native path only. They do not prove that the GPU executed an encoded frame, that the candidate avoids CPU copies, or that it connects to WebRTC. Do not report this probe as hardware-encoding or performance evidence. A later frame-output experiment must separately verify the selected GPU engine and compare against the browser/WebRTC path.

## Optional synthetic GPU surface preflight

```powershell
cargo +stable run --locked --offline --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc -- --surface-preflight
```

The explicit flag additionally checks a possible BGRA-to-NV12 bridge on the **same probe D3D11 device** used by the NVIDIA manager:

- Checks BGRA input, NV12 output and full-range RGB BT.709 to studio-range YCbCr BT.709 conversion support.
- Allocates GPU-only 1280×720 textures, clears the BGRA input to synthetic opaque black, disables automatic video enhancements and submits one `VideoProcessorBlt`. No desktop pixels are read.
- Requires D3D feature level 11.0 or higher so the event-query completion fence covers video-processor blits, waits at most two seconds for that query, then wraps the NV12 texture using `MFCreateDXGISurfaceBuffer`. Canonical COM identity and subresource checks require the wrapper to return the original texture and device.
- Reports the last attempted stage on stdout; unsupported capabilities, missing devices, conversion, completion or identity failures return a nonzero exit code. The default no-flag run does not allocate or convert these surfaces.

This path performs no CPU pixel map, no encoder input/output submission and no network operation. A successful command demonstrates a completed synthetic conversion command and same-texture MF wrapping, **not** pixel-value/color-fidelity verification, MFT acceptance of an input surface, hardware encoding, production capture-device sharing, measured zero-copy end-to-end behavior or a latency/FPS improvement. The production capture device still uses a different device object and its existing staging/IPC/browser pipeline is unchanged. This preflight currently requires the NVIDIA probe device and Windows 10+ video interfaces; it does not silently select another GPU.

API contracts: [format/colorspace support](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_1/nf-d3d11_1-id3d11videoprocessorenumerator1-checkvideoprocessorformatconversion), [video processing](https://learn.microsoft.com/en-us/windows/win32/api/d3d11/nf-d3d11-id3d11videocontext-videoprocessorblt), [DXGI surface buffers](https://learn.microsoft.com/en-us/windows/win32/api/mfapi/nf-mfapi-mfcreatedxgisurfacebuffer).
