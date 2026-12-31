use std::ffi::c_void;
use std::fs::OpenOptions;
use std::io::Write;
use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use windows::core::implement;
use windows::core::{Interface, Result, GUID, PWSTR};
use windows::Win32::Foundation::{E_FAIL, E_POINTER, HANDLE, HMODULE};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITORINFO};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
};
use windows::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;

mod gpu_surface;

const WIDTH: u32 = 1280;
const HEIGHT: u32 = 720;
const FRAME_RATE: u64 = 60;
const HUNDRED_NANOSECONDS_PER_SECOND: i64 = 10_000_000;
const SYNTHETIC_ENCODE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_EXPORTED_ACCESS_UNIT_BYTES: usize = 16 * 1024 * 1024;

#[implement(IMFAsyncCallback)]
struct MftEventCallback {
    generator: Arc<Mutex<Option<IMFMediaEventGenerator>>>,
    events: mpsc::Sender<Result<IMFMediaEvent>>,
    accepting: Arc<AtomicBool>,
}

impl MftEventCallback {
    fn report_error(&self, error: windows::core::Error) {
        if self.accepting.load(Ordering::Acquire) {
            let _ = self.events.send(Err(error));
        }
    }
}

impl IMFAsyncCallback_Impl for MftEventCallback_Impl {
    fn GetParameters(&self, flags: *mut u32, queue: *mut u32) -> Result<()> {
        if flags.is_null() || queue.is_null() {
            return Err(windows::core::Error::new(
                E_POINTER,
                "MFT callback arguments are null",
            ));
        }
        unsafe {
            *flags = 0;
            *queue = MFASYNC_CALLBACK_QUEUE_STANDARD;
        }
        Ok(())
    }

    fn Invoke(&self, result: windows::core::Ref<IMFAsyncResult>) -> Result<()> {
        let async_result = match result.ok() {
            Ok(result) => result,
            Err(error) => {
                self.report_error(error);
                return Ok(());
            }
        };
        let generator = self
            .generator
            .lock()
            .ok()
            .and_then(|generator| generator.as_ref().cloned());
        let Some(generator) = generator else {
            return Ok(());
        };
        let event = match unsafe { generator.EndGetEvent(async_result) } {
            Ok(event) => event,
            Err(error) => {
                self.report_error(error);
                return Ok(());
            }
        };
        if self.accepting.load(Ordering::Acquire) {
            let _ = self.events.send(Ok(event));
        }
        Ok(())
    }
}

struct MftCallbackLifetime {
    accepting: Arc<AtomicBool>,
    generator: Arc<Mutex<Option<IMFMediaEventGenerator>>>,
}

impl Drop for MftCallbackLifetime {
    fn drop(&mut self) {
        self.accepting.store(false, Ordering::Release);
        if let Ok(mut generator) = self.generator.lock() {
            generator.take();
        }
    }
}

struct LockedMediaBuffer<'a> {
    buffer: &'a IMFMediaBuffer,
    data: *mut u8,
    length: usize,
}

impl Drop for LockedMediaBuffer<'_> {
    fn drop(&mut self) {
        let _ = unsafe { self.buffer.Unlock() };
    }
}

#[derive(Default)]
struct AnnexBStartCodeScanner {
    pending_zeroes: usize,
    in_nal: bool,
    nal_type: Option<u8>,
    nal_header_valid: bool,
    nal_has_payload: bool,
    has_sps: bool,
    has_pps: bool,
    has_idr: bool,
    has_vcl: bool,
}

impl AnnexBStartCodeScanner {
    fn observe(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if byte == 0 {
                self.pending_zeroes = self.pending_zeroes.saturating_add(1);
                continue;
            }

            if byte == 1 && self.pending_zeroes >= 2 {
                self.finish_current_nal();
                self.in_nal = true;
                self.nal_type = None;
                self.nal_header_valid = false;
                self.nal_has_payload = false;
                self.pending_zeroes = 0;
                continue;
            }

            if self.in_nal && self.nal_type.is_none() && self.pending_zeroes > 0 {
                self.nal_type = Some(0);
                self.nal_header_valid = false;
                self.nal_has_payload = false;
            } else if self.in_nal && self.nal_type.is_some() && self.pending_zeroes > 0 {
                self.nal_has_payload = true;
            }
            self.pending_zeroes = 0;
            if !self.in_nal {
                continue;
            }
            if self.nal_type.is_none() {
                self.nal_type = Some(byte & 0x1f);
                self.nal_header_valid = byte & 0x80 == 0;
            } else if self.nal_header_valid {
                self.nal_has_payload = true;
            }
        }
    }

    fn finish(&mut self) {
        self.finish_current_nal();
        self.in_nal = false;
        self.nal_type = None;
        self.nal_header_valid = false;
        self.nal_has_payload = false;
        self.pending_zeroes = 0;
    }

    fn finish_current_nal(&mut self) {
        if !self.nal_header_valid || !self.nal_has_payload {
            return;
        }
        match self.nal_type {
            Some(7) => self.has_sps = true,
            Some(8) => self.has_pps = true,
            Some(5) => {
                self.has_idr = true;
                self.has_vcl = true;
            }
            Some(1..=4) => self.has_vcl = true,
            _ => {}
        }
    }

    fn has_required_keyframe_nals(&self) -> bool {
        self.has_sps && self.has_pps && self.has_idr && self.has_vcl
    }
}

#[cfg(test)]
mod annex_b_tests {
    use super::AnnexBStartCodeScanner;

    #[test]
    fn scanner_accepts_three_and_four_byte_annex_b_prefixes() {
        let mut three_byte = AnnexBStartCodeScanner::default();
        three_byte.observe(&[0, 0, 1, 0x65, 0x88]);
        three_byte.finish();
        assert!(three_byte.has_vcl);
        assert!(three_byte.has_idr);

        let mut four_byte = AnnexBStartCodeScanner::default();
        four_byte.observe(&[0, 0, 0, 1, 0x65, 0x88]);
        four_byte.finish();
        assert!(four_byte.has_vcl);
        assert!(four_byte.has_idr);
    }

    #[test]
    fn scanner_detects_prefix_split_across_output_samples() {
        let mut scanner = AnnexBStartCodeScanner::default();
        scanner.observe(&[0]);
        scanner.observe(&[0]);
        scanner.observe(&[1]);
        scanner.observe(&[0x65]);
        scanner.observe(&[0x88]);
        scanner.finish();
        assert!(scanner.has_idr);
        assert!(scanner.has_vcl);

        let mut four_byte = AnnexBStartCodeScanner::default();
        four_byte.observe(&[0, 0]);
        four_byte.observe(&[0, 1]);
        four_byte.observe(&[0x65]);
        four_byte.observe(&[0x88]);
        four_byte.finish();
        assert!(four_byte.has_idr);
        assert!(four_byte.has_vcl);
    }

    #[test]
    fn scanner_rejects_parameter_sets_without_idr_and_vcl() {
        let mut scanner = AnnexBStartCodeScanner::default();
        scanner.observe(&[0, 0, 1, 0x67, 0x00, 0, 0, 1, 0x68, 0x00]);
        scanner.finish();
        assert!(scanner.has_sps);
        assert!(scanner.has_pps);
        assert!(!scanner.has_idr);
        assert!(!scanner.has_vcl);
        assert!(!scanner.has_required_keyframe_nals());
    }

