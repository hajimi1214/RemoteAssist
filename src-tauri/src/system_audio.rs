use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use tauri::ipc::{Channel, InvokeResponseBody};
use uuid::Uuid;

const MAX_AUDIO_PACKET_BYTES: usize = 256 * 1024;
const MAX_AUDIO_SAMPLES_PER_PACKET: usize = 32_768;
const AUDIO_POLL_INTERVAL_MS: u64 = 5;

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SystemAudioMessage {
    Started {
        sample_rate: u32,
        channels: u16,
        channel_mask: u32,
    },
    Stopped,
    Failed {
        code: &'static str,
    },
}

fn send_system_audio_message(
    channel: &Channel<InvokeResponseBody>,
    message: SystemAudioMessage,
) -> Result<(), &'static str> {
    let payload = serde_json::to_string(&message).map_err(|_| "system_audio_unavailable")?;
    channel
        .send(InvokeResponseBody::Json(payload))
        .map_err(|_| "system_audio_cancelled")
}

struct ActiveCapture {
    id: String,
    stop: Arc<AtomicBool>,
    worker: JoinHandle<()>,
}

#[derive(Default)]
pub struct SystemAudioCaptureManager {
    active: Mutex<Option<ActiveCapture>>,
}

impl SystemAudioCaptureManager {
    #[cfg(windows)]
    pub fn start(&self, channel: Channel<InvokeResponseBody>) -> Result<String, &'static str> {
        let mut active = self.active.lock().map_err(|_| "system_audio_unavailable")?;
        if let Some(capture) = active.as_ref() {
            if capture.worker.is_finished() {
                let finished = active.take();
                drop(active);
                if let Some(finished) = finished {
                    let _ = finished.worker.join();
                }
                active = self.active.lock().map_err(|_| "system_audio_unavailable")?;
            } else {
                return Err("system_audio_busy");
            }
        }
        let id = Uuid::new_v4().to_string();
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let thread_channel = channel.clone();
        let worker = thread::Builder::new()
            .name("remoteassist-wasapi-loopback".into())
            .spawn(move || {
                if let Err(code) =
                    capture_default_render_loopback(thread_stop, thread_channel.clone())
                {
                    let _ = send_system_audio_message(
                        &thread_channel,
                        SystemAudioMessage::Failed { code },
                    );
                }
            })
            .map_err(|_| "system_audio_unavailable")?;
        *active = Some(ActiveCapture {
            id: id.clone(),
            stop,
            worker,
        });
        Ok(id)
    }

    #[cfg(not(windows))]
    pub fn start(&self, _channel: Channel<InvokeResponseBody>) -> Result<String, &'static str> {
        Err("windows_host_required")
    }

    pub fn stop(&self, id: &str) -> Result<(), &'static str> {
        let capture = {
            let mut active = self.active.lock().map_err(|_| "system_audio_unavailable")?;
            if active.as_ref().is_some_and(|capture| capture.id == id) {
                active.take()
            } else {
                return Err("system_audio_session_not_found");
            }
        };
        if let Some(capture) = capture {
            capture.stop.store(true, Ordering::Release);
            capture
                .worker
                .join()
                .map_err(|_| "system_audio_unavailable")?;
        }
        Ok(())
    }

    pub fn shutdown(&self) {
        let capture = self.active.lock().ok().and_then(|mut active| active.take());
        if let Some(capture) = capture {
            capture.stop.store(true, Ordering::Release);
            let _ = capture.worker.join();
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
struct MixFormat {
    sample_rate: u32,
    channels: u16,
    channel_mask: u32,
    block_align: usize,
    sample: SampleKind,
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
enum SampleKind {
    Float32,
    Pcm8,
    Pcm16,
    Pcm24,
    Pcm32,
}

#[cfg(any(windows, test))]
fn validated_sample_counts(
    frames: u32,
    format: MixFormat,
) -> Result<(usize, usize, usize, usize), &'static str> {
    let frame_count = usize::try_from(frames).map_err(|_| "system_audio_stream_failed")?;
    let byte_count = frame_count
        .checked_mul(format.block_align)
        .filter(|count| *count <= MAX_AUDIO_PACKET_BYTES)
        .ok_or("system_audio_packet_too_large")?;
    let sample_bytes = match format.sample {
        SampleKind::Pcm8 => 1,
        SampleKind::Pcm16 => 2,
        SampleKind::Pcm24 => 3,
        SampleKind::Float32 | SampleKind::Pcm32 => 4,
    };
    let sample_count = frame_count
        .checked_mul(usize::from(format.channels))
        .filter(|count| *count <= MAX_AUDIO_SAMPLES_PER_PACKET)
        .ok_or("system_audio_packet_too_large")?;
    let output_byte_count = sample_count
        .checked_mul(std::mem::size_of::<f32>())
        .filter(|count| *count <= MAX_AUDIO_PACKET_BYTES)
        .ok_or("system_audio_packet_too_large")?;
    if format.channels == 0
        || format.channels > 8
        || format.block_align < usize::from(format.channels) * sample_bytes
    {
        return Err("system_audio_format_unsupported");
    }
    Ok((byte_count, sample_count, sample_bytes, output_byte_count))
}

#[cfg(any(windows, test))]
fn decode_sample(frame: &[u8], channel: usize, format: MixFormat, sample_bytes: usize) -> f32 {
    let offset = channel * sample_bytes;
    let sample = match format.sample {
        SampleKind::Float32 => f32::from_ne_bytes(frame[offset..offset + 4].try_into().unwrap()),
        SampleKind::Pcm8 => (f32::from(frame[offset]) - 128.0) / 128.0,
        SampleKind::Pcm16 => {
            f32::from(i16::from_ne_bytes(
                frame[offset..offset + 2].try_into().unwrap(),
            )) / 32768.0
        }
        SampleKind::Pcm24 => {
            let raw = i32::from(frame[offset])
                | (i32::from(frame[offset + 1]) << 8)
                | (i32::from(frame[offset + 2]) << 16);
            let signed = if raw & 0x0080_0000 != 0 {
                raw | !0x00ff_ffff
            } else {
                raw
            };
            signed as f32 / 8_388_608.0
        }
        SampleKind::Pcm32 => {
            i32::from_ne_bytes(frame[offset..offset + 4].try_into().unwrap()) as f32
                / 2_147_483_648.0
        }
    };
    if sample.is_finite() {
        sample.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

#[cfg(any(windows, test))]
fn decode_audio_packet(
    data: &[u8],
    frames: u32,
    format: MixFormat,
    silent: bool,
) -> Result<Vec<u8>, &'static str> {
    let (byte_count, sample_count, sample_bytes, output_byte_count) =
        validated_sample_counts(frames, format)?;
    if silent {
        return Ok(vec![0; output_byte_count]);
    }
    if data.len() < byte_count {
        return Err("system_audio_stream_failed");
    }
    let mut packet = Vec::with_capacity(output_byte_count);
    for frame in data[..byte_count].chunks_exact(format.block_align) {
        for channel in 0..usize::from(format.channels) {
            packet.extend_from_slice(
                &decode_sample(frame, channel, format, sample_bytes).to_le_bytes(),
            );
        }
    }
    debug_assert_eq!(packet.len(), sample_count * std::mem::size_of::<f32>());
    Ok(packet)
}

#[cfg(windows)]
fn capture_default_render_loopback(
    stop: Arc<AtomicBool>,
    channel: Channel<InvokeResponseBody>,
) -> Result<(), &'static str> {
    use std::ptr;
    use std::time::Duration;
    use windows::core::GUID;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK, WAVE_FORMAT_PCM,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xfffe;
    const SUBFORMAT_PCM: GUID = GUID::from_u128(0x0000000100000010800000aa00389b71);
    const SUBFORMAT_FLOAT: GUID = GUID::from_u128(0x0000000300000010800000aa00389b71);

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    initialized.ok().map_err(|_| "system_audio_unavailable")?;
    let _com = ComGuard;
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|_| "system_audio_device_unavailable")?;
    let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
        .map_err(|_| "system_audio_device_unavailable")?;
    let client: IAudioClient =
        unsafe { device.Activate(CLSCTX_ALL, None) }.map_err(|_| "system_audio_unavailable")?;
    let mix_ptr =
        unsafe { client.GetMixFormat() }.map_err(|_| "system_audio_format_unsupported")?;
    if mix_ptr.is_null() {
        return Err("system_audio_format_unsupported");
    }
    let base = unsafe { ptr::read_unaligned(mix_ptr) };
    let extensible = base.wFormatTag == WAVE_FORMAT_EXTENSIBLE && base.cbSize >= 22;
    let channel_mask = if extensible {
        unsafe {
            ptr::read_unaligned(ptr::addr_of!(
                (*mix_ptr.cast::<windows::Win32::Media::Audio::WAVEFORMATEXTENSIBLE>())
                    .dwChannelMask
            ))
        }
    } else {
        0
    };
    let sample_kind = if extensible {
        let subformat = unsafe {
            ptr::read_unaligned(ptr::addr_of!(
                (*mix_ptr.cast::<windows::Win32::Media::Audio::WAVEFORMATEXTENSIBLE>()).SubFormat
            ))
        };
        match subformat {
            SUBFORMAT_FLOAT if base.wBitsPerSample == 32 => Some(SampleKind::Float32),
            SUBFORMAT_PCM => pcm_sample_kind(base.wBitsPerSample),
            _ => None,
        }
    } else if base.wFormatTag == WAVE_FORMAT_IEEE_FLOAT && base.wBitsPerSample == 32 {
        Some(SampleKind::Float32)
    } else if u32::from(base.wFormatTag) == WAVE_FORMAT_PCM {
        pcm_sample_kind(base.wBitsPerSample)
    } else {
        None
    };
    let Some(sample) = sample_kind else {
        unsafe { CoTaskMemFree(Some(mix_ptr.cast())) };
        return Err("system_audio_format_unsupported");
    };
    let format = MixFormat {
        sample_rate: base.nSamplesPerSec,
        channels: base.nChannels,
        channel_mask,
        block_align: usize::from(base.nBlockAlign),
        sample,
    };
    if !(8_000..=192_000).contains(&format.sample_rate)
        || format.channels == 0
        || format.channels > 8
    {
        unsafe { CoTaskMemFree(Some(mix_ptr.cast())) };
        return Err("system_audio_format_unsupported");
    }
    let initialize = unsafe {
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            1_000_000,
            0,
            mix_ptr,
            None,
        )
    };
    unsafe { CoTaskMemFree(Some(mix_ptr.cast())) };
    initialize.map_err(|_| "system_audio_unavailable")?;
    let capture: IAudioCaptureClient =
        unsafe { client.GetService() }.map_err(|_| "system_audio_unavailable")?;
    unsafe { client.Start() }.map_err(|_| "system_audio_unavailable")?;
    if send_system_audio_message(
        &channel,
        SystemAudioMessage::Started {
            sample_rate: format.sample_rate,
            channels: format.channels,
            channel_mask: format.channel_mask,
        },
    )
    .is_err()
    {
        let _ = unsafe { client.Stop() };
        return Err("system_audio_cancelled");
    }

    while !stop.load(Ordering::Acquire) {
        let packet_frames =
            unsafe { capture.GetNextPacketSize() }.map_err(|_| "system_audio_stream_failed")?;
        if packet_frames == 0 {
            thread::sleep(Duration::from_millis(AUDIO_POLL_INTERVAL_MS));
            continue;
        }
        let mut data = ptr::null_mut();
        let mut frames = 0;
        let mut flags = 0;
        unsafe { capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None) }
            .map_err(|_| "system_audio_stream_failed")?;
        let decoded = if data.is_null() && flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 == 0 {
            Err("system_audio_stream_failed")
        } else {
            let byte_count = usize::try_from(frames)
                .ok()
                .and_then(|count| count.checked_mul(format.block_align))
                .filter(|count| *count <= MAX_AUDIO_PACKET_BYTES)
                .ok_or("system_audio_packet_too_large");
            match byte_count {
                Ok(_) if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 => {
                    decode_audio_packet(&[], frames, format, true)
                }
                Ok(length) => decode_audio_packet(
                    unsafe { std::slice::from_raw_parts(data, length) },
                    frames,
                    format,
                    false,
                ),
                Err(error) => Err(error),
            }
        };
        let released = unsafe { capture.ReleaseBuffer(frames) };
        released.map_err(|_| "system_audio_stream_failed")?;
        let packet = decoded?;
        if channel.send(InvokeResponseBody::Raw(packet)).is_err() {
            break;
        }
    }
    let _ = unsafe { client.Stop() };
    let _ = send_system_audio_message(&channel, SystemAudioMessage::Stopped);
    Ok(())
}

