# Media Foundation H.264 MFT probe

This standalone Windows utility only enumerates hardware-flag H.264 MFTs, activates candidates, and negotiates 1280×720 NV12 input with H.264 output. For an asynchronous transform it sets `MF_TRANSFORM_ASYNC_UNLOCK` before type negotiation. It submits zero samples, reads zero output samples, and is not linked to the RemoteAssist capture or WebRTC path.

Run from the repository root in a Windows PowerShell session with a stable MSVC Rust toolchain installed:

```powershell
cargo +stable check --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc
cargo +stable run --locked --manifest-path src-tauri/mf-h264-mft-probe/Cargo.toml --target x86_64-pc-windows-msvc
```

`MFT_ENUM_FLAG_HARDWARE` candidates, activation, and accepted media types identify a possible native path only. They do not prove that the GPU executed an encoded frame, that the candidate avoids CPU copies, or that it connects to WebRTC. Do not report this probe as hardware-encoding or performance evidence. A later frame-output experiment must separately verify the selected GPU engine and compare against the browser/WebRTC path.