    #[test]
    fn scanner_accepts_valid_idr_and_slice_nals() {
        for header in [0x65, 0x41] {
            let mut scanner = AnnexBStartCodeScanner::default();
            scanner.observe(&[0, 0, 1, header, 0x88]);
            scanner.finish();
            assert!(scanner.has_vcl, "valid VCL NAL header {header:#04x}");
            assert_eq!(scanner.has_idr, header == 0x65);
        }
    }

    #[test]
    fn scanner_recognizes_sps_pps_idr_and_vcl_across_output_chunks() {
        let mut scanner = AnnexBStartCodeScanner::default();
        for chunk in [
            &[0][..],
            &[0, 1, 0x67],
            &[0x42, 0x00],
            &[0, 0, 1, 0x68, 0xce],
            &[0, 0, 1],
            &[0x65],
            &[0x88],
        ] {
            scanner.observe(chunk);
        }
        scanner.finish();

        assert!(scanner.has_sps);
        assert!(scanner.has_pps);
        assert!(scanner.has_idr);
        assert!(scanner.has_vcl);
        assert!(scanner.has_required_keyframe_nals());
    }

    #[test]
    fn scanner_requires_vcl_payload_after_the_nal_header() {
        let mut header_only = AnnexBStartCodeScanner::default();
        header_only.observe(&[0, 0, 1, 0x65]);
        header_only.finish();
        assert!(!header_only.has_vcl);

        let mut split_payload = AnnexBStartCodeScanner::default();
        split_payload.observe(&[0, 0, 1, 0x65]);
        split_payload.observe(&[0x88]);
        split_payload.finish();
        assert!(split_payload.has_vcl);
    }

    #[test]
    fn scanner_rejects_start_codes_without_a_valid_nal_header() {
        for output in [
            &[0, 0, 1, 0x80][..],
            &[0, 0, 1, 0x85][..],
            &[0, 0, 1, 0xe1][..],
            &[0, 0, 1, 0][..],
            &[0, 0, 1, 0x78][..],
        ] {
            let mut scanner = AnnexBStartCodeScanner::default();
            scanner.observe(output);
            scanner.finish();
            assert!(!scanner.has_vcl, "invalid H.264 NAL header {output:?}");
            assert!(!scanner.has_sps);
            assert!(!scanner.has_pps);
            assert!(!scanner.has_idr);
        }
    }

    #[test]
    fn scanner_rejects_vcl_header_followed_only_by_a_split_start_code() {
        let mut scanner = AnnexBStartCodeScanner::default();
        scanner.observe(&[0, 0, 1, 0x65, 0]);
        scanner.observe(&[0]);
        scanner.observe(&[1]);
        scanner.observe(&[0, 0, 1, 0x67, 0x42]);
        scanner.finish();
        assert!(!scanner.has_idr);
        assert!(!scanner.has_vcl);
        assert!(!scanner.has_required_keyframe_nals());
    }

    #[test]
    fn scanner_rejects_parameter_set_headers_without_payload() {
        let mut scanner = AnnexBStartCodeScanner::default();
        scanner.observe(&[0, 0, 1, 0x67, 0, 0, 1, 0x68, 0, 0, 1, 0x65, 0]);
        scanner.observe(&[0, 0, 1, 0x67, 0x42]);
        scanner.finish();
        assert!(!scanner.has_idr);
        assert!(!scanner.has_pps);
        assert!(!scanner.has_required_keyframe_nals());
    }

    #[test]
    fn scanner_does_not_treat_bytes_after_a_zero_nal_header_as_a_new_header() {
        let mut scanner = AnnexBStartCodeScanner::default();
        scanner.observe(&[0, 0, 1, 0x00, 0x67, 0x42]);
        scanner.finish();
        assert!(!scanner.has_sps);
        assert!(!scanner.has_pps);
        assert!(!scanner.has_idr);
        assert!(!scanner.has_vcl);
    }
}

fn observe_encoded_sample(
    sample: &IMFSample,
    scanner: &mut AnnexBStartCodeScanner,
    captured: Option<&mut Vec<u8>>,
) -> Result<u32> {
    let buffer = unsafe { sample.ConvertToContiguousBuffer()? };
    let mut data = ptr::null_mut();
    let mut maximum_length = 0u32;
    let mut current_length = 0u32;
    unsafe {
        buffer.Lock(
            &mut data,
            Some(&mut maximum_length),
            Some(&mut current_length),
        )?;
    }
    let locked = LockedMediaBuffer {
        buffer: &buffer,
        data,
        length: current_length as usize,
    };
    if current_length == 0 {
        return Ok(0);
    }
    if locked.data.is_null() || current_length > maximum_length {
        return Err(windows::core::Error::new(
            E_FAIL,
            "MFT returned an invalid encoded output buffer",
        ));
    }
    let bytes = unsafe { std::slice::from_raw_parts(locked.data, locked.length) };
    scanner.observe(bytes);
    if let Some(output) = captured {
        let next_length = output
            .len()
            .checked_add(bytes.len())
            .ok_or_else(|| windows::core::Error::new(E_FAIL, "MFT exported byte count overflow"))?;
        if next_length > MAX_EXPORTED_ACCESS_UNIT_BYTES {
            return Err(windows::core::Error::new(
                E_FAIL,
                "MFT exported access unit exceeds the 16 MiB probe limit",
            ));
        }
        output.extend_from_slice(bytes);
    }
    Ok(current_length)
}

fn write_encoded_access_unit(path: &Path, stats: &SyntheticEncodeStats) -> Result<()> {
    if stats.output_samples != 1 {
        return Err(windows::core::Error::new(
            E_FAIL,
            format!(
                "RTP probe export requires exactly one MFT output sample, received {}",
                stats.output_samples
            ),
        ));
    }
    let bytes = stats.encoded_access_unit.as_deref().ok_or_else(|| {
        windows::core::Error::new(E_FAIL, "MFT access-unit capture was not enabled")
    })?;
    if bytes.is_empty() || bytes.len() > MAX_EXPORTED_ACCESS_UNIT_BYTES {
        return Err(windows::core::Error::new(
            E_FAIL,
            "MFT exported access unit is empty or exceeds the 16 MiB probe limit",
        ));
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            windows::core::Error::new(
                E_FAIL,
                format!("cannot create MFT output without replacing an existing file: {error}"),
            )
        })?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(windows::core::Error::new(
            E_FAIL,
            format!("failed to persist MFT output access unit: {error}"),
        ));
    }
    Ok(())
}

#[derive(Default)]
struct MftEventDiagnostics {
    need_input: u64,
    have_output: u64,
    drain_complete: u64,
    last_event: Option<(u32, &'static str)>,
}

impl MftEventDiagnostics {
    fn observe(&mut self, event_type: u32) {
        let name = if event_type == METransformNeedInput.0 as u32 {
            self.need_input = self.need_input.saturating_add(1);
            "NeedInput"
        } else if event_type == METransformHaveOutput.0 as u32 {
            self.have_output = self.have_output.saturating_add(1);
            "HaveOutput"
        } else if event_type == METransformDrainComplete.0 as u32 {
            self.drain_complete = self.drain_complete.saturating_add(1);
            "DrainComplete"
        } else {
            "Unknown"
        };
        self.last_event = Some((event_type, name));
    }