#[cfg(not(windows))]
fn capture_default_render_loopback(
    _stop: Arc<AtomicBool>,
    _channel: Channel<InvokeResponseBody>,
) -> Result<(), &'static str> {
    Err("windows_host_required")
}

#[cfg(windows)]
#[cfg(windows)]
fn pcm_sample_kind(bits: u16) -> Option<SampleKind> {
    match bits {
        8 => Some(SampleKind::Pcm8),
        16 => Some(SampleKind::Pcm16),
        24 => Some(SampleKind::Pcm24),
        32 => Some(SampleKind::Pcm32),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_audio_packet, MixFormat, SampleKind, MAX_AUDIO_SAMPLES_PER_PACKET};

    fn packet_samples(packet: &[u8]) -> Vec<f32> {
        packet
            .chunks_exact(std::mem::size_of::<f32>())
            .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
            .collect()
    }

    #[test]
    fn raw_pcm_channel_bytes_are_little_endian_f32() {
        let format = MixFormat {
            sample_rate: 48_000,
            channels: 1,
            channel_mask: 0,
            block_align: 4,
            sample: SampleKind::Float32,
        };
        let input = [1.0f32, -1.0]
            .into_iter()
            .flat_map(f32::to_ne_bytes)
            .collect::<Vec<_>>();
        assert_eq!(
            decode_audio_packet(&input, 2, format, false).unwrap(),
            vec![0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x80, 0xbf]
        );
    }

    #[test]
    fn decodes_float_and_integer_pcm_into_finite_normalized_samples() {
        let float_format = MixFormat {
            sample_rate: 48_000,
            channels: 1,
            channel_mask: 0,
            block_align: 4,
            sample: SampleKind::Float32,
        };
        let float = [1.5f32, f32::NAN]
            .into_iter()
            .flat_map(f32::to_ne_bytes)
            .collect::<Vec<_>>();
        assert_eq!(
            packet_samples(&decode_audio_packet(&float, 2, float_format, false).unwrap()),
            [1.0, 0.0]
        );

        let pcm16_format = MixFormat {
            sample_rate: 48_000,
            channels: 2,
            channel_mask: 0,
            block_align: 4,
            sample: SampleKind::Pcm16,
        };
        let pcm16 = [i16::MIN, i16::MAX]
            .into_iter()
            .flat_map(i16::to_ne_bytes)
            .collect::<Vec<_>>();
        let decoded = packet_samples(&decode_audio_packet(&pcm16, 1, pcm16_format, false).unwrap());
        assert_eq!(decoded[0], -1.0);
        assert!(decoded[1] < 1.0 && decoded[1] > 0.99);
    }

    #[test]
    fn sign_extends_24_bit_pcm_and_generates_silent_frames_without_a_data_buffer() {
        let format = MixFormat {
            sample_rate: 48_000,
            channels: 1,
            channel_mask: 0,
            block_align: 3,
            sample: SampleKind::Pcm24,
        };
        assert_eq!(
            packet_samples(&decode_audio_packet(&[0, 0, 0x80], 1, format, false).unwrap()),
            [-1.0]
        );
        assert_eq!(
            packet_samples(&decode_audio_packet(&[], 2, format, true).unwrap()),
            [0.0, 0.0]
        );
    }

    #[test]
    fn malformed_packet_sizes_and_unsupported_channel_counts_fail_closed() {
        let truncated = MixFormat {
            sample_rate: 48_000,
            channels: 2,
            channel_mask: 0,
            block_align: 4,
            sample: SampleKind::Pcm16,
        };
        assert_eq!(
            decode_audio_packet(&[0, 0], 1, truncated, false),
            Err("system_audio_stream_failed")
        );
        let too_many_channels = MixFormat {
            sample_rate: 48_000,
            channels: 9,
            channel_mask: 0,
            block_align: 18,
            sample: SampleKind::Pcm16,
        };
        assert_eq!(
            decode_audio_packet(&[0; 18], 1, too_many_channels, false),
            Err("system_audio_format_unsupported")
        );
    }

    #[test]
    fn oversized_pcm_sample_packets_are_rejected_before_ipc_serialization() {
        let format = MixFormat {
            sample_rate: 48_000,
            channels: 1,
            channel_mask: 0,
            block_align: 1,
            sample: SampleKind::Pcm8,
        };
        let frames = u32::try_from(MAX_AUDIO_SAMPLES_PER_PACKET + 1).unwrap();
        let packet = vec![128; MAX_AUDIO_SAMPLES_PER_PACKET + 1];

        assert_eq!(
            decode_audio_packet(&packet, frames, format, false),
            Err("system_audio_packet_too_large")
        );
    }
}
