# Isolated native H.264/WebRTC RTP probe

This stand-alone Windows x64 Rust binary checks the first boundary after a hypothetical native H.264 encoder: an already-formed, synthetic Annex-B access unit entering the official webrtc-rs track API and arriving at a second native peer as RTP. It does not call a Media Foundation transform, encode/decode video, capture the desktop, or touch the application connection path.

## Repeat the loopback check

From the repository root in PowerShell:

    $probe = Join-Path (Get-Location) 'src-tauri/native-h264-webrtc-probe'
    $scratch = Join-Path $probe '.probe-work'
    $env:CARGO_HOME = Join-Path $scratch 'cargo-home'
    $env:CARGO_TARGET_DIR = Join-Path $scratch 'target'
    $env:TEMP = Join-Path $scratch 'tmp'
    $env:TMP = $env:TEMP
    New-Item -ItemType Directory -Force -Path $env:CARGO_HOME, $env:TEMP | Out-Null
    cargo fetch --locked --target x86_64-pc-windows-msvc
    cargo test --locked --offline --manifest-path (Join-Path $probe 'Cargo.toml') --target x86_64-pc-windows-msvc -j 1
    cargo run --locked --offline --manifest-path (Join-Path $probe 'Cargo.toml') --target x86_64-pc-windows-msvc -j 2

The probe restricts the webrtc-rs setting engine to UDPv4 and the IPv4 loopback address, disables ICE mDNS, and checks both generated SDP host candidates and each selected ICE pair against 127.0.0.1. Negotiated H.264 is limited to payload type 102, 90,000 Hz, and packetization mode 1. The scenario verifies a synthetic 2,405-byte Annex-B IDR fragmented as FU-A, followed by two single-packet Annex-B access units; at the receiver it checks reconstructed bytes, RTP sequence continuity, marker boundaries, and 90 kHz timestamp deltas [3600, 1800].

The access units are deliberately synthetic byte sequences, not independently generated or claimable as decodable pictures. A passing RTP check proves packetization, transport, and timestamp behavior only; it establishes neither successful H.264 decoding, Media Foundation/MFT output, hardware/GPU encoding, production integration, nor real-device/TLS behavior.

## Accept one exported MFT access unit

The RTP probe accepts one bounded Annex-B input unit with --annex-b <path>. It checks file metadata and caps the actual read at 16 MiB plus one sentinel byte, rejecting a file that grows beyond the limit during the read. The receiver must reconstruct the accepted bytes exactly before the probe reports success; one or more RTP packets are accepted for that first access unit, with marker and sequence continuity still checked. The loop is bounded at 17,000 packets per access unit. For webrtc-rs 0.17.5 the probe pins a 1,200-byte outbound MTU; the estimate budgets at most 1,000 NAL bytes per packet, leaving 200 bytes for RTP/FU headers and safety margin. Before opening the peer connection, it estimates packet count by summing ceil(NAL-bytes/1,000) for each Annex-B NAL and rejects an input whose estimate exceeds the packet cap. Thus, 16 MiB is a hard byte ceiling, not a promise that every possible NAL layout under that ceiling will be transmitted. Two small synthetic units follow to retain timestamp/marker checks. For this input, the first sample is paced at the MFT probe's configured 60 fps (1,500 RTP ticks at 90 kHz); the default synthetic scenario retains its prior 40 ms first sample and still requires FU-A fragmentation of its fixed 2,405-byte IDR. Windows CI exercises a short single-NAL input, an SPS/PPS/IDR access unit, and a 12,000-byte IDR requiring more than eight RTP packets; those generated fixtures are not claimed as decodable video. The input for the separate MFT export runner must be disposable. scripts/test-native-h264-mft-rtp-bridge.ps1 removes its GUID-scoped temporary output directory on success or failure. This is not a decoder test or production integration.

## Recorded local result

On 2026-12-31, the isolated Windows x64 MSVC debug executable built and ran from the probe-local scratch area. One initial execution and 10 consecutive repeated executions passed; each run selected 127.0.0.1-only host candidates and reproduced the three Annex-B access units with RTP packet counts [3, 1, 1], matching markers, and timestamp deltas [3600, 1800]. The unstripped executable measured 16,674,304 bytes; the full isolated Cargo target measured approximately 834.5 MiB and the probe-local dependency cache approximately 172.0 MiB. Scratch build/cache output may be deleted safely and regenerated using the fetch/run commands above. No result above is decode, encode, hardware, desktop-capture, or production-path evidence.

## Version and license review


Cargo.lock pins the dependency graph, and the locally cached webrtc 0.17.5 manifest declares MIT/Apache-2.0. The full transitive license/notice inventory has not been independently verified in this checkout. This probe is not clearance to add these dependencies to the product; complete a license and notice review before integrating or shipping any dependency from it.