    fn summary(&self) -> String {
        let last_event = self.last_event.map_or_else(
            || "none".to_owned(),
            |(event_type, name)| format!("{name} (0x{event_type:08x})"),
        );
        format!(
            "NeedInput={}, HaveOutput={}, DrainComplete={}, last event={last_event}",
            self.need_input, self.have_output, self.drain_complete
        )
    }

    fn timeout_error(&self, reason: &'static str) -> windows::core::Error {
        windows::core::Error::new(E_FAIL, format!("{reason}: {}", self.summary()))
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SyntheticInputAction {
    Submit(usize),
    Drain,
    Ignore,
}

struct SyntheticInputProgress {
    sample_count: usize,
    next_sample_index: usize,
    drain_started: bool,
}

impl SyntheticInputProgress {
    fn new(sample_count: usize) -> Result<Self> {
        if sample_count != 1 && sample_count != gpu_surface::SYNTHETIC_BURST_FRAME_COUNT {
            return Err(windows::core::Error::new(
                windows::Win32::Foundation::E_INVALIDARG,
                "Synthetic MFT input must contain either 1 or 60 samples",
            ));
        }
        Ok(Self {
            sample_count,
            next_sample_index: 0,
            drain_started: false,
        })
    }

    fn on_event(&mut self, event_type: u32) -> SyntheticInputAction {
        if event_type != METransformNeedInput.0 as u32 || self.drain_started {
            return SyntheticInputAction::Ignore;
        }
        if self.next_sample_index < self.sample_count {
            let frame_index = self.next_sample_index;
            self.next_sample_index += 1;
            SyntheticInputAction::Submit(frame_index)
        } else {
            self.drain_started = true;
            SyntheticInputAction::Drain
        }
    }
}

#[derive(Default)]
struct SyntheticEncodeStats {
    output_samples: usize,
    output_bytes: u32,
    encoded_access_unit: Option<Vec<u8>>,
    elapsed: Duration,
    has_sps: bool,
    has_pps: bool,
    has_idr: bool,
    has_vcl: bool,
}

impl SyntheticEncodeStats {
    fn observe_output(&mut self, output_bytes: u32) -> Result<()> {
        self.output_samples = self
            .output_samples
            .checked_add(1)
            .ok_or_else(|| windows::core::Error::new(E_FAIL, "MFT output sample count overflow"))?;
        self.output_bytes = self
            .output_bytes
            .checked_add(output_bytes)
            .ok_or_else(|| windows::core::Error::new(E_FAIL, "MFT output byte count overflow"))?;
        Ok(())
    }

    fn output_fps(&self) -> f64 {
        if self.elapsed.is_zero() {
            0.0
        } else {
            self.output_samples as f64 / self.elapsed.as_secs_f64()
        }
    }
}

fn synthetic_sample_time(frame_index: usize) -> Result<i64> {
    let frame_index = i64::try_from(frame_index).map_err(|_| {
        windows::core::Error::new(
            E_FAIL,
            "Synthetic frame index does not fit an MFT timestamp",
        )
    })?;
    frame_index
        .checked_mul(HUNDRED_NANOSECONDS_PER_SECOND)
        .map(|time| time / FRAME_RATE as i64)
        .ok_or_else(|| windows::core::Error::new(E_FAIL, "Synthetic frame timestamp overflow"))
}

fn encode_synthetic_samples(
    transform: &IMFTransform,
    samples: &[IMFSample],
    input_calls: &mut usize,
    output_calls: &mut usize,
    capture_output: bool,
) -> Result<SyntheticEncodeStats> {
    let mut input_progress = SyntheticInputProgress::new(samples.len())?;
    let started = Instant::now();
    unsafe {
        transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
        transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
    }
    let generator: IMFMediaEventGenerator = transform.cast()?;
    let (events, received) = mpsc::channel();
    let accepting = Arc::new(AtomicBool::new(true));
    let callback_generator = Arc::new(Mutex::new(Some(generator.clone())));
    let callback: IMFAsyncCallback = MftEventCallback {
        generator: callback_generator.clone(),
        events,
        accepting: accepting.clone(),
    }
    .into();
    let _callback_lifetime = MftCallbackLifetime {
        accepting,
        generator: callback_generator,
    };
    unsafe { generator.BeginGetEvent(&callback, None::<&windows::core::IUnknown>)? };
    let deadline = started + SYNTHETIC_ENCODE_TIMEOUT;
    let mut stats = SyntheticEncodeStats {
        encoded_access_unit: capture_output.then(Vec::new),
        ..Default::default()
    };
    let mut annex_b_scanner = AnnexBStartCodeScanner::default();
    let mut diagnostics = MftEventDiagnostics::default();
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let event = received
            .recv_timeout(remaining)
            .map_err(|_| diagnostics.timeout_error("MFT encode output timed out"))??;
        let event_type = unsafe { event.GetType()? };
        diagnostics.observe(event_type);
        if event_type == METransformNeedInput.0 as u32 {
            let stream_id = unsafe { event.GetUINT32(&MF_EVENT_MFT_INPUT_STREAM_ID)? };
            if stream_id != 0 {
                return Err(windows::core::Error::new(
                    E_FAIL,
                    "MFT requested an unsupported synthetic input stream",
                ));
            }
            match input_progress.on_event(event_type) {
                SyntheticInputAction::Submit(frame_index) => {
                    let sample = &samples[frame_index];
                    let sample_time = synthetic_sample_time(frame_index)?;
                    let sample_duration = synthetic_sample_time(frame_index + 1)? - sample_time;
                    unsafe {
                        sample.SetSampleTime(sample_time)?;
                        sample.SetSampleDuration(sample_duration)?;
                        transform.ProcessInput(0, sample, 0)?;
                    }
                    *input_calls += 1;
                }
                SyntheticInputAction::Drain => unsafe {
                    transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)?;
                    transform.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0)?;
                },
                SyntheticInputAction::Ignore => {}
            }
        } else if event_type == METransformHaveOutput.0 as u32 {
            loop {
                if Instant::now() >= deadline {
                    return Err(diagnostics.timeout_error("MFT synthetic output drain timed out"));
                }
                let mut buffers = [MFT_OUTPUT_DATA_BUFFER::default()];
                buffers[0].dwStreamID = 0;
                let output_info = unsafe { transform.GetOutputStreamInfo(0)? };
                let provides_samples =
                    output_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32) != 0;
                let can_provide_samples =
                    output_info.dwFlags & (MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 as u32) != 0;
                if !provides_samples && !(can_provide_samples && output_info.cbSize == 0) {
                    if output_info.cbSize == 0 {
                        return Err(windows::core::Error::new(
                            E_FAIL,
                            "MFT requires a caller output sample but reports zero output size",
                        ));
                    }
                    let buffer = if output_info.cbAlignment == 0 {
                        unsafe { MFCreateMemoryBuffer(output_info.cbSize)? }
                    } else {
                        unsafe {
                            MFCreateAlignedMemoryBuffer(
                                output_info.cbSize,
                                output_info.cbAlignment - 1,
                            )?
                        }
                    };
                    let output_sample = unsafe { MFCreateSample()? };
                    unsafe { output_sample.AddBuffer(&buffer)? };
                    buffers[0].pSample = ManuallyDrop::new(Some(output_sample));
                }
                let mut process_status = 0u32;
                *output_calls += 1;
                let process_result =
                    unsafe { transform.ProcessOutput(0, &mut buffers, &mut process_status) };
                let output_status = buffers[0].dwStatus;
                let output_sample = unsafe { ManuallyDrop::take(&mut buffers[0].pSample) };
                let output_events = unsafe { ManuallyDrop::take(&mut buffers[0].pEvents) };
                drop(output_events);
                if let Err(error) = process_result {
                    if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT {
                        break;
                    }
                    return Err(error);
                }
                if process_status & (MFT_PROCESS_OUTPUT_STATUS_NEW_STREAMS.0 as u32) != 0 {
                    return Err(windows::core::Error::new(
                        E_FAIL,
                        "MFT added output streams during single-stream synthetic encode",
                    ));
                }
                if output_status == MFT_OUTPUT_DATA_BUFFER_FORMAT_CHANGE.0 as u32 {
                    return Err(windows::core::Error::new(
                        E_FAIL,
                        "MFT changed the negotiated output format during synthetic encode",
                    ));
                }
                if output_status == MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE.0 as u32 {
                    break;
                }
                if let Some(output_sample) = output_sample {
                    let output_bytes = observe_encoded_sample(
                        &output_sample,
                        &mut annex_b_scanner,
                        stats.encoded_access_unit.as_mut(),
                    )?;
                    stats.observe_output(output_bytes)?;
                }
                if output_status != MFT_OUTPUT_DATA_BUFFER_INCOMPLETE.0 as u32 {
                    break;
                }
            }
        } else if event_type == METransformDrainComplete.0 as u32 {
            if !input_progress.drain_started {
                return Err(windows::core::Error::new(
                    E_FAIL,
                    "MFT completed drain before all synthetic input was submitted and drain requested",
                ));
            }
            annex_b_scanner.finish();
            stats.has_sps = annex_b_scanner.has_sps;
            stats.has_pps = annex_b_scanner.has_pps;
            stats.has_idr = annex_b_scanner.has_idr;
            stats.has_vcl = annex_b_scanner.has_vcl;
            return if stats.output_bytes > 0 && annex_b_scanner.has_required_keyframe_nals() {
                stats.elapsed = started.elapsed();
                Ok(stats)
            } else if stats.output_bytes > 0 {
                Err(windows::core::Error::new(
                    E_FAIL,
                    format!(
                        "MFT H.264 output lacks required keyframe NALs: sps={} pps={} idr={} vcl={}",
                        stats.has_sps, stats.has_pps, stats.has_idr, stats.has_vcl
                    ),
                ))
            } else {
                Err(windows::core::Error::new(
                    E_FAIL,
                    "MFT drain completed without encoded bytes",
                ))
            };
        }
        unsafe { generator.BeginGetEvent(&callback, None::<&windows::core::IUnknown>)? };
    }
    Err(diagnostics.timeout_error("MFT did not complete synthetic encoding"))
}

#[cfg(test)]
mod mft_event_diagnostics_tests {
    use super::{
        synthetic_sample_time, MftEventDiagnostics, SyntheticEncodeStats, SyntheticInputAction,
        SyntheticInputProgress, HUNDRED_NANOSECONDS_PER_SECOND, SYNTHETIC_ENCODE_TIMEOUT,
    };
    use std::time::Duration;
    use windows::Win32::Media::MediaFoundation::{
        METransformDrainComplete, METransformHaveOutput, METransformNeedInput,
    };

    #[test]
    fn summary_counts_known_events_and_keeps_only_the_last_event() {
        let mut diagnostics = MftEventDiagnostics::default();
        diagnostics.observe(METransformNeedInput.0 as u32);
        diagnostics.observe(METransformNeedInput.0 as u32);
        diagnostics.observe(METransformHaveOutput.0 as u32);
        diagnostics.observe(METransformDrainComplete.0 as u32);
        diagnostics.observe(0x1234_5678);

        assert_eq!(
            diagnostics.summary(),
            "NeedInput=2, HaveOutput=1, DrainComplete=1, last event=Unknown (0x12345678)"
        );
    }

    #[test]
    fn synthetic_burst_timestamps_are_distinct_at_configured_frame_rate() {
        let timestamps = (0..super::gpu_surface::SYNTHETIC_BURST_FRAME_COUNT)
            .map(|frame_index| synthetic_sample_time(frame_index).expect("valid frame index"))
            .collect::<Vec<_>>();

        assert_eq!(timestamps.len(), 60);
        assert_eq!(timestamps[0], 0);
        assert_eq!(timestamps[1] - timestamps[0], 166_666);
        assert!(timestamps
            .windows(2)
            .all(|pair| (166_666..=166_667).contains(&(pair[1] - pair[0]))));
        assert_eq!(
            synthetic_sample_time(60).unwrap(),
            HUNDRED_NANOSECONDS_PER_SECOND
        );
        assert!(synthetic_sample_time(usize::MAX).is_err());
    }

    #[test]
    fn burst_submits_sixty_inputs_then_drains_on_the_next_need_input_only() {
        let mut progress = SyntheticInputProgress::new(60).unwrap();
        for frame_index in 0..60 {
            assert_eq!(
                progress.on_event(METransformHaveOutput.0 as u32),
                SyntheticInputAction::Ignore
            );
            assert_eq!(
                progress.on_event(METransformNeedInput.0 as u32),
                SyntheticInputAction::Submit(frame_index)
            );
            assert!(!progress.drain_started);
        }
        assert_eq!(
            progress.on_event(METransformHaveOutput.0 as u32),
            SyntheticInputAction::Ignore
        );
        assert!(!progress.drain_started);
        assert_eq!(
            progress.on_event(METransformNeedInput.0 as u32),
            SyntheticInputAction::Drain
        );
        assert!(progress.drain_started);
        assert_eq!(
            progress.on_event(METransformNeedInput.0 as u32),
            SyntheticInputAction::Ignore
        );
        assert_eq!(progress.next_sample_index, 60);
    }

    #[test]
    fn single_frame_mode_keeps_one_input_followed_by_an_explicit_drain() {
        let mut progress = SyntheticInputProgress::new(1).unwrap();
        assert_eq!(
            progress.on_event(METransformNeedInput.0 as u32),
            SyntheticInputAction::Submit(0)
        );
        assert!(!progress.drain_started);
        assert_eq!(
            progress.on_event(METransformNeedInput.0 as u32),
            SyntheticInputAction::Drain
        );
        assert_eq!(progress.next_sample_index, 1);
        assert_eq!(synthetic_sample_time(0).unwrap(), 0);
        assert_eq!(synthetic_sample_time(1).unwrap(), 166_666);
    }

    #[test]
    fn input_count_is_fixed_to_one_or_sixty_and_timeout_stays_five_seconds() {
        for sample_count in [0, 2, 59, 61, usize::MAX] {
            assert!(SyntheticInputProgress::new(sample_count).is_err());
        }
        assert_eq!(SYNTHETIC_ENCODE_TIMEOUT, Duration::from_secs(5));
    }

    #[test]
    fn output_stats_count_returned_samples_and_report_wall_clock_rate() {
        let mut stats = SyntheticEncodeStats::default();
        stats.observe_output(0).unwrap();
        assert_eq!(stats.output_samples, 1);
        assert_eq!(stats.output_fps(), 0.0);
        stats.observe_output(100).unwrap();
        stats.observe_output(200).unwrap();
        stats.elapsed = Duration::from_millis(500);
        assert_eq!(stats.output_samples, 3);
        assert_eq!(stats.output_bytes, 300);
        assert_eq!(stats.output_fps(), 6.0);
        stats.output_bytes = u32::MAX;
        assert!(stats.observe_output(1).is_err());
        stats.output_samples = usize::MAX;
        assert!(stats.observe_output(0).is_err());
    }
}

#[cfg(test)]
mod mft_callback_lifetime_tests {
    use super::{MftCallbackLifetime, MftEventCallback};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use windows::Win32::Foundation::E_FAIL;

    #[test]
    fn callback_lifetime_disables_late_error_delivery() {
        let accepting = Arc::new(AtomicBool::new(true));
        let generator = Arc::new(Mutex::new(None));
        let (events, received) = mpsc::channel();
        let callback = MftEventCallback {
            generator: generator.clone(),
            events,
            accepting: accepting.clone(),
        };
        let lifetime = MftCallbackLifetime {
            accepting: accepting.clone(),
            generator,
        };
        callback.report_error(windows::core::Error::new(E_FAIL, "test error"));
        assert!(received.try_recv().unwrap().is_err());
        drop(lifetime);
        assert!(!accepting.load(Ordering::Acquire));
        callback.report_error(windows::core::Error::new(E_FAIL, "late test error"));
        assert!(matches!(
            received.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
    }
}

struct MediaFoundationSession;

struct ActivatedTransform {
    activation: IMFActivate,
    transform: IMFTransform,
    manager: Option<IMFDXGIDeviceManager>,
}

struct ManagerDeviceHandle {
    manager: IMFDXGIDeviceManager,
    handle: HANDLE,
}

impl Drop for ManagerDeviceHandle {
    fn drop(&mut self) {
        let _ = unsafe { self.manager.CloseDeviceHandle(self.handle) };
    }
}

struct ManagerDeviceLock {
    manager: IMFDXGIDeviceManager,
    handle: HANDLE,
    locked: bool,
}

impl ManagerDeviceLock {
    fn unlock(&mut self) -> Result<()> {
        if self.locked {
            unsafe { self.manager.UnlockDevice(self.handle, false)? };
            self.locked = false;
        }
        Ok(())
    }
}

impl Drop for ManagerDeviceLock {
    fn drop(&mut self) {
        if self.locked {
            let _ = unsafe { self.manager.UnlockDevice(self.handle, false) };
            self.locked = false;
        }
    }
}

fn verify_device_manager_binding(
    manager: &IMFDXGIDeviceManager,
    expected_device: &ID3D11Device,
) -> Result<bool> {
    let handle = ManagerDeviceHandle {
        manager: manager.clone(),
        handle: unsafe { manager.OpenDeviceHandle()? },
    };
    let mut raw_device = ptr::null_mut();
    unsafe {
        manager.LockDevice(handle.handle, &ID3D11Device::IID, &mut raw_device, true)?;
    }
    let mut lock = ManagerDeviceLock {
        manager: manager.clone(),
        handle: handle.handle,
        locked: true,
    };
    if raw_device.is_null() {
        return Err(windows::core::Error::new(
            E_FAIL,
            "DXGI device manager returned no locked D3D11 device",
        ));
    }
    let actual_device = unsafe { ID3D11Device::from_raw(raw_device.cast()) };
    let same_device = actual_device.cast::<windows::core::IUnknown>()?
        == expected_device.cast::<windows::core::IUnknown>()?;
    lock.unlock()?;
    Ok(same_device)
}

impl Drop for ActivatedTransform {
    fn drop(&mut self) {
        match unsafe { self.activation.ShutdownObject() } {
            Ok(()) => println!("candidate_shutdown=ok"),
            Err(error) => eprintln!("candidate_shutdown=failed error={error:?}"),
        }
    }
}

impl MediaFoundationSession {
    fn start() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
        if let Err(error) = unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) } {
            unsafe { CoUninitialize() };
            return Err(error);
        }
        Ok(Self)
    }
}

impl Drop for MediaFoundationSession {
    fn drop(&mut self) {
        let _ = unsafe { MFShutdown() };
        unsafe { CoUninitialize() };
    }
}

struct ActivationArray {
    items: *mut Option<IMFActivate>,
    count: usize,
}

impl ActivationArray {
    unsafe fn take(&mut self, index: usize) -> Option<IMFActivate> {
        if index >= self.count || self.items.is_null() {
            return None;
        }
        unsafe { self.items.add(index).replace(None) }
    }
}

impl Drop for ActivationArray {
    fn drop(&mut self) {
        if self.items.is_null() {
            return;
        }
        for index in 0..self.count {
            unsafe { ptr::drop_in_place(self.items.add(index)) };
        }
        unsafe { CoTaskMemFree(Some(self.items.cast::<c_void>() as *const c_void)) };
    }
}

fn activation_string(activation: &IMFActivate, key: &GUID) -> Option<String> {
    let mut value = PWSTR::null();
    let mut length = 0u32;
    unsafe {
        activation
            .GetAllocatedString(key, &mut value, &mut length)
            .ok()?
    };
    if value.is_null() {
        return None;
    }
    let result = unsafe { value.to_string().ok() };
    unsafe { CoTaskMemFree(Some(value.as_ptr().cast::<c_void>())) };
    result
}

fn is_nvidia_candidate(friendly_name: &str, vendor_id: &str) -> bool {
    friendly_name.to_ascii_lowercase().contains("nvidia")
        || vendor_id.to_ascii_lowercase().contains("nvidia")
}

fn stream_flag_names(flags: u32, known_flags: &[(u32, &str)]) -> String {
    let mut names = Vec::new();
    let mut known_mask = 0u32;
    for (mask, name) in known_flags {
        known_mask |= mask;
        if flags & mask != 0 {
            names.push((*name).to_owned());
        }
    }
    let unknown = flags & !known_mask;
    if unknown != 0 {
        names.push(format!("unknown_0x{unknown:08x}"));
    }
    if names.is_empty() {
        "none".to_owned()
    } else {
        names.join("|")
    }
}

fn input_stream_flag_names(flags: u32) -> String {
    stream_flag_names(
        flags,
        &[
            (MFT_INPUT_STREAM_WHOLE_SAMPLES.0 as u32, "whole_samples"),
            (
                MFT_INPUT_STREAM_SINGLE_SAMPLE_PER_BUFFER.0 as u32,
                "single_sample_per_buffer",
            ),
            (
                MFT_INPUT_STREAM_FIXED_SAMPLE_SIZE.0 as u32,
                "fixed_sample_size",
            ),
            (MFT_INPUT_STREAM_HOLDS_BUFFERS.0 as u32, "holds_buffers"),
            (MFT_INPUT_STREAM_DOES_NOT_ADDREF.0 as u32, "does_not_addref"),
            (MFT_INPUT_STREAM_REMOVABLE.0 as u32, "removable"),
            (MFT_INPUT_STREAM_OPTIONAL.0 as u32, "optional"),
            (
                MFT_INPUT_STREAM_PROCESSES_IN_PLACE.0 as u32,
                "processes_in_place",
            ),
        ],
    )
}

fn output_stream_flag_names(flags: u32) -> String {
    stream_flag_names(
        flags,
        &[
            (MFT_OUTPUT_STREAM_WHOLE_SAMPLES.0 as u32, "whole_samples"),
            (
                MFT_OUTPUT_STREAM_SINGLE_SAMPLE_PER_BUFFER.0 as u32,
                "single_sample_per_buffer",
            ),
            (
                MFT_OUTPUT_STREAM_FIXED_SAMPLE_SIZE.0 as u32,
                "fixed_sample_size",
            ),
            (MFT_OUTPUT_STREAM_DISCARDABLE.0 as u32, "discardable"),
            (MFT_OUTPUT_STREAM_OPTIONAL.0 as u32, "optional"),
            (
                MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32,
                "provides_samples",
            ),
            (
                MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 as u32,
                "can_provide_samples",
            ),
            (MFT_OUTPUT_STREAM_LAZY_READ.0 as u32, "lazy_read"),
            (MFT_OUTPUT_STREAM_REMOVABLE.0 as u32, "removable"),
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::stream_flag_names;

    #[test]
    fn stream_flag_names_preserve_unknown_bits() {
        assert_eq!(stream_flag_names(0, &[]), "none");
        assert_eq!(
            stream_flag_names(
                0x103,
                &[
                    (1, "whole_samples"),
                    (2, "single_sample_per_buffer"),
                    (0x100, "provides_samples")
                ]
            ),
            "whole_samples|single_sample_per_buffer|provides_samples"
        );
        assert_eq!(
            stream_flag_names(0x801, &[(1, "whole_samples")]),
            "whole_samples|unknown_0x00000800"
        );
    }
}

fn video_type(subtype: GUID, bitrate: Option<u32>) -> Result<IMFMediaType> {
    let media_type = unsafe { MFCreateMediaType()? };
    unsafe {
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
        media_type.SetUINT64(
            &MF_MT_FRAME_SIZE,
            (u64::from(WIDTH) << 32) | u64::from(HEIGHT),
        )?;
        media_type.SetUINT64(&MF_MT_FRAME_RATE, (FRAME_RATE << 32) | 1)?;
        media_type.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        media_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        if let Some(bitrate) = bitrate {
            media_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
        }
    }
    Ok(media_type)
}

fn preferred_nv12_input_type(
    transform: &IMFTransform,
    fallback: &IMFMediaType,
) -> (IMFMediaType, Option<u32>) {
    let expected_size = (u64::from(WIDTH) << 32) | u64::from(HEIGHT);
    let expected_rate = (FRAME_RATE << 32) | 1;
    for type_index in 0..32 {
        let input_type = match unsafe { transform.GetInputAvailableType(0, type_index) } {
            Ok(input_type) => input_type,
            Err(_) => break,
        };
        let subtype = unsafe { input_type.GetGUID(&MF_MT_SUBTYPE) }.ok();
        let frame_size = unsafe { input_type.GetUINT64(&MF_MT_FRAME_SIZE) }.ok();
        let frame_rate = unsafe { input_type.GetUINT64(&MF_MT_FRAME_RATE) }.ok();
        let is_nv12 = subtype == Some(MFVideoFormat_NV12);
        println!(
            "input_type_candidate index={type_index} nv12={is_nv12} frame_size={frame_size:?} frame_rate={frame_rate:?}"
        );
        if is_nv12 && frame_size == Some(expected_size) && frame_rate == Some(expected_rate) {
            return (input_type, Some(type_index));
        }
    }
    (fallback.clone(), None)
}

fn verify_negotiated_output_type(transform: &IMFTransform) -> Result<()> {
    let current_type = unsafe { transform.GetOutputCurrentType(0)? };
    let major_type = unsafe { current_type.GetGUID(&MF_MT_MAJOR_TYPE)? };
    let subtype = unsafe { current_type.GetGUID(&MF_MT_SUBTYPE)? };
    if major_type != MFMediaType_Video || subtype != MFVideoFormat_H264 {
        return Err(windows::core::Error::new(
            E_FAIL,
            format!(
                "GetOutputCurrentType(0) returned major_type={major_type:?} (expected {MFMediaType_Video:?}), subtype={subtype:?} (expected {MFVideoFormat_H264:?})"
            ),
        ));
    }
    Ok(())
}

fn adapter_name(description: &windows::Win32::Graphics::Dxgi::DXGI_ADAPTER_DESC1) -> String {
    let name_length = description
        .Description
        .iter()
        .position(|value| *value == 0)
        .unwrap_or(description.Description.len());
    String::from_utf16_lossy(&description.Description[..name_length])
}

fn adapter_luid(description: &windows::Win32::Graphics::Dxgi::DXGI_ADAPTER_DESC1) -> String {
    format!(
        "{:08x}:{:08x}",
        description.AdapterLuid.HighPart as u32, description.AdapterLuid.LowPart
    )
}

fn primary_capture_adapter(factory: &IDXGIFactory1) -> Result<Option<(String, u32, String)>> {
    for adapter_index in 0..16 {
        let adapter = match unsafe { factory.EnumAdapters1(adapter_index) } {
            Ok(adapter) => adapter,
            Err(_) => break,
        };
        let description = unsafe { adapter.GetDesc1()? };
        for output_index in 0..16 {
            let output = match unsafe { adapter.EnumOutputs(output_index) } {
                Ok(output) => output,
                Err(_) => break,
            };
            let output_description = unsafe { output.GetDesc()? };
            if !output_description.AttachedToDesktop.as_bool() {
                continue;
            }
            let mut monitor = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let is_primary =
                unsafe { GetMonitorInfoW(output_description.Monitor, &mut monitor).as_bool() }
                    && monitor.dwFlags & MONITORINFOF_PRIMARY != 0;
            if is_primary {
                return Ok(Some((
                    adapter_name(&description),
                    description.VendorId,
                    adapter_luid(&description),
                )));
            }
        }
    }
    Ok(None)
}

fn open_nvidia_d3d11_device() -> Result<Option<(ID3D11Device, String, String, D3D_FEATURE_LEVEL)>> {
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
    match primary_capture_adapter(&factory) {
        Ok(Some((name, vendor_id, luid))) => {
            println!("primary_capture_adapter={name:?} vendor_id={vendor_id:04x} luid={luid}");
        }
        Ok(None) => println!("primary_capture_adapter=unavailable"),
        Err(error) => println!("primary_capture_adapter=status_error error={error:?}"),
    }
    for index in 0..16 {
        let adapter = match unsafe { factory.EnumAdapters1(index) } {
            Ok(adapter) => adapter,
            Err(_) => break,
        };
        let description = unsafe { adapter.GetDesc1()? };
        if description.VendorId != 0x10de {
            continue;
        }
        let name = adapter_name(&description);
        let luid = adapter_luid(&description);
        let mut device = None;
        let mut context = None;
        let mut feature_level = D3D_FEATURE_LEVEL(0);
        unsafe {
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                Some(&mut feature_level),
                Some(&mut context),
            )?;
        }
        return Ok(device.map(|device| (device, name, luid, feature_level)));
    }
    Ok(None)
}

fn main() -> Result<()> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let (surface_preflight, synthetic_frame_count, export_path) = match arguments.as_slice() {
        [] => (false, 0, None),
        [argument] if argument == "--surface-preflight" => (true, 0, None),
        [argument] if argument == "--encode-synthetic" => (false, 1, None),
        [encode, export, path] if encode == "--encode-synthetic" && export == "--write-annex-b" => {
            (false, 1, Some(PathBuf::from(path)))
        }
        [argument] if argument == "--encode-synthetic-burst" => {
            (false, gpu_surface::SYNTHETIC_BURST_FRAME_COUNT, None)
        }
        [argument] if argument == "--help" => {
            println!("mf-h264-mft-probe [--surface-preflight | --encode-synthetic [--write-annex-b <new-path>] | --encode-synthetic-burst]");
            println!("Default only enumerates MFTs; surface preflight does not encode; encode-synthetic submits one synthetic sample; encode-synthetic-burst submits 60 timestamped synthetic samples at 60 fps, all referencing one target-local NV12 texture.");
            return Ok(());
        }
        _ => {
            return Err(windows::core::Error::new(
                windows::Win32::Foundation::E_INVALIDARG,
                "Expected no arguments, --surface-preflight, --encode-synthetic [--write-annex-b <new-path>], or --encode-synthetic-burst",
            ));
        }
    };
    let encode_synthetic = synthetic_frame_count > 0;
    let _session = MediaFoundationSession::start()?;
    let input = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_NV12,
    };
    let output = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_H264,
    };
    let mut raw_activations = ptr::null_mut();
    let mut count = 0u32;
    let flags = MFT_ENUM_FLAG_HARDWARE
        | MFT_ENUM_FLAG_SYNCMFT
        | MFT_ENUM_FLAG_ASYNCMFT
        | MFT_ENUM_FLAG_SORTANDFILTER;
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            Some(&input),
            Some(&output),
            &mut raw_activations,
            &mut count,
        )?;
    }
    let mut activations = ActivationArray {
        items: raw_activations,
        count: count as usize,
    };
    let input_type = video_type(MFVideoFormat_NV12, None)?;
    let output_type = video_type(MFVideoFormat_H264, Some(4_000_000))?;
    let nvidia_device = match open_nvidia_d3d11_device() {
        Ok(Some((device, name, luid, feature_level))) => {
            println!(
                "nvidia_d3d11_device={name:?} luid={luid} feature_level=0x{:04x} status=ready",
                feature_level.0
            );
            Some((device, feature_level))
        }
        Ok(None) => {
            println!("nvidia_d3d11_device=unavailable");
            None
        }
        Err(error) => {
            println!("nvidia_d3d11_device=status_error error={error:?}");
            None
        }
    };
    let synthetic_sample = if surface_preflight || encode_synthetic {
        let Some((device, feature_level)) = nvidia_device.as_ref() else {
            return Err(windows::core::Error::new(
                windows::Win32::Foundation::E_FAIL,
                "Synthetic surface work requires the probe NVIDIA D3D11 device",
            ));
        };
        Some(gpu_surface::run(device, *feature_level, WIDTH, HEIGHT)?)
    } else {
        None
    };
    let synthetic_samples = if encode_synthetic {
        let Some((device, _)) = nvidia_device.as_ref() else {
            return Err(windows::core::Error::new(
                E_FAIL,
                "Synthetic encode requires the probe NVIDIA D3D11 device",
            ));
        };
        let Some(shared_sample) = synthetic_sample.as_ref() else {
            return Err(windows::core::Error::new(
                E_FAIL,
                "Synthetic shared NV12 sample was not created",
            ));
        };
        let samples = if synthetic_frame_count == 1 {
            vec![gpu_surface::make_encoder_local_sample(
                device,
                shared_sample,
                WIDTH,
                HEIGHT,
            )?]
        } else {
            gpu_surface::make_encoder_local_burst_samples(device, shared_sample, WIDTH, HEIGHT)?
        };
        if synthetic_frame_count == 1 {
            println!("synthetic_encoder_input=target_local_nv12 gpu_copy=true shared_surface_lock_held_during_copy=true cpu_pixel_map=false");
        } else {
            println!("synthetic_encoder_input=target_local_nv12 input_samples={} configured_fps={} distinct_imf_samples=true shared_texture_reused=true texture_mutated_after_copy=false gpu_copy_count=1 shared_surface_lock_held_during_copy=true cpu_pixel_map=false", samples.len(), FRAME_RATE);
        }
        samples
    } else {
        Vec::new()
    };
    drop(synthetic_sample);
    println!("hardware_flag_h264_nv12_mft_candidates={count}");
    let mut activated = 0usize;
    let mut d3d_manager_bound = 0usize;
    let mut negotiated = 0usize;
    let mut process_input_calls = 0usize;
    let mut process_output_calls = 0usize;
    let mut synthetic_encoded_bytes = 0u32;
    let mut synthetic_output_samples = 0usize;
    let mut synthetic_encode_error = None;
    let mut synthetic_encode_attempted = false;
    for index in 0..count as usize {
        let Some(activation) = (unsafe { activations.take(index) }) else {
            continue;
        };
        let friendly_name = activation_string(&activation, &MFT_FRIENDLY_NAME_Attribute)
            .unwrap_or_else(|| "unavailable".into());
        let vendor_id = activation_string(&activation, &MFT_ENUM_HARDWARE_VENDOR_ID_Attribute)
            .unwrap_or_else(|| "unavailable".into());
        let clsid = match unsafe { activation.GetGUID(&MFT_TRANSFORM_CLSID_Attribute) } {
            Ok(clsid) => clsid,
            Err(error) => {
                println!("candidate_index={index} name={friendly_name:?} vendor_id={vendor_id} clsid=unavailable error={error:?}");
                continue;
            }
        };
        let transform = match unsafe { activation.ActivateObject::<IMFTransform>() } {
            Ok(transform) => transform,
            Err(error) => {
                println!("candidate_index={index} name={friendly_name:?} vendor_id={vendor_id} clsid={clsid:?} activation=failed error={error:?}");
                continue;
            }
        };
        let mut activated_transform = ActivatedTransform {
            activation,
            transform,
            manager: None,
        };
        let transform = &activated_transform.transform;
        activated += 1;
        let attributes = match unsafe { transform.GetAttributes() } {
            Ok(attributes) => attributes,
            Err(error) => {
                println!("candidate_index={index} name={friendly_name:?} clsid={clsid:?} attributes=unavailable error={error:?}");
                continue;
            }
        };
        let asynchronous = unsafe { attributes.GetUINT32(&MF_TRANSFORM_ASYNC) }
            .map(|value| value != 0)
            .unwrap_or(false);
        if asynchronous {
            if let Err(error) = unsafe { attributes.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1) } {
                println!("candidate_index={index} name={friendly_name:?} clsid={clsid:?} async_unlock=failed error={error:?}");
                continue;
            }
        }
        let mut adapter_binding = "not_requested";
        if is_nvidia_candidate(&friendly_name, &vendor_id) {
            let Some((device, _feature_level)) = nvidia_device.as_ref() else {
                println!(
                    "candidate_index={index} name={friendly_name:?} adapter_binding=unavailable"
                );
                continue;
            };
            let d3d11_aware = unsafe { attributes.GetUINT32(&MF_SA_D3D11_AWARE) }
                .map(|value| value != 0)
                .unwrap_or(false);
            if !d3d11_aware {
                println!("candidate_index={index} name={friendly_name:?} adapter_binding=not_d3d11_aware");
                continue;
            }
            let mut reset_token = 0u32;
            let mut manager = None;
            if let Err(error) = unsafe { MFCreateDXGIDeviceManager(&mut reset_token, &mut manager) }
            {
                println!("candidate_index={index} name={friendly_name:?} adapter_binding=manager_create_failed error={error:?}");
                continue;
            }
            let Some(manager) = manager else {
                println!("candidate_index={index} name={friendly_name:?} adapter_binding=manager_missing");
                continue;
            };
            if let Err(error) = unsafe { manager.ResetDevice(device, reset_token) } {
                println!("candidate_index={index} name={friendly_name:?} adapter_binding=reset_failed error={error:?}");
                continue;
            }
            activated_transform.manager = Some(manager.clone());
            if let Err(error) = unsafe {
                transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)
            } {
                println!("candidate_index={index} name={friendly_name:?} adapter_binding=set_manager_failed error={error:?}");
                continue;
            }
            match verify_device_manager_binding(&manager, device) {
                Ok(true) => println!(
                    "candidate_index={index} dxgi_manager_locked_device=probe_target_same_com_identity=true"
                ),
                Ok(false) => {
                    println!("candidate_index={index} dxgi_manager_locked_device=identity_mismatch");
                    continue;
                }
                Err(error) => {
                    println!("candidate_index={index} dxgi_manager_locked_device=verification_failed error={error:?}");
                    continue;
                }
            }
            adapter_binding = "nvidia_d3d11_device_manager_bound";
            d3d_manager_bound += 1;
        }
        let negotiation = unsafe { transform.SetOutputType(0, &output_type, 0) }
            .and_then(|_| {
                let (selected_input_type, selected_index) =
                    preferred_nv12_input_type(transform, &input_type);
                println!("candidate_index={index} input_type_selection={selected_index:?}");
                unsafe { transform.SetInputType(0, &selected_input_type, 0) }
            })
            .and_then(|_| verify_negotiated_output_type(transform));
        match negotiation {
            Ok(()) => {
                negotiated += 1;
                println!(
                    "candidate_index={index} name={friendly_name:?} vendor_id={vendor_id} clsid={clsid:?} activation=ok async_transform={asynchronous} async_unlock={} adapter_binding={adapter_binding} type_negotiation=ok",
                    asynchronous
                );
                let mut input_info = MFT_INPUT_STREAM_INFO::default();
                let input_info_result = unsafe { transform.GetInputStreamInfo(0, &mut input_info) };
                let output_info_result = unsafe { transform.GetOutputStreamInfo(0) };
                match (input_info_result, output_info_result) {
                    (Ok(()), Ok(output_info)) => println!(
                        "candidate_index={index} mft_stream_info=input_flags:0x{:08x},input_properties:{},input_size:{},input_alignment:{},output_flags:0x{:08x},output_properties:{},output_size:{},output_alignment:{}",
                        input_info.dwFlags,
                        input_stream_flag_names(input_info.dwFlags),
                        input_info.cbSize,
                        input_info.cbAlignment,
                        output_info.dwFlags,
                        output_stream_flag_names(output_info.dwFlags),
                        output_info.cbSize,
                        output_info.cbAlignment
                    ),
                    (Err(error), _) => println!(
                        "candidate_index={index} mft_input_stream_info=unavailable error={error:?}"
                    ),
                    (_, Err(error)) => println!(
                        "candidate_index={index} mft_output_stream_info=unavailable error={error:?}"
                    ),
                }
                if encode_synthetic
                    && !synthetic_encode_attempted
                    && is_nvidia_candidate(&friendly_name, &vendor_id)
                {
                    synthetic_encode_attempted = true;
                    match encode_synthetic_samples(
                        transform,
                        &synthetic_samples,
                        &mut process_input_calls,
                        &mut process_output_calls,
                        export_path.is_some(),
                    ) {
                        Ok(stats) => {
                            if let Some(path) = export_path.as_deref() {
                                if let Err(error) = write_encoded_access_unit(path, &stats) {
                                    println!("synthetic_mft_export=failed error={error:?}");
                                    synthetic_encode_error = Some(error);
                                    continue;
                                }
                                println!("synthetic_mft_export=ok bytes={} output_samples=1 path={:?} synthetic_input=true desktop_frames_acquired=0", stats.encoded_access_unit.as_ref().map_or(0, Vec::len), path);
                            }
                            synthetic_encoded_bytes = stats.output_bytes;
                            synthetic_output_samples = stats.output_samples;
                            let output_fps = stats.output_fps();
                            println!("synthetic_mft_encode=ok candidate_index={index} name={friendly_name:?} input_samples={process_input_calls} output_samples={} output_calls={process_output_calls} encoded_bytes={} sps={} pps={} idr={} vcl={} wall_elapsed_ms={:.3} synthetic_mft_output_fps={output_fps:.3} output_fps_metric=returned_output_samples_per_wall_second wall_clock_scope=stream_start_through_drain_complete configured_input_fps={FRAME_RATE} unpaced_synthetic_input=true synthetic_input=true desktop_frames_acquired=0 desktop_performance_claimed=false physical_hardware_engine_not_verified=true", stats.output_samples, stats.output_bytes, stats.has_sps, stats.has_pps, stats.has_idr, stats.has_vcl, stats.elapsed.as_secs_f64() * 1000.0);
                        }
                        Err(error) => {
                            println!("synthetic_mft_encode=failed candidate_index={index} input_calls={process_input_calls} output_calls={process_output_calls} error={error:?}");
                            synthetic_encode_error = Some(error);
                        }
                    }
                }
            }
            Err(error) => {
                println!("candidate_index={index} name={friendly_name:?} vendor_id={vendor_id} clsid={clsid:?} activation=ok async_transform={asynchronous} adapter_binding={adapter_binding} type_negotiation=failed error={error:?}");
            }
        }
    }
    println!("activated_candidates={activated} d3d_manager_bound_candidates={d3d_manager_bound} type_negotiated_candidates={negotiated} mft_process_input_calls={process_input_calls} mft_process_output_calls={process_output_calls} synthetic_output_samples={synthetic_output_samples} synthetic_encoded_bytes={synthetic_encoded_bytes}");
    println!("physical_hardware_engine_not_verified=true");
    if let Some(error) = synthetic_encode_error {
        return Err(error);
    }
    if encode_synthetic && synthetic_encoded_bytes == 0 {
        return Err(windows::core::Error::new(
            E_FAIL,
            "No NVIDIA MFT encoded a synthetic sample",
        ));
    }
    Ok(())
}
