//! Visible authorized sessions use Desktop Duplication on one selected monitor.
//! Frames are pulled one at a time, losslessly, with no disk persistence or queue.
use serde::Serialize;
use std::sync::mpsc::{self, Sender, SyncSender};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use windows::core::Interface;
#[cfg(test)]
use windows::Win32::Foundation::POINT;
use windows::Win32::Foundation::{E_FAIL, HMODULE, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITORINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorInfo, CURSORINFO, CURSOR_SHOWING, MONITORINFOF_PRIMARY,
};

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    pub origin_x: i32,
    pub origin_y: i32,
}

pub struct Capture {
    requests: SyncSender<FrameRequest>,
    cancelled: Arc<AtomicBool>,
    current_display: DisplayInfo,
    input_epoch: u32,
    pending_input_epoch: Option<u32>,
}

pub struct FrameRequest {
    reply: Option<Sender<Result<Vec<u8>, String>>>,
    timeout_ms: u32,
    force_full: bool,
    display_switch: Option<DisplaySwitchRequest>,
}

struct DisplaySwitchRequest {
    display_id: String,
    reply: Sender<Result<DisplayInfo, String>>,
}

impl FrameRequest {
    pub fn new(reply: Sender<Result<Vec<u8>, String>>, timeout_ms: u32) -> Self {
        Self {
            reply: Some(reply),
            timeout_ms,
            force_full: false,
            display_switch: None,
        }
    }

    pub fn full_frame(reply: Sender<Result<Vec<u8>, String>>, timeout_ms: u32) -> Self {
        Self {
            reply: Some(reply),
            timeout_ms,
            force_full: true,
            display_switch: None,
        }
    }

    fn display_switch(display_id: String, reply: Sender<Result<DisplayInfo, String>>) -> Self {
        Self {
            reply: None,
            timeout_ms: 0,
            force_full: false,
            display_switch: Some(DisplaySwitchRequest { display_id, reply }),
        }
    }
}

const DEFAULT_ACQUIRE_TIMEOUT_MS: u32 = 40;
const MAX_FRAME_WAIT_MS: u32 = 500;
const MAX_ACQUIRE_SLICE_MS: u32 = 100;
const MAX_DESKTOP_REOPEN_ATTEMPTS: usize = 3;
const DESKTOP_REOPEN_RETRY_DELAY_MS: u64 = 25;
const MAX_DESKTOP_RECOVERY_CYCLES: usize = 2;

pub fn bounded_acquire_timeout_ms(requested_ms: Option<u32>) -> u32 {
    requested_ms
        .unwrap_or(DEFAULT_ACQUIRE_TIMEOUT_MS)
        .clamp(1, MAX_FRAME_WAIT_MS)
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    Ok(enumerate_attached_outputs()?
        .into_iter()
        .map(|output| output.display)
        .collect())
}

fn acquire_slice_timeout_ms(remaining: Duration) -> u32 {
    remaining
        .as_millis()
        .min(u128::from(MAX_ACQUIRE_SLICE_MS))
        .max(1) as u32
}

impl Capture {
    pub fn start() -> Result<Self, String> {
        let (tx, rx) = mpsc::sync_channel::<FrameRequest>(1);
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop = cancelled.clone();
        let (ready, check) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut desktop = match Desktop::open() {
                Ok(v) => {
                    let _ = ready.send(Ok(v.display.clone()));
                    v
                }
                Err(e) => {
                    let _ = ready.send(Err(e));
                    return;
                }
            };
            let mut force_full_after_switch = false;
            while let Ok(request) = rx.recv() {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                if let Some(switch) = request.display_switch {
                    if switch.display_id == desktop.display.id {
                        force_full_after_switch = true;
                        let _ = switch.reply.send(Ok(desktop.display.clone()));
                        continue;
                    }
                    let result = Desktop::open_display(Some(&switch.display_id)).map(|mut next| {
                        next.sequence = continued_capture_sequence(desktop.sequence, next.sequence);
                        let display = next.display.clone();
                        desktop = next;
                        force_full_after_switch = true;
                        display
                    });
                    let _ = switch.reply.send(result);
                    continue;
                }
                let Some(reply) = request.reply else {
                    continue;
                };
                let frame = if (request.force_full || force_full_after_switch)
                    && desktop.dimensions != (0, 0)
                {
                    desktop.full_snapshot()
                } else {
                    frame_with_recovery(&mut desktop, &stop, request.timeout_ms)
                };
                if force_full_after_switch && matches!(&frame, Ok(bytes) if !bytes.is_empty()) {
                    force_full_after_switch = false;
                }
                if stop.load(Ordering::Acquire) {
                    break;
                }
                let _ = reply.send(frame);
            }
        });
        let current_display = check
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "capture_start_timeout".to_string())??;
        Ok(Self {
            requests: tx,
            cancelled,
            current_display,
            input_epoch: 0,
            pending_input_epoch: None,
        })
    }

    pub fn current_display(&self) -> DisplayInfo {
        self.current_display.clone()
    }

    pub fn input_epoch(&self) -> u32 {
        self.input_epoch
    }

    pub fn accepts_input_epoch(&self, epoch: Option<u64>) -> bool {
        !self.cancelled.load(Ordering::Acquire)
            && epoch.unwrap_or(0) == u64::from(self.input_epoch)
            && self.pending_input_epoch.is_none()
    }

    pub fn confirm_display_switch(&mut self, input_epoch: u32) -> Result<(), String> {
        if self.pending_input_epoch != Some(input_epoch) || self.input_epoch != input_epoch {
            return Err("stale_display_epoch".into());
        }
        self.pending_input_epoch = None;
        Ok(())
    }

    pub fn select_display(&mut self, display_id: &str) -> Result<DisplayInfo, String> {
        if self.pending_input_epoch.is_some() {
            return Err("display_switch_pending".into());
        }
        let input_epoch = self
            .input_epoch
            .checked_add(1)
            .ok_or("display_switch_limit")?;
        let (reply, receiver) = mpsc::channel();
        self.requests
            .send(FrameRequest::display_switch(display_id.to_owned(), reply))
            .map_err(|_| "capture_worker_stopped".to_string())?;
        let display = receiver
            .recv()
            .map_err(|_| "capture_worker_stopped".to_string())??;
        self.current_display = display.clone();
        self.input_epoch = input_epoch;
        self.pending_input_epoch = Some(input_epoch);
        Ok(display)
    }

    pub fn requester(&self) -> SyncSender<FrameRequest> {
        self.requests.clone()
    }
}

fn should_reopen_after_capture_error(error: &str) -> bool {
    matches!(
        error,
        "desktop_capture_access_lost"
            | "desktop_capture_device_removed"
            | "desktop_capture_device_reset"
    )
}

fn continued_capture_sequence(previous: u32, reopened: u32) -> u32 {
    previous.max(reopened)
}

fn frame_with_recovery(
    desktop: &mut Desktop,
    cancelled: &AtomicBool,
    timeout_ms: u32,
) -> Result<Vec<u8>, String> {
    let mut frame = desktop.frame(cancelled, timeout_ms);
    for _ in 0..MAX_DESKTOP_RECOVERY_CYCLES {
        let should_reopen =
            matches!(&frame, Err(error) if should_reopen_after_capture_error(error));
        if !should_reopen {
            return frame;
        }
        if cancelled.load(Ordering::Acquire) {
            return Err("capture_cancelled".into());
        }
        let previous_sequence = desktop.sequence;
        let display_id = desktop.display.id.clone();
        let reopened = reopen_desktop(&display_id, cancelled)?;
        if reopened.display != desktop.display {
            cancelled.store(true, Ordering::Release);
            return Err("desktop_capture_topology_changed".into());
        }
        *desktop = reopened;
        desktop.sequence = continued_capture_sequence(previous_sequence, desktop.sequence);
        frame = desktop.frame(cancelled, timeout_ms);
    }
    frame
}

fn reopen_desktop(display_id: &str, cancelled: &AtomicBool) -> Result<Desktop, String> {
    for attempt in 0..MAX_DESKTOP_REOPEN_ATTEMPTS {
        if cancelled.load(Ordering::Acquire) {
            return Err("capture_cancelled".into());
        }
        match Desktop::open_display(Some(display_id)) {
            Ok(desktop) => return Ok(desktop),
            Err(_) if attempt + 1 < MAX_DESKTOP_REOPEN_ATTEMPTS => {
                std::thread::sleep(Duration::from_millis(DESKTOP_REOPEN_RETRY_DELAY_MS));
            }
            Err(_) => return Err("desktop_capture_reopen_failed".into()),
        }
    }
    Err("desktop_capture_reopen_failed".into())
}
impl Drop for Capture {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device_name(value: &str) -> [u16; 32] {
        let mut name = [0; 32];
        for (destination, source) in name.iter_mut().zip(value.encode_utf16()) {
            *destination = source;
        }
        name
    }

    #[test]
    fn display_selection_matches_only_the_exact_id() {
        let displays = vec![
            DisplayInfo {
                id: r"\\.\DISPLAY1".into(),
                name: "DISPLAY1".into(),
                width: 1920,
                height: 1080,
                is_primary: true,
                origin_x: 0,
                origin_y: 0,
            },
            DisplayInfo {
                id: r"\\.\DISPLAY2".into(),
                name: "DISPLAY2".into(),
                width: 2560,
                height: 1440,
                is_primary: false,
                origin_x: -2560,
                origin_y: 0,
            },
        ];

        assert_eq!(selected_display_index(&displays, None), Some(0));
        assert_eq!(
            selected_display_index(&displays, Some(r"\\.\DISPLAY2")),
            Some(1)
        );
        assert_eq!(selected_display_index(&displays, Some("DISPLAY2")), None);
        assert_eq!(
            selected_display_index(&displays, Some(r"\\.\MISSING")),
            None
        );
    }

    #[test]
    fn display_info_uses_descriptor_dimensions_and_virtual_origin() {
        let desc = DXGI_OUTPUT_DESC {
            DeviceName: device_name(r"\\.\DISPLAY2"),
            DesktopCoordinates: RECT {
                left: -2560,
                top: 80,
                right: 0,
                bottom: 1520,
            },
            ..Default::default()
        };

        let display = display_info_from_desc(&desc, false);

        assert_eq!(display.id, r"\\.\DISPLAY2");
        assert_eq!(display.name, "DISPLAY2");
        assert_eq!((display.width, display.height), (2560, 1440));
        assert_eq!((display.origin_x, display.origin_y), (-2560, 80));
        assert!(!display.is_primary);
    }

    #[test]
    fn display_info_serializes_with_the_public_camel_case_contract() {
        let display = DisplayInfo {
            id: "display-1".into(),
            name: "Display 1".into(),
            width: 1920,
            height: 1080,
            is_primary: true,
            origin_x: -1920,
            origin_y: 0,
        };

        let value = serde_json::to_value(display).unwrap();

        assert_eq!(value["isPrimary"], true);
        assert_eq!(value["originX"], -1920);
        assert_eq!(value["originY"], 0);
        assert!(value.get("is_primary").is_none());
    }

    #[test]
    fn acquire_timeout_tracks_requested_frame_period_with_a_bounded_event_wait() {
        assert_eq!(bounded_acquire_timeout_ms(None), 40);
        assert_eq!(bounded_acquire_timeout_ms(Some(17)), 17);
        assert_eq!(bounded_acquire_timeout_ms(Some(34)), 34);
        assert_eq!(bounded_acquire_timeout_ms(Some(0)), 1);
        assert_eq!(bounded_acquire_timeout_ms(Some(1_000)), 500);
    }

    #[test]
    fn frame_requests_distinguish_incremental_reads_from_full_baseline_resyncs() {
        let (reply, _receiver) = mpsc::channel::<Result<Vec<u8>, String>>();
        assert!(!FrameRequest::new(reply, 40).force_full);
        let (reply, _receiver) = mpsc::channel::<Result<Vec<u8>, String>>();
        assert!(FrameRequest::full_frame(reply, 40).force_full);
    }

    #[test]
    fn long_event_waits_are_split_into_cancellation_safe_acquire_slices() {
        assert_eq!(acquire_slice_timeout_ms(Duration::from_millis(500)), 100);
        assert_eq!(acquire_slice_timeout_ms(Duration::from_millis(80)), 80);
        assert_eq!(acquire_slice_timeout_ms(Duration::from_micros(500)), 1);
    }

    #[test]
    fn only_dxgi_access_loss_reopens_the_duplication_session() {
        assert!(should_reopen_after_capture_error(
            "desktop_capture_access_lost"
        ));
        assert!(should_reopen_after_capture_error(
            "desktop_capture_device_removed"
        ));
        assert!(should_reopen_after_capture_error(
            "desktop_capture_device_reset"
        ));
        assert!(!should_reopen_after_capture_error(
            "desktop_capture_interrupted"
        ));
        assert!(!should_reopen_after_capture_error("capture_cancelled"));
    }

    #[test]
    fn reopened_desktop_preserves_the_monotonic_frame_sequence() {
        assert_eq!(continued_capture_sequence(17, 0), 17);
        assert_eq!(continued_capture_sequence(17, 21), 21);
        assert_eq!(continued_capture_sequence(0, 0), 0);
    }

    #[test]
    fn nv12_packets_use_half_resolution_chroma_and_even_damage_bounds() {
        assert_eq!(nv12_payload_bytes(1280, 720), Some(1_382_400));
        assert_eq!(nv12_payload_bytes(1279, 720), None);
        let dirty = [RECT {
            left: 3,
            top: 5,
            right: 11,
            bottom: 13,
        }];
        let (rect, full) = nv12_damage_region(&dirty, 1280, 720).unwrap();
        assert!(!full);
        assert_eq!(
            (rect.left, rect.top, rect.right, rect.bottom),
            (2, 4, 12, 14)
        );
    }

    #[test]
    fn nv12_row_packing_skips_staging_padding_for_both_planes() {
        let width = 8usize;
        let height = 4usize;
        let pitch = 10usize;
        let mut mapped = vec![0u8; pitch * height * 3 / 2];
        for row in 0..height {
            for column in 0..pitch {
                mapped[row * pitch + column] = (row * 16 + column) as u8;
            }
        }
        let chroma = pitch * height;
        for row in 0..height / 2 {
            for column in 0..pitch {
                mapped[chroma + row * pitch + column] = (128 + row * 16 + column) as u8;
            }
        }
        let mut packet = Vec::new();
        assert!(append_nv12_region(
            &mut packet,
            &mapped,
            pitch,
            width as u32,
            height as u32,
            RECT {
                left: 2,
                top: 0,
                right: 6,
                bottom: 2
            },
        ));
        assert_eq!(packet, [2, 3, 4, 5, 18, 19, 20, 21, 130, 131, 132, 133]);
    }

    #[test]
    fn nv12_force_full_snapshot_preserves_the_current_y_and_uv_baseline() {
        let mapped = [16, 32, 48, 64, 80, 96, 128, 144, 160, 176, 1, 2];
        let packet = build_nv12_full_packet(4, 2, 9, (3, 1), &mapped, 4).unwrap();
        let header = u32::from_le_bytes(packet[0..4].try_into().unwrap());
        assert_eq!(header & 0xe000_0000, FULL_V1 | NV12_V1);
        assert_eq!(u32::from_le_bytes(packet[4..8].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(packet[8..12].try_into().unwrap()), 3);
        assert_eq!(i32::from_le_bytes(packet[12..16].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(packet[16..20].try_into().unwrap()), 9);
        assert_eq!(&packet[20..], &mapped[..12]);
    }

    #[test]
    fn nv12_damage_falls_back_to_full_frame_for_large_or_odd_displays() {
        let large = [RECT {
            left: 0,
            top: 0,
            right: 1000,
            bottom: 600,
        }];
        let (rect, full) = nv12_damage_region(&large, 1280, 720).unwrap();
        assert!(full);
        assert_eq!(
            (rect.left, rect.top, rect.right, rect.bottom),
            (0, 0, 1280, 720)
        );
        assert_eq!(nv12_damage_region(&large, 1279, 720), None);
    }

    #[test]
    fn capture_pixel_format_changes_require_a_new_full_baseline() {
        assert!(capture_format_requires_full(false, true));
        assert!(!capture_format_requires_full(true, true));
        assert!(capture_format_requires_full(true, false));
        assert!(!capture_format_requires_full(false, false));
    }

    #[test]
    fn unchanged_cursor_updates_are_not_published_as_duplicate_packets() {
        assert!(cursor_packet_needed(None, (10, 20)));
        assert!(!cursor_packet_needed(Some((10, 20)), (10, 20)));
        assert!(cursor_packet_needed(Some((10, 20)), (11, 20)));
        assert!(cursor_packet_needed(Some((-1, -1)), (10, 20)));
    }

    #[test]
    fn absolute_cursor_coordinates_are_localized_to_the_primary_output() {
        assert_eq!(
            local_cursor_position((-1800, 100), (-1920, 0), (1920, 1080)),
            (120, 100)
        );
        assert_eq!(
            local_cursor_position((220, 840), (100, 40), (1920, 1080)),
            (120, 800)
        );
        assert_eq!(
            local_cursor_position((99, 40), (100, 40), (1920, 1080)),
            (-1, -1)
        );
        assert_eq!(
            local_cursor_position((2020, 40), (100, 40), (1920, 1080)),
            (-1, -1)
        );
        assert_eq!(
            local_cursor_position((i32::MIN, 0), (i32::MAX, 0), (1920, 1080)),
            (-1, -1)
        );
    }

    #[test]
    fn display_selection_requires_the_system_primary_monitor_flag() {
        assert!(is_primary_monitor(MONITORINFOF_PRIMARY));
        assert!(is_primary_monitor(MONITORINFOF_PRIMARY | 0x10));
        assert!(!is_primary_monitor(0));
        assert!(!is_primary_monitor(0x10));
    }

    #[test]
    fn percentile_ms_uses_nearest_rank_and_rejects_invalid_inputs() {
        let samples: Vec<f64> = (1..=100).map(f64::from).collect();
        assert_eq!(percentile_ms(&samples, 0.50), Some(50.0));
        assert_eq!(percentile_ms(&samples, 0.95), Some(95.0));
        assert_eq!(percentile_ms(&samples, 0.99), Some(99.0));
        assert_eq!(percentile_ms(&samples, 1.0), Some(100.0));
        assert_eq!(percentile_ms(&samples, f64::NAN), None);
        assert_eq!(percentile_ms(&[], 0.95), None);
    }

    #[test]
    fn staging_layout_rebuilds_for_format_changes_even_when_dimensions_match() {
        let mut desc = D3D11_TEXTURE2D_DESC {
            Width: 3840,
            Height: 2160,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            ..Default::default()
        };
        assert!(staging_needs_rebuild((0, 0), None, &desc));
        assert!(!staging_needs_rebuild(
            (3840, 2160),
            Some(DXGI_FORMAT_B8G8R8A8_UNORM),
            &desc
        ));
        desc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
        assert!(staging_needs_rebuild(
            (3840, 2160),
            Some(DXGI_FORMAT_B8G8R8A8_UNORM),
            &desc
        ));
        assert!(!staging_needs_rebuild(
            (3840, 2160),
            Some(DXGI_FORMAT_R16G16B16A16_FLOAT),
            &desc
        ));
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        assert!(staging_needs_rebuild(
            (3840, 2160),
            Some(DXGI_FORMAT_R16G16B16A16_FLOAT),
            &desc
        ));
        desc.Width = 1920;
        assert!(staging_needs_rebuild(
            (3840, 2160),
            Some(DXGI_FORMAT_B8G8R8A8_UNORM),
            &desc
        ));
        assert!(staging_needs_rebuild((1920, 2160), None, &desc));
    }

    #[test]
    fn staging_cache_reuses_the_alternate_format_until_dimensions_change() {
        let mut desc = D3D11_TEXTURE2D_DESC {
            Width: 2560,
            Height: 1600,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            ..Default::default()
        };
        assert_eq!(
            staging_selection(
                (2560, 1600),
                Some(DXGI_FORMAT_B8G8R8A8_UNORM),
                Some(DXGI_FORMAT_R16G16B16A16_FLOAT),
                &desc,
            ),
            StagingSelection::Current,
        );
        desc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
        assert_eq!(
            staging_selection(
                (2560, 1600),
                Some(DXGI_FORMAT_B8G8R8A8_UNORM),
                Some(DXGI_FORMAT_R16G16B16A16_FLOAT),
                &desc,
            ),
            StagingSelection::Alternate,
        );
        desc.Format = DXGI_FORMAT_B8G8R8A8_TYPELESS;
        assert_eq!(
            staging_selection(
                (2560, 1600),
                Some(DXGI_FORMAT_B8G8R8A8_UNORM),
                Some(DXGI_FORMAT_R16G16B16A16_FLOAT),
                &desc,
            ),
            StagingSelection::Allocate,
        );
        assert_eq!(
            staging_selection(
                (1920, 1200),
                Some(DXGI_FORMAT_B8G8R8A8_UNORM),
                Some(DXGI_FORMAT_R16G16B16A16_FLOAT),
                &desc,
            ),
            StagingSelection::Allocate,
        );
    }

    #[test]
    fn tight_bgra8_region_span_requires_full_width_and_exact_stride() {
        let region = RECT {
            left: 0,
            top: 2,
            right: 10,
            bottom: 5,
        };
        assert_eq!(tight_bgra8_region_span(&region, 10, 8, 40), Some((80, 120)));
        assert_eq!(
            tight_bgra8_region_span(&RECT { left: 1, ..region }, 10, 8, 40,),
            None
        );
        assert_eq!(tight_bgra8_region_span(&region, 10, 8, 48), None);
        assert_eq!(
            tight_bgra8_region_span(
                &RECT {
                    bottom: 9,
                    ..region
                },
                10,
                8,
                40,
            ),
            None
        );
    }

    #[test]
    fn binary16_decoder_handles_zero_subnormal_normal_and_special_values() {
        assert_eq!(half_to_f32(0x0000), 0.0);
        assert_eq!(half_to_f32(0x8000), -0.0);
        assert!((half_to_f32(0x0001) - 5.960_464_5e-8).abs() < 1e-13);
        assert_eq!(half_to_f32(0x3800), 0.5);
        assert_eq!(half_to_f32(0x3c00), 1.0);
        assert!(half_to_f32(0x7c00).is_infinite());
        assert!(half_to_f32(0x7e00).is_nan());
    }

    #[test]
    fn hdr_tone_map_preserves_sdr_midtones_and_compresses_highlights_monotonically() {
        assert_eq!(linear_sc_rgb_to_srgb8(0.0), 0);
        assert_eq!(linear_sc_rgb_to_srgb8(-1.0), 0);
        assert_eq!(linear_sc_rgb_to_srgb8(f32::NAN), 0);
        assert_eq!(linear_sc_rgb_to_srgb8(f32::INFINITY), 0);
        // scRGB reference white maps to 0.9 linear, encoded as ~0.955 sRGB.
        assert!((linear_sc_rgb_to_srgb8(1.0) as i16 - 243).abs() <= 1);
        assert!((linear_sc_rgb_to_srgb8(0.18) as i16 - 111).abs() <= 1);
        let samples = [0.0, 0.001, 0.01, 0.18, 0.5, 1.0, 1.1, 2.0, 8.0, 65_504.0];
        let mapped: Vec<_> = samples
            .iter()
            .map(|value| linear_sc_rgb_to_srgb8(*value))
            .collect();
        assert!(mapped.windows(2).all(|pair| pair[0] <= pair[1]));
        assert!(mapped[5] < mapped[6] && mapped[6] < mapped[7]);
        assert_eq!(mapped[9], 255);
    }

    #[test]
    fn hdr_tone_map_is_dense_and_monotonic_across_positive_half_values() {
        let mut previous = 0u8;
        let mut used = [false; 256];
        for bits in 0..=0x4800u16 {
            let mapped = linear_sc_rgb_to_srgb8(half_to_f32(bits));
            assert!(
                mapped >= previous,
                "tone map reversed at binary16 {bits:#06x}"
            );
            assert!(
                mapped - previous <= 1,
                "tone map banded at binary16 {bits:#06x}"
            );
            used[mapped as usize] = true;
            previous = mapped;
        }
        assert!(used.iter().filter(|value| **value).count() >= 240);
    }

    #[test]
    fn hdr_pixel_conversion_outputs_opaque_bgra_and_ignores_source_alpha() {
        let red = hdr_lut()[0x3c00]; // 1.0
        let green = hdr_lut()[0x3800]; // 0.5
        let blue = hdr_lut()[0x0000]; // 0.0
        let pixel = hdr_rgba16_to_bgra8([0x3c00, 0x3800, 0x0000, 0x0000]);
        assert_eq!(pixel, [blue, green, red, 255]);
        let transparent = hdr_rgba16_to_bgra8([0x3c00, 0x3800, 0x0000, 0x7c00]);
        assert_eq!(transparent[3], 255);
        assert_eq!(&pixel[..3], &transparent[..3]);
    }

    #[test]
    fn hdr_row_writer_matches_scalar_mapping_without_intermediate_pixel_vectors() {
        let pixels: [[u16; 4]; 2] = [
            [0x3c00, 0x3800, 0x0000, 0x0000],
            [0x4000, 0x3555, 0x3400, 0x7c00],
        ];
        let source: Vec<u8> = pixels
            .iter()
            .flat_map(|pixel| pixel.iter().flat_map(|channel| channel.to_le_bytes()))
            .collect();
        let mut destination = [std::mem::MaybeUninit::uninit(); 8];
        write_hdr_rgba16_bgra8_row(&source, &mut destination, hdr_lut());
        let output = unsafe {
            std::slice::from_raw_parts(destination.as_ptr().cast::<u8>(), destination.len())
        };
        let expected: Vec<u8> = pixels
            .iter()
            .flat_map(|pixel| hdr_rgba16_to_bgra8(*pixel))
            .collect();
        assert_eq!(output, expected);
    }

    #[test]
    fn bgra_region_writer_skips_source_padding_and_matches_row_bytes() {
        let source: Vec<u8> = (0..36).collect();
        let mut destination = [std::mem::MaybeUninit::uninit(); 24];
        write_bgra8_rows(&source, 4, 12, 8, 3, &mut destination);
        let output = unsafe {
            std::slice::from_raw_parts(destination.as_ptr().cast::<u8>(), destination.len())
        };
        assert_eq!(
            output,
            &[
                4, 5, 6, 7, 8, 9, 10, 11, 16, 17, 18, 19, 20, 21, 22, 23, 28, 29, 30, 31, 32, 33,
                34, 35
            ]
        );
    }

    #[test]
    fn sparse_dirty_regions_stay_separate_and_cover_every_changed_pixel() {
        let input = [
            RECT {
                left: 0,
                top: 0,
                right: 2,
                bottom: 2,
            },
            RECT {
                left: 8,
                top: 8,
                right: 10,
                bottom: 10,
            },
        ];
        let regions = changed_regions(&input, &[], 10, 10).unwrap();
        assert_eq!(regions.len(), 2);
        assert_regions_cover_and_do_not_overlap(&input, &regions, 10, 10);
    }

    #[test]
    fn overlapping_dirty_rectangles_merge_until_the_output_is_disjoint() {
        let input = [
            RECT {
                left: 1,
                top: 1,
                right: 5,
                bottom: 5,
            },
            RECT {
                left: 4,
                top: 2,
                right: 8,
                bottom: 6,
            },
            RECT {
                left: 7,
                top: 4,
                right: 9,
                bottom: 8,
            },
        ];
        let regions = changed_regions(&input, &[], 12, 12).unwrap();
        assert_eq!(regions.len(), 1);
        assert_regions_cover_and_do_not_overlap(&input, &regions, 12, 12);
    }

    #[test]
    fn exactly_adjoining_regions_merge_without_reading_extra_pixels() {
        let input = [
            RECT {
                left: 1,
                top: 1,
                right: 3,
                bottom: 3,
            },
            RECT {
                left: 3,
                top: 1,
                right: 5,
                bottom: 3,
            },
            RECT {
                left: 15,
                top: 15,
                right: 17,
                bottom: 17,
            },
        ];
        let regions = changed_regions(&input, &[], 20, 20).unwrap();
        assert_eq!(regions.len(), 2);
        assert!(regions
            .iter()
            .any(|rect| rect.left == 1 && rect.top == 1 && rect.right == 5 && rect.bottom == 3));
        assert_regions_cover_and_do_not_overlap(&input, &regions, 20, 20);
    }

    #[test]
    fn partially_adjoining_regions_merge_at_the_four_pixel_wire_cost_threshold() {
        let input = [
            RECT {
                left: 1,
                top: 1,
                right: 3,
                bottom: 3,
            },
            RECT {
                left: 3,
                top: 2,
                right: 5,
                bottom: 4,
            },
            RECT {
                left: 90,
                top: 90,
                right: 92,
                bottom: 92,
            },
        ];
        let regions = changed_regions(&input, &[], 100, 100).unwrap();
        assert_eq!(regions.len(), 2);
        assert!(regions
            .iter()
            .any(|rect| rect.left == 1 && rect.top == 1 && rect.right == 5 && rect.bottom == 4));
        assert_regions_cover_and_do_not_overlap(&input, &regions, 100, 100);
    }

    #[test]
    fn adjoining_regions_stay_separate_when_extra_area_exceeds_saved_header() {
        let input = [
            RECT {
                left: 1,
                top: 1,
                right: 3,
                bottom: 3,
            },
            RECT {
                left: 3,
                top: 3,
                right: 5,
                bottom: 5,
            },
            RECT {
                left: 90,
                top: 90,
                right: 92,
                bottom: 92,
            },
        ];
        let regions = changed_regions(&input, &[], 100, 100).unwrap();
        assert_eq!(regions.len(), 3);
        assert_regions_cover_and_do_not_overlap(&input, &regions, 100, 100);
    }

    #[test]
    fn nearby_regions_use_one_box_when_headers_cost_more_than_extra_pixels() {
        let input = [
            RECT {
                left: 1,
                top: 1,
                right: 3,
                bottom: 3,
            },
            RECT {
                left: 4,
                top: 1,
                right: 6,
                bottom: 3,
            },
        ];
        let regions = changed_regions(&input, &[], 20, 20).unwrap();
        assert_eq!(regions.len(), 1);
        assert_regions_cover_and_do_not_overlap(&input, &regions, 20, 20);
    }

    #[test]
    fn widespread_and_invalid_metadata_fall_back_to_full_frame() {
        for rect in [
            RECT {
                left: -1,
                top: 0,
                right: 10,
                bottom: 10,
            },
            RECT {
                left: 0,
                top: 0,
                right: 101,
                bottom: 10,
            },
            RECT {
                left: 20,
                top: 0,
                right: 10,
                bottom: 10,
            },
            RECT {
                left: 0,
                top: 0,
                right: 100,
                bottom: 100,
            },
        ] {
            assert!(changed_regions(&[rect], &[], 100, 100).is_none());
        }
        assert!(changed_regions(&[], &[], 100, 100).is_none());
        assert!(changed_regions(
            &[RECT {
                left: 0,
                top: 0,
                right: 1,
                bottom: 1
            }; MAX_CHANGE_RECTS + 1],
            &[],
            100,
            100
        )
        .is_none());
    }

    #[test]
    fn rect_count_over_wire_limit_uses_one_cost_checked_box() {
        let rects: Vec<_> = (0..MAX_DELTA_RECTS + 1)
            .map(|index| RECT {
                left: (index as i32) * 3,
                top: 0,
                right: (index as i32) * 3 + 1,
                bottom: 1,
            })
            .collect();
        assert_eq!(changed_regions(&rects, &[], 1000, 100).unwrap().len(), 1);
    }

    #[test]
    fn current_texture_patches_reconstruct_scroll_with_overlapping_dirty_pixels() {
        let width = 8usize;
        let height = 5usize;
        let previous: Vec<_> = (0..width * height).collect();
        let mut current = previous.clone();
        let movement = DXGI_OUTDUPL_MOVE_RECT {
            SourcePoint: POINT { x: 0, y: 1 },
            DestinationRect: RECT {
                left: 1,
                top: 2,
                right: 4,
                bottom: 4,
            },
        };
        let dirty = [
            // Newly drawn pixels in the destination must win over an old move.
            RECT {
                left: 2,
                top: 3,
                right: 3,
                bottom: 4,
            },
            RECT {
                left: 7,
                top: 0,
                right: 8,
                bottom: 1,
            },
        ];
        for y in 0..2 {
            let source = (y + 1) * width;
            let destination = (y + 2) * width + 1;
            current[destination..destination + 3].copy_from_slice(&previous[source..source + 3]);
        }
        current[3 * width + 2] = 100;
        current[7] = 200;
        let regions = changed_regions(&dirty, &[movement], width as u32, height as u32).unwrap();
        assert_regions_cover_and_do_not_overlap(
            &[movement.DestinationRect, dirty[0], dirty[1]],
            &regions,
            width as u32,
            height as u32,
        );
        let mut rebuilt = previous;
        for region in regions {
            for y in region.top as usize..region.bottom as usize {
                let row = y * width + region.left as usize..y * width + region.right as usize;
                rebuilt[row.clone()].copy_from_slice(&current[row]);
            }
        }
        assert_eq!(rebuilt, current);
    }

    #[test]
    fn move_only_uses_destination_pixels_and_rejects_out_of_bounds_sources() {
        let mut movement = DXGI_OUTDUPL_MOVE_RECT {
            SourcePoint: POINT { x: 9, y: 4 },
            DestinationRect: RECT {
                left: 3,
                top: 2,
                right: 5,
                bottom: 4,
            },
        };
        assert!(changed_regions(&[], &[movement], 10, 8).is_none());
        movement.SourcePoint.x = 8;
        let regions = changed_regions(&[], &[movement], 10, 8).unwrap();
        assert_eq!(regions.as_slice(), &[movement.DestinationRect]);
    }

    fn assert_regions_cover_and_do_not_overlap(
        input: &[RECT],
        output: &[RECT],
        width: u32,
        height: u32,
    ) {
        for rect in output {
            assert!(rect.left >= 0 && rect.top >= 0);
            assert!(rect.right > rect.left && rect.bottom > rect.top);
            assert!(rect.right as u32 <= width && rect.bottom as u32 <= height);
        }
        for (index, left) in output.iter().enumerate() {
            for right in output.iter().skip(index + 1) {
                assert!(!rectangles_overlap(left, right));
            }
        }
        for y in 0..height as i32 {
            for x in 0..width as i32 {
                let changed = input.iter().any(|rect| {
                    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
                });
                let transmitted = output.iter().any(|rect| {
                    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
                });
                assert!(!changed || transmitted, "dirty pixel ({x},{y}) omitted");
            }
        }
    }

    /// Explicit operator-only smoke check. No frame contents are written or logged.
    #[test]
    #[ignore = "requires a visible, unlocked Windows desktop and explicit environment opt-in"]
    fn primary_display_capture_smoke() {
        assert_eq!(
            std::env::var("REMOTEASSIST_CAPTURE_SMOKE").as_deref(),
            Ok("1")
        );
        let started = std::time::Instant::now();
        let capture = Capture::start().expect("primary desktop duplication must start");
        let sender = capture.requester();
        let mut frames = 0;
        let mut full_frames = 0;
        let mut delta_frames = 0;
        let mut nv12_frames = 0;
        let mut multi_rect_frames = 0;
        let mut total_delta_rects = 0;
        let mut cursor_packets = 0;
        let mut bytes = 0;
        let mut raw_equivalent = 0u64;
        let mut sequence = 0;
        let mut dimensions = (0, 0);
        let requested = std::env::var("REMOTEASSIST_CAPTURE_SAMPLES")
            .ok()
            .and_then(|value| value.parse::<usize>().ok());
        let require_frame =
            std::env::var("REMOTEASSIST_CAPTURE_REQUIRE_FRAME").as_deref() == Ok("1");
        let samples = requested.unwrap_or(12).clamp(1, 300);
        let mut response_ms = Vec::with_capacity(samples);
        let mut requests = 0usize;
        let mut request_window_started = None;
        let mut request_window_ended = None;
        let mut empty_frames = 0usize;
        for _ in 0..samples {
            requests += 1;
            let request_started = std::time::Instant::now();
            request_window_started.get_or_insert(request_started);
            let (tx, rx) = mpsc::channel();
            sender
                .try_send(FrameRequest::new(tx, DEFAULT_ACQUIRE_TIMEOUT_MS))
                .unwrap();
            let frame = rx
                .recv_timeout(Duration::from_secs(2))
                .unwrap()
                .expect("frame capture must succeed");
            request_window_ended = Some(std::time::Instant::now());
            response_ms.push(request_started.elapsed().as_secs_f64() * 1000.0);
            if frame.is_empty() {
                empty_frames += 1;
                continue;
            }
            assert!(frame.len() >= 16);
            let tagged_width = u32::from_le_bytes(frame[0..4].try_into().unwrap());
            let nv12 = tagged_width & NV12_V1 != 0;
            let width = tagged_width & if nv12 { 0x1fff_ffff } else { 0x3fff_ffff };
            let height = u32::from_le_bytes(frame[4..8].try_into().unwrap());
            assert!(width > 0 && height > 0 && u64::from(width) * u64::from(height) <= 33_177_600);
            if nv12 {
                assert_eq!(width % 2, 0);
                assert_eq!(height % 2, 0);
                nv12_frames += 1;
            }
            bytes += frame.len();
            if frame.len() == 16 {
                raw_equivalent += 16;
                cursor_packets += 1;
                continue;
            }
            raw_equivalent += 20
                + if nv12 {
                    u64::try_from(nv12_payload_bytes(width, height).unwrap()).unwrap()
                } else {
                    u64::from(width) * u64::from(height) * 4
                };
            let next = u32::from_le_bytes(frame[16..20].try_into().unwrap());
            assert_eq!(next, sequence + 1);
            if tagged_width & FULL_V1 != 0 {
                let pixel_bytes = if nv12 {
                    nv12_payload_bytes(width, height).unwrap()
                } else {
                    width as usize * height as usize * 4
                };
                assert_eq!(frame.len(), 20 + pixel_bytes);
                full_frames += 1;
            } else {
                assert_eq!(tagged_width & DELTA_V1, DELTA_V1);
                assert_eq!(
                    u32::from_le_bytes(frame[20..24].try_into().unwrap()),
                    sequence
                );
                let count = u32::from_le_bytes(frame[24..28].try_into().unwrap()) as usize;
                assert!((1..=MAX_DELTA_RECTS).contains(&count));
                if count > 1 {
                    multi_rect_frames += 1;
                }
                total_delta_rects += count;
                let mut offset = 28usize;
                let mut previous_regions = Vec::with_capacity(count);
                for _ in 0..count {
                    let x = u32::from_le_bytes(frame[offset..offset + 4].try_into().unwrap());
                    let y = u32::from_le_bytes(frame[offset + 4..offset + 8].try_into().unwrap());
                    let w = u32::from_le_bytes(frame[offset + 8..offset + 12].try_into().unwrap());
                    let h = u32::from_le_bytes(frame[offset + 12..offset + 16].try_into().unwrap());
                    offset += 16;
                    assert!(w > 0 && h > 0 && x + w <= width && y + h <= height);
                    if nv12 {
                        assert_eq!(x % 2, 0);
                        assert_eq!(y % 2, 0);
                        assert_eq!(w % 2, 0);
                        assert_eq!(h % 2, 0);
                    }
                    let region = RECT {
                        left: x as i32,
                        top: y as i32,
                        right: (x + w) as i32,
                        bottom: (y + h) as i32,
                    };
                    assert!(previous_regions
                        .iter()
                        .all(|other| !rectangles_overlap(other, &region)));
                    previous_regions.push(region);
                    offset += if nv12 {
                        nv12_payload_bytes(w, h).unwrap()
                    } else {
                        w as usize * h as usize * 4
                    };
                }
                assert_eq!(frame.len(), offset);
                delta_frames += 1;
            }
            sequence = next;
            dimensions = (width, height);
            frames += 1;
            if requested.is_none() && frames == 3 {
                break;
            }
        }
        drop(capture);
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        let request_window_ms = request_window_started
            .zip(request_window_ended)
            .map(|(first, last)| last.duration_since(first).as_secs_f64() * 1000.0)
            .unwrap_or_default();
        let request_rate = if request_window_ms > 0.0 {
            requests as f64 * 1000.0 / request_window_ms
        } else {
            0.0
        };
        let pixel_fps = if request_window_ms > 0.0 {
            frames as f64 * 1000.0 / request_window_ms
        } else {
            0.0
        };
        eprintln!(
            "capture_smoke dimensions={}x{} requests={} frames={} nv12_frames={} full={} delta={} multi_rect_frames={} total_delta_rects={} cursor={} empty_timeouts={} bytes={} raw_equivalent_bytes={} total_elapsed_ms={:.1} request_window_ms={:.1} request_rate_per_s={:.1} pixel_fps={:.1} dxgi_reply_p50_ms={:.2} dxgi_reply_p95_ms={:.2} dxgi_reply_p99_ms={:.2} dxgi_reply_max_ms={:.2}",
            dimensions.0,
            dimensions.1,
            requests,
            frames,
            nv12_frames,
            full_frames,
            delta_frames,
            multi_rect_frames,
            total_delta_rects,
            cursor_packets,
            empty_frames,
            bytes,
            raw_equivalent,
            elapsed_ms,
            request_window_ms,
            request_rate,
            pixel_fps,
            percentile_ms(&response_ms, 0.50).unwrap_or_default(),
            percentile_ms(&response_ms, 0.95).unwrap_or_default(),
            percentile_ms(&response_ms, 0.99).unwrap_or_default(),
            response_ms.iter().copied().fold(0.0_f64, f64::max)
        );
        if require_frame {
            assert!(
                frames > 0,
                "no pixel frame arrived; cursor_packets={cursor_packets}, empty_timeouts={empty_frames}"
            );
        }
    }
}

#[cfg(test)]
fn percentile_ms(samples: &[f64], fraction: f64) -> Option<f64> {
    if samples.is_empty() || !fraction.is_finite() || !(0.0..=1.0).contains(&fraction) {
        return None;
    }
    let mut ordered = samples.to_vec();
    ordered.sort_by(f64::total_cmp);
    let index = ((ordered.len() as f64 * fraction).ceil() as usize).saturating_sub(1);
    ordered.get(index).copied()
}
struct Desktop {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    display: DisplayInfo,
    staging: Option<ID3D11Texture2D>,
    alternate_staging: Option<ID3D11Texture2D>,
    nv12_processor: Option<ID3D11VideoProcessor>,
    nv12_enumerator: Option<ID3D11VideoProcessorEnumerator>,
    nv12_output: Option<ID3D11Texture2D>,
    nv12_output_view: Option<ID3D11VideoProcessorOutputView>,
    nv12_staging: Option<ID3D11Texture2D>,
    nv12_dimensions: (u32, u32),
    nv12_unavailable_dimensions: (u32, u32),
    last_packet_nv12: bool,
    dimensions: (u32, u32),
    desktop_origin: (i32, i32),
    staging_format: Option<DXGI_FORMAT>,
    alternate_staging_format: Option<DXGI_FORMAT>,
    sequence: u32,
    last_cursor: Option<(i32, i32)>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StagingSelection {
    Current,
    Alternate,
    Allocate,
}

fn staging_selection(
    dimensions: (u32, u32),
    current_format: Option<DXGI_FORMAT>,
    alternate_format: Option<DXGI_FORMAT>,
    source: &D3D11_TEXTURE2D_DESC,
) -> StagingSelection {
    if dimensions != (source.Width, source.Height) {
        return StagingSelection::Allocate;
    }
    if current_format == Some(source.Format) {
        StagingSelection::Current
    } else if alternate_format == Some(source.Format) {
        StagingSelection::Alternate
    } else {
        StagingSelection::Allocate
    }
}

fn staging_needs_rebuild(
    dimensions: (u32, u32),
    format: Option<DXGI_FORMAT>,
    source: &D3D11_TEXTURE2D_DESC,
) -> bool {
    dimensions != (source.Width, source.Height) || format != Some(source.Format)
}

fn cursor_packet_needed(previous: Option<(i32, i32)>, current: (i32, i32)) -> bool {
    previous != Some(current)
}

fn local_cursor_position(
    screen_position: (i32, i32),
    desktop_origin: (i32, i32),
    dimensions: (u32, u32),
) -> (i32, i32) {
    let Some(x) = screen_position.0.checked_sub(desktop_origin.0) else {
        return (-1, -1);
    };
    let Some(y) = screen_position.1.checked_sub(desktop_origin.1) else {
        return (-1, -1);
    };
    if x < 0 || y < 0 || x as u32 >= dimensions.0 || y as u32 >= dimensions.1 {
        (-1, -1)
    } else {
        (x, y)
    }
}

fn is_primary_monitor(flags: u32) -> bool {
    flags & MONITORINFOF_PRIMARY != 0
}
const FULL_V1: u32 = 0x4000_0000;
const DELTA_V1: u32 = 0x8000_0000;
const NV12_V1: u32 = 0x2000_0000;

fn nv12_payload_bytes(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return None;
    }
    let luma = usize::try_from(width)
        .ok()?
        .checked_mul(usize::try_from(height).ok()?)?;
    luma.checked_add(luma / 2)
}

fn append_nv12_region(
    packet: &mut Vec<u8>,
    mapped: &[u8],
    row_pitch: usize,
    frame_width: u32,
    frame_height: u32,
    region: RECT,
) -> bool {
    if frame_width % 2 != 0
        || frame_height % 2 != 0
        || row_pitch < frame_width as usize
        || region.left < 0
        || region.top < 0
        || region.right < region.left
        || region.bottom < region.top
        || region.right as u32 > frame_width
        || region.bottom as u32 > frame_height
    {
        return false;
    }
    let Some(payload_size) = nv12_payload_bytes(
        (region.right - region.left) as u32,
        (region.bottom - region.top) as u32,
    ) else {
        return false;
    };
    let Some(chroma_start) = row_pitch.checked_mul(frame_height as usize) else {
        return false;
    };
    let Some(mapped_size) =
        row_pitch.checked_mul(frame_height as usize + frame_height as usize / 2)
    else {
        return false;
    };
    if mapped.len() < mapped_size {
        return false;
    }
    let x = region.left as usize;
    let y = region.top as usize;
    let width = (region.right - region.left) as usize;
    let height = (region.bottom - region.top) as usize;
    packet.reserve(payload_size);
    for row in 0..height {
        let offset = (y + row) * row_pitch + x;
        packet.extend_from_slice(&mapped[offset..offset + width]);
    }
    for row in 0..height / 2 {
        let offset = chroma_start + (y / 2 + row) * row_pitch + x;
        packet.extend_from_slice(&mapped[offset..offset + width]);
    }
    true
}

fn build_nv12_full_packet(
    width: u32,
    height: u32,
    sequence: u32,
    cursor: (i32, i32),
    mapped: &[u8],
    row_pitch: usize,
) -> Option<Vec<u8>> {
    let payload_size = nv12_payload_bytes(width, height)?;
    let packet_size = 20usize.checked_add(payload_size)?;
    let mut packet = Vec::with_capacity(packet_size);
    packet.extend_from_slice(&(width | NV12_V1 | FULL_V1).to_le_bytes());
    packet.extend_from_slice(&height.to_le_bytes());
    packet.extend_from_slice(&cursor.0.to_le_bytes());
    packet.extend_from_slice(&cursor.1.to_le_bytes());
    packet.extend_from_slice(&sequence.to_le_bytes());
    let full_region = RECT {
        left: 0,
        top: 0,
        right: width as i32,
        bottom: height as i32,
    };
    if !append_nv12_region(&mut packet, mapped, row_pitch, width, height, full_region)
        || packet.len() != packet_size
    {
        return None;
    }
    Some(packet)
}

fn nv12_damage_region(regions: &[RECT], width: u32, height: u32) -> Option<(RECT, bool)> {
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 || regions.is_empty() {
        return None;
    }
    let whole = RECT {
        left: 0,
        top: 0,
        right: width as i32,
        bottom: height as i32,
    };
    if regions.len() == 1 && regions[0] == whole {
        return Some((whole, true));
    }
    let left = (regions.iter().map(|region| region.left).min()? as u32) & !1;
    let top = (regions.iter().map(|region| region.top).min()? as u32) & !1;
    let max_right = regions.iter().map(|region| region.right).max()? as u32;
    let max_bottom = regions.iter().map(|region| region.bottom).max()? as u32;
    let right = ((max_right + 1) & !1).min(width);
    let bottom = ((max_bottom + 1) & !1).min(height);
    if right <= left || bottom <= top {
        return None;
    }
    let area = u64::from(right - left) * u64::from(bottom - top);
    let frame_area = u64::from(width) * u64::from(height);
    if area * 100 > frame_area * 60 {
        Some((whole, true))
    } else {
        Some((
            RECT {
                left: left as i32,
                top: top as i32,
                right: right as i32,
                bottom: bottom as i32,
            },
            false,
        ))
    }
}

fn capture_format_requires_full(previous_nv12: bool, next_nv12: bool) -> bool {
    previous_nv12 != next_nv12
}
const MAX_CHANGE_RECTS: usize = 256;
const MAX_DELTA_RECTS: usize = 64;
const MAX_DIRTY_COVERAGE_PERCENT: u64 = 60;
const MAX_EXTRA_PIXELS_PER_MERGED_RECT: u64 = 4;

fn rectangles_overlap(left: &RECT, right: &RECT) -> bool {
    left.left < right.right
        && left.right > right.left
        && left.top < right.bottom
        && left.bottom > right.top
}

fn merged_rect_extra_pixels(left: &RECT, right: &RECT) -> u64 {
    let intersection_width =
        (left.right.min(right.right) - left.left.max(right.left)).max(0) as u64;
    let intersection_height =
        (left.bottom.min(right.bottom) - left.top.max(right.top)).max(0) as u64;
    let union_area = rect_area(left) + rect_area(right) - intersection_width * intersection_height;
    rect_area(&merged_bounds(left, right)) - union_area
}

fn merged_bounds(left: &RECT, right: &RECT) -> RECT {
    RECT {
        left: left.left.min(right.left),
        top: left.top.min(right.top),
        right: left.right.max(right.right),
        bottom: left.bottom.max(right.bottom),
    }
}

fn rect_area(rect: &RECT) -> u64 {
    (rect.right - rect.left) as u64 * (rect.bottom - rect.top) as u64
}

fn rect_fits(rect: &RECT, width: u32, height: u32) -> bool {
    rect.left >= 0
        && rect.top >= 0
        && rect.right > rect.left
        && rect.bottom > rect.top
        && rect.right as u32 <= width
        && rect.bottom as u32 <= height
}

fn tight_bgra8_region_span(
    region: &RECT,
    width: u32,
    height: u32,
    row_pitch: usize,
) -> Option<(usize, usize)> {
    if width == 0
        || height == 0
        || width > i32::MAX as u32
        || height > i32::MAX as u32
        || !rect_fits(region, width, height)
        || region.left != 0
        || region.right != width as i32
    {
        return None;
    }
    let row_bytes = usize::try_from(width).ok()?.checked_mul(4)?;
    if row_pitch != row_bytes {
        return None;
    }
    let top = usize::try_from(region.top).ok()?;
    let bottom = usize::try_from(region.bottom).ok()?;
    let region_height = bottom.checked_sub(top)?;
    let offset = top.checked_mul(row_pitch)?;
    let length = region_height.checked_mul(row_bytes)?;
    let mapped_length = usize::try_from(height).ok()?.checked_mul(row_bytes)?;
    if offset.checked_add(length)? > mapped_length {
        return None;
    }
    Some((offset, length))
}

/// Plan non-overlapping patches of the current texture. A move changes its
/// destination; any pixels repainted at its old position are in the dirty list.
fn changed_regions(
    dirty: &[RECT],
    moves: &[DXGI_OUTDUPL_MOVE_RECT],
    width: u32,
    height: u32,
) -> Option<Vec<RECT>> {
    let count = dirty.len().checked_add(moves.len())?;
    if !(1..=MAX_CHANGE_RECTS).contains(&count)
        || width == 0
        || height == 0
        || width > i32::MAX as u32
        || height > i32::MAX as u32
    {
        return None;
    }
    if !dirty.iter().all(|rect| rect_fits(rect, width, height)) {
        return None;
    }
    let mut regions = Vec::with_capacity(count);
    regions.extend_from_slice(dirty);
    for movement in moves {
        let destination = movement.DestinationRect;
        let source = movement.SourcePoint;
        if !rect_fits(&destination, width, height)
            || source.x < 0
            || source.y < 0
            || i64::from(source.x) + i64::from(destination.right - destination.left)
                > i64::from(width)
            || i64::from(source.y) + i64::from(destination.bottom - destination.top)
                > i64::from(height)
        {
            return None;
        }
        regions.push(destination);
    }

    // Restart after each merge because an expanded box can meet earlier regions.
    loop {
        let mut merged = false;
        'scan: for index in 0..regions.len() {
            for other in index + 1..regions.len() {
                if rectangles_overlap(&regions[index], &regions[other])
                    || merged_rect_extra_pixels(&regions[index], &regions[other])
                        <= MAX_EXTRA_PIXELS_PER_MERGED_RECT
                {
                    regions[index] = merged_bounds(&regions[index], &regions[other]);
                    regions.swap_remove(other);
                    merged = true;
                    break 'scan;
                }
            }
        }
        if !merged {
            break;
        }
    }

    let mut bounds = regions[0];
    let mut dirty_area = 0u64;
    for rect in &regions {
        bounds = merged_bounds(&bounds, rect);
        dirty_area += rect_area(rect);
    }
    let screen_area = u64::from(width) * u64::from(height);
    let full_cost = 20u64 + screen_area * 4;
    let bbox_cost = 44u64 + rect_area(&bounds) * 4;
    let multi_cost = 28u64 + (regions.len() as u64) * 16 + dirty_area * 4;

    // Many tiny rectangles cost more headers than a single conservative box.
    // A count above the decoder limit must also use the one-rectangle format.
    if regions.len() > MAX_DELTA_RECTS || bbox_cost <= multi_cost {
        regions.clear();
        regions.push(bounds);
        if bbox_cost >= full_cost
            || rect_area(&bounds) * 100 > screen_area * MAX_DIRTY_COVERAGE_PERCENT
        {
            return None;
        }
        return Some(regions);
    }

    if multi_cost >= full_cost || dirty_area * 100 > screen_area * MAX_DIRTY_COVERAGE_PERCENT {
        return None;
    }
    Some(regions)
}
/// Decode an IEEE-754 binary16 value without adding a runtime dependency.
fn half_to_f32(value: u16) -> f32 {
    let sign = u32::from(value & 0x8000) << 16;
    let exponent = (value >> 10) & 0x1f;
    let fraction = value & 0x03ff;
    let bits = match exponent {
        0 if fraction == 0 => sign,
        0 => {
            let highest = 15 - fraction.leading_zeros() as i32;
            let exponent32 = (highest + 103) as u32;
            let mantissa = u32::from(fraction - (1 << highest)) << (23 - highest);
            sign | (exponent32 << 23) | mantissa
        }
        0x1f => sign | 0x7f80_0000 | (u32::from(fraction) << 13),
        _ => sign | (u32::from(exponent + 112) << 23) | (u32::from(fraction) << 13),
    };
    f32::from_bits(bits)
}

/// scRGB reference white (1.0 linear) maps to 0.9 linear SDR white. Values
/// above reference white use a continuous exponential shoulder into [0.9, 1),
/// then the standard sRGB transfer curve. Negative/non-finite channels become
/// black; alpha is ignored because the remote desktop is opaque.
fn linear_sc_rgb_to_srgb8(value: f32) -> u8 {
    if !value.is_finite() || value <= 0.0 {
        return 0;
    }
    let linear = if value <= 1.0 {
        value * 0.9
    } else {
        0.9 + 0.1 * (1.0 - (-(value - 1.0)).exp())
    };
    let encoded = if linear <= 0.003_130_8 {
        12.92 * linear
    } else {
        1.055 * linear.powf(1.0 / 2.4) - 0.055
    };
    (encoded.mul_add(255.0, 0.5).floor().clamp(0.0, 255.0)) as u8
}

fn hdr_lut() -> &'static [u8; 65_536] {
    static TABLE: std::sync::OnceLock<Box<[u8; 65_536]>> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        Box::new(std::array::from_fn(|value| {
            linear_sc_rgb_to_srgb8(half_to_f32(value as u16))
        }))
    })
}

#[cfg(test)]
fn hdr_rgba16_to_bgra8(rgba: [u16; 4]) -> [u8; 4] {
    let table = hdr_lut();
    [
        table[rgba[2] as usize],
        table[rgba[1] as usize],
        table[rgba[0] as usize],
        255,
    ]
}

fn write_hdr_rgba16_bgra8_row(
    source: &[u8],
    destination: &mut [std::mem::MaybeUninit<u8>],
    table: &[u8; 65_536],
) {
    debug_assert_eq!(source.len() % 8, 0);
    debug_assert_eq!(destination.len(), source.len() / 2);
    for (source_pixel, destination_pixel) in
        source.chunks_exact(8).zip(destination.chunks_exact_mut(4))
    {
        let red = u16::from_le_bytes([source_pixel[0], source_pixel[1]]) as usize;
        let green = u16::from_le_bytes([source_pixel[2], source_pixel[3]]) as usize;
        let blue = u16::from_le_bytes([source_pixel[4], source_pixel[5]]) as usize;
        destination_pixel[0].write(table[blue]);
        destination_pixel[1].write(table[green]);
        destination_pixel[2].write(table[red]);
        destination_pixel[3].write(255);
    }
}

fn write_bgra8_rows(
    source: &[u8],
    source_start: usize,
    source_pitch: usize,
    row_bytes: usize,
    rows: usize,
    destination: &mut [std::mem::MaybeUninit<u8>],
) {
    debug_assert_eq!(destination.len(), row_bytes * rows);
    for row in 0..rows {
        let source_row_start = source_start + row * source_pitch;
        let source_row = &source[source_row_start..source_row_start + row_bytes];
        let destination_start = row * row_bytes;
        let destination_row = &mut destination[destination_start..destination_start + row_bytes];
        unsafe {
            std::ptr::copy_nonoverlapping(
                source_row.as_ptr(),
                destination_row.as_mut_ptr().cast(),
                row_bytes,
            );
        }
    }
}

struct AttachedOutput {
    adapter: IDXGIAdapter1,
    output: IDXGIOutput,
    descriptor: DXGI_OUTPUT_DESC,
    display: DisplayInfo,
}

fn display_device_name(name: &[u16; 32]) -> String {
    let length = name
        .iter()
        .position(|value| *value == 0)
        .unwrap_or(name.len());
    String::from_utf16_lossy(&name[..length])
}

fn display_info_from_desc(desc: &DXGI_OUTPUT_DESC, is_primary: bool) -> DisplayInfo {
    let id = display_device_name(&desc.DeviceName);
    let name = id.strip_prefix(r"\\.\").unwrap_or(&id).to_owned();
    let width = (i64::from(desc.DesktopCoordinates.right) - i64::from(desc.DesktopCoordinates.left))
        .clamp(0, i64::from(u32::MAX)) as u32;
    let height = (i64::from(desc.DesktopCoordinates.bottom)
        - i64::from(desc.DesktopCoordinates.top))
    .clamp(0, i64::from(u32::MAX)) as u32;
    DisplayInfo {
        id,
        name,
        width,
        height,
        is_primary,
        origin_x: desc.DesktopCoordinates.left,
        origin_y: desc.DesktopCoordinates.top,
    }
}

fn selected_display_index(displays: &[DisplayInfo], display_id: Option<&str>) -> Option<usize> {
    match display_id {
        Some(display_id) => displays.iter().position(|display| display.id == display_id),
        None => displays.iter().position(|display| display.is_primary),
    }
}

fn enumerate_attached_outputs() -> Result<Vec<AttachedOutput>, String> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().map_err(|_| "dxgi_unavailable")?;
        let mut outputs = Vec::new();
        let mut adapter_index = 0;
        while let Ok(adapter) = factory.EnumAdapters1(adapter_index) {
            let mut output_index = 0;
            while let Ok(output) = adapter.EnumOutputs(output_index) {
                let descriptor = output.GetDesc().map_err(|_| "display_unavailable")?;
                if descriptor.AttachedToDesktop.as_bool() {
                    let mut monitor_info = MONITORINFO {
                        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                        ..Default::default()
                    };
                    let is_primary = GetMonitorInfoW(descriptor.Monitor, &mut monitor_info)
                        .as_bool()
                        && is_primary_monitor(monitor_info.dwFlags);
                    let display = display_info_from_desc(&descriptor, is_primary);
                    if !display.id.is_empty() {
                        outputs.push(AttachedOutput {
                            adapter: adapter.clone(),
                            output,
                            descriptor,
                            display,
                        });
                    }
                }
                output_index += 1;
            }
            adapter_index += 1;
        }
        Ok(outputs)
    }
}

impl Desktop {
    fn open() -> Result<Self, String> {
        Self::open_display(None)
    }

    fn open_display(display_id: Option<&str>) -> Result<Self, String> {
        let outputs = enumerate_attached_outputs()?;
        let displays = outputs
            .iter()
            .map(|output| output.display.clone())
            .collect::<Vec<_>>();
        let selected_index = selected_display_index(&displays, display_id).ok_or_else(|| {
            if display_id.is_some() {
                "display_not_found".to_string()
            } else {
                "primary_display_not_found".to_string()
            }
        })?;
        let AttachedOutput {
            adapter,
            output,
            descriptor: desc,
            display,
        } = outputs
            .into_iter()
            .nth(selected_index)
            .ok_or_else(|| "display_not_found".to_string())?;
        unsafe {
            let mut device = None;
            let mut context = None;
            let video_device_result = D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            );
            if video_device_result.is_err() {
                device = None;
                context = None;
                D3D11CreateDevice(
                    &adapter,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(|_| "d3d_unavailable")?;
            }
            let device = device.ok_or("d3d_unavailable")?;
            let duplication = match output.cast::<IDXGIOutput5>() {
                Ok(output5) => output5
                    .DuplicateOutput1(&device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM])
                    .or_else(|preferred_error| {
                        eprintln!(
                            "desktop_duplication_preferred_format_failed hresult=0x{:08X}",
                            preferred_error.code().0 as u32
                        );
                        output.cast::<IDXGIOutput1>()?.DuplicateOutput(&device)
                    }),
                Err(_) => output
                    .cast::<IDXGIOutput1>()
                    .and_then(|value| value.DuplicateOutput(&device)),
            }
            .map_err(|error| {
                eprintln!(
                    "desktop_duplication_failed hresult=0x{:08X}",
                    error.code().0 as u32
                );
                "desktop_duplication_failed"
            })?;
            if duplication.GetDesc().Rotation != DXGI_MODE_ROTATION_IDENTITY {
                return Err(if display.is_primary {
                    "rotated_primary_display_not_supported"
                } else {
                    "rotated_display_not_supported"
                }
                .into());
            }
            Ok(Self {
                device,
                context: context.ok_or("d3d_unavailable")?,
                duplication,
                display,
                staging: None,
                alternate_staging: None,
                nv12_processor: None,
                nv12_enumerator: None,
                nv12_output: None,
                nv12_output_view: None,
                nv12_staging: None,
                nv12_dimensions: (0, 0),
                nv12_unavailable_dimensions: (0, 0),
                last_packet_nv12: false,
                dimensions: (0, 0),
                desktop_origin: (desc.DesktopCoordinates.left, desc.DesktopCoordinates.top),
                staging_format: None,
                alternate_staging_format: None,
                sequence: 0,
                last_cursor: None,
            })
        }
    }
    fn frame(&mut self, cancelled: &AtomicBool, timeout_ms: u32) -> Result<Vec<u8>, String> {
        let deadline = Instant::now() + Duration::from_millis(u64::from(timeout_ms));
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Err("capture_cancelled".into());
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(Vec::new());
            }
            let acquire_timeout_ms = acquire_slice_timeout_ms(deadline.duration_since(now));
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            unsafe {
                if let Err(error) =
                    self.duplication
                        .AcquireNextFrame(acquire_timeout_ms, &mut info, &mut resource)
                {
                    if error.code() == DXGI_ERROR_WAIT_TIMEOUT {
                        continue;
                    }
                    if error.code() == DXGI_ERROR_ACCESS_LOST {
                        return Err("desktop_capture_access_lost".into());
                    }
                    if error.code() == DXGI_ERROR_DEVICE_REMOVED {
                        return Err("desktop_capture_device_removed".into());
                    }
                    if error.code() == DXGI_ERROR_DEVICE_RESET {
                        return Err("desktop_capture_device_reset".into());
                    }
                    return Err("desktop_capture_interrupted".into());
                }
                let result = if cancelled.load(Ordering::Acquire) {
                    Err("capture_cancelled".into())
                } else if info.LastPresentTime == 0 && self.dimensions != (0, 0) {
                    // DXGI can wake only for a cursor update. Avoid a full 4K GPU
                    // readback/IPC copy when the existing desktop texture is valid.
                    let cursor = self.cursor_position();
                    if cursor_packet_needed(self.last_cursor, cursor) {
                        self.last_cursor = Some(cursor);
                        Ok(self.header_with_cursor(16, cursor))
                    } else {
                        Ok(Vec::new())
                    }
                } else {
                    self.copy(resource.ok_or("capture_resource_missing"), &info)
                };
                let _ = self.duplication.ReleaseFrame();
                return result;
            }
        }
    }
    fn full_snapshot(&mut self) -> Result<Vec<u8>, String> {
        let (width, height) = self.dimensions;
        if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 33_177_600 {
            return Err("display_dimensions_unsupported".into());
        }
        if self.last_packet_nv12 {
            return self.full_nv12_snapshot(width, height);
        }
        let format = self.staging_format.ok_or("capture_buffer_failed")?;
        let source_bytes_per_pixel = if matches!(
            format,
            DXGI_FORMAT_B8G8R8A8_UNORM
                | DXGI_FORMAT_B8G8R8A8_UNORM_SRGB
                | DXGI_FORMAT_B8G8R8A8_TYPELESS
        ) {
            4usize
        } else if format == DXGI_FORMAT_R16G16B16A16_FLOAT {
            8usize
        } else {
            return Err("display_format_unsupported".into());
        };
        let source_row_bytes = usize::try_from(width)
            .ok()
            .and_then(|value| value.checked_mul(source_bytes_per_pixel))
            .ok_or("capture_stride_invalid")?;
        let row_bytes = usize::try_from(width)
            .ok()
            .and_then(|value| value.checked_mul(4))
            .ok_or("capture_stride_invalid")?;
        let pixel_bytes = row_bytes
            .checked_mul(height as usize)
            .ok_or("capture_stride_invalid")?;
        let packet_size = 20usize
            .checked_add(pixel_bytes)
            .ok_or("capture_buffer_failed")?;
        let sequence = self
            .sequence
            .checked_add(1)
            .ok_or("capture_sequence_exhausted")?;
        let cursor = self.cursor_position();
        let staging = self.staging.as_ref().ok_or("capture_buffer_failed")?;
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
        }
        .map_err(|_| "capture_map_failed")?;
        let row_pitch = mapped.RowPitch as usize;
        if mapped.pData.is_null() || row_pitch < source_row_bytes {
            unsafe { self.context.Unmap(staging, 0) };
            return Err("capture_stride_invalid".into());
        }
        let mapped_length = match row_pitch.checked_mul(height as usize) {
            Some(length) => length,
            None => {
                unsafe { self.context.Unmap(staging, 0) };
                return Err("capture_stride_invalid".into());
            }
        };
        let mut bytes = self.header_with_cursor(packet_size, cursor);
        bytes[0..4].copy_from_slice(&(width | FULL_V1).to_le_bytes());
        bytes.extend_from_slice(&sequence.to_le_bytes());
        bytes.reserve(pixel_bytes);
        let destination = &mut bytes.spare_capacity_mut()[..pixel_bytes];
        unsafe {
            let source = std::slice::from_raw_parts(mapped.pData as *const u8, mapped_length);
            if source_bytes_per_pixel == 4 {
                write_bgra8_rows(
                    source,
                    0,
                    row_pitch,
                    row_bytes,
                    height as usize,
                    destination,
                );
            } else {
                let table = hdr_lut();
                for row_index in 0..height as usize {
                    let source_start = row_index * row_pitch;
                    let source_row = &source[source_start..source_start + source_row_bytes];
                    let destination_start = row_index * row_bytes;
                    write_hdr_rgba16_bgra8_row(
                        source_row,
                        &mut destination[destination_start..destination_start + row_bytes],
                        table,
                    );
                }
            }
        }
        unsafe { bytes.set_len(packet_size) };
        unsafe { self.context.Unmap(staging, 0) };
        self.sequence = sequence;
        self.last_packet_nv12 = false;
        self.last_cursor = Some(cursor);
        Ok(bytes)
    }

    fn full_nv12_snapshot(&mut self, width: u32, height: u32) -> Result<Vec<u8>, String> {
        let sequence = self
            .sequence
            .checked_add(1)
            .ok_or("capture_sequence_exhausted")?;
        let cursor = self.cursor_position();
        let staging = self.nv12_staging.as_ref().ok_or("capture_buffer_failed")?;
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
        }
        .map_err(|_| "capture_map_failed")?;
        let row_pitch = mapped.RowPitch as usize;
        if mapped.pData.is_null() || row_pitch < width as usize {
            unsafe { self.context.Unmap(staging, 0) };
            return Err("capture_stride_invalid".into());
        }
        let Some(mapped_size) = row_pitch.checked_mul(height as usize + height as usize / 2) else {
            unsafe { self.context.Unmap(staging, 0) };
            return Err("capture_stride_invalid".into());
        };
        let mapped_bytes =
            unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, mapped_size) };
        let bytes =
            build_nv12_full_packet(width, height, sequence, cursor, mapped_bytes, row_pitch);
        unsafe { self.context.Unmap(staging, 0) };
        let bytes = bytes.ok_or("capture_packet_invalid")?;
        self.sequence = sequence;
        self.last_cursor = Some(cursor);
        Ok(bytes)
    }

    unsafe fn copy(
        &mut self,
        resource: Result<IDXGIResource, &str>,
        info: &DXGI_OUTDUPL_FRAME_INFO,
    ) -> Result<Vec<u8>, String> {
        let texture = resource?
            .cast::<ID3D11Texture2D>()
            .map_err(|_| "capture_texture_invalid")?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        if std::env::var("REMOTEASSIST_CAPTURE_FORMAT_DEBUG").as_deref() == Ok("1")
            && self.staging_format != Some(desc.Format)
        {
            let output = self.duplication.GetDesc();
            eprintln!(
                "capture_format width={} height={} source_format={} output_format={} sample_count={} rotation={}",
                desc.Width,
                desc.Height,
                desc.Format.0,
                output.ModeDesc.Format.0,
                desc.SampleDesc.Count,
                output.Rotation.0
            );
        }
        if desc.Width == 0
            || desc.Height == 0
            || u64::from(desc.Width) * u64::from(desc.Height) > 33_177_600
        {
            return Err("display_dimensions_unsupported".into());
        }
        // SDR duplication variants are already BGRA8. HDR output is scRGB
        // R16G16B16A16_FLOAT and is tone-mapped to SDR BGRA8 below; unsupported
        // formats still fail closed instead of reinterpreting their bytes.
        let source_bytes_per_pixel = if matches!(
            desc.Format,
            DXGI_FORMAT_B8G8R8A8_UNORM
                | DXGI_FORMAT_B8G8R8A8_UNORM_SRGB
                | DXGI_FORMAT_B8G8R8A8_TYPELESS
        ) {
            4usize
        } else if desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT {
            8usize
        } else {
            return Err(format!("display_format_unsupported_{}", desc.Format.0));
        };
        let hdr_sc_rgb = source_bytes_per_pixel == 8;
        let layout_changed = staging_needs_rebuild(self.dimensions, self.staging_format, &desc);
        self.ensure_staging(&desc)?;
        // A new source layout requires a full pixel baseline even at the same
        // dimensions; never apply fresh-format damage over the previous image.
        let regions = if layout_changed {
            None
        } else {
            self.changed_region(info, desc.Width, desc.Height)
        };
        let mut regions = regions.unwrap_or_else(|| {
            vec![RECT {
                left: 0,
                top: 0,
                right: desc.Width as i32,
                bottom: desc.Height as i32,
            }]
        });
        let mut full = regions.len() == 1
            && regions[0].left == 0
            && regions[0].top == 0
            && regions[0].right as u32 == desc.Width
            && regions[0].bottom as u32 == desc.Height;
        let sequence = self
            .sequence
            .checked_add(1)
            .ok_or("capture_sequence_exhausted")?;
        let cursor = self.cursor_position();
        self.last_cursor = Some(cursor);
        if !hdr_sc_rgb {
            match self.try_nv12_packet(&texture, &desc, &regions, sequence, cursor) {
                Some(packet) => return Ok(packet),
                None => self.nv12_unavailable_dimensions = (desc.Width, desc.Height),
            }
        }
        if capture_format_requires_full(self.last_packet_nv12, false) {
            regions = vec![RECT {
                left: 0,
                top: 0,
                right: desc.Width as i32,
                bottom: desc.Height as i32,
            }];
            full = true;
        }
        let staging = self.staging.as_ref().ok_or("capture_buffer_failed")?;
        if full {
            self.context.CopyResource(staging, &texture);
        } else {
            for region in &regions {
                let source = D3D11_BOX {
                    left: region.left as u32,
                    top: region.top as u32,
                    front: 0,
                    right: region.right as u32,
                    bottom: region.bottom as u32,
                    back: 1,
                };
                self.context.CopySubresourceRegion(
                    staging,
                    0,
                    region.left as u32,
                    region.top as u32,
                    0,
                    &texture,
                    0,
                    Some(&source),
                );
            }
        }
        let pixel_bytes = regions
            .iter()
            .map(|region| rect_area(region) as usize * 4)
            .sum::<usize>();
        let packet_size = if full { 20 } else { 28 + regions.len() * 16 } + pixel_bytes;
        let mut bytes = self.header_with_cursor(packet_size, cursor);
        bytes[0..4]
            .copy_from_slice(&(desc.Width | if full { FULL_V1 } else { DELTA_V1 }).to_le_bytes());
        bytes.extend_from_slice(&sequence.to_le_bytes());
        if !full {
            bytes.extend_from_slice(&self.sequence.to_le_bytes());
            bytes.extend_from_slice(&(regions.len() as u32).to_le_bytes());
        }
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        let source_row_bytes = usize::try_from(desc.Width)
            .ok()
            .and_then(|width| width.checked_mul(source_bytes_per_pixel))
            .ok_or("capture_stride_invalid")?;
        self.context
            .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .map_err(|_| "capture_map_failed")?;
        let row_pitch = mapped.RowPitch as usize;
        if mapped.pData.is_null() || row_pitch < source_row_bytes {
            self.context.Unmap(staging, 0);
            return Err("capture_stride_invalid".into());
        }
        for region in &regions {
            let region_width = (region.right - region.left) as usize;
            let region_height = (region.bottom - region.top) as usize;
            let row = region_width * 4;
            if !full {
                for value in [
                    region.left as u32,
                    region.top as u32,
                    region_width as u32,
                    region_height as u32,
                ] {
                    bytes.extend_from_slice(&value.to_le_bytes());
                }
            }
            if !hdr_sc_rgb {
                if let Some((offset, length)) =
                    tight_bgra8_region_span(region, desc.Width, desc.Height, row_pitch)
                {
                    let source = (mapped.pData as *const u8).add(offset);
                    bytes.extend_from_slice(std::slice::from_raw_parts(source, length));
                    continue;
                }
            }
            let destination_start = bytes.len();
            let output_length = row * region_height;
            bytes.reserve(output_length);
            {
                let destination = &mut bytes.spare_capacity_mut()[..output_length];
                if hdr_sc_rgb {
                    let table = hdr_lut();
                    for (row_index, y) in (region.top as usize..region.bottom as usize).enumerate()
                    {
                        let source_row = (mapped.pData as *const u8)
                            .add(y * row_pitch + region.left as usize * source_bytes_per_pixel);
                        let output_start = row_index * row;
                        let source = std::slice::from_raw_parts(source_row, region_width * 8);
                        write_hdr_rgba16_bgra8_row(
                            source,
                            &mut destination[output_start..output_start + row],
                            table,
                        );
                    }
                } else {
                    let mapped_length = row_pitch
                        .checked_mul(desc.Height as usize)
                        .ok_or("capture_stride_invalid")?;
                    let source =
                        std::slice::from_raw_parts(mapped.pData as *const u8, mapped_length);
                    let source_start = (region.top as usize)
                        .checked_mul(row_pitch)
                        .and_then(|offset| {
                            offset.checked_add(region.left as usize * source_bytes_per_pixel)
                        })
                        .ok_or("capture_stride_invalid")?;
                    write_bgra8_rows(
                        source,
                        source_start,
                        row_pitch,
                        row,
                        region_height,
                        destination,
                    );
                }
            }
            bytes.set_len(destination_start + output_length);
        }
        self.context.Unmap(staging, 0);
        debug_assert_eq!(bytes.len(), packet_size);
        self.sequence = sequence;
        self.last_packet_nv12 = false;
        Ok(bytes)
    }

    fn ensure_nv12_pipeline(&mut self, width: u32, height: u32) -> bool {
        if self.nv12_unavailable_dimensions == (width, height) {
            return false;
        }
        if self.nv12_dimensions == (width, height)
            && self.nv12_processor.is_some()
            && self.nv12_enumerator.is_some()
            && self.nv12_output.is_some()
            && self.nv12_output_view.is_some()
            && self.nv12_staging.is_some()
        {
            return true;
        }
        if width % 2 != 0 || height % 2 != 0 {
            self.nv12_unavailable_dimensions = (width, height);
            return false;
        }
        let created = unsafe {
            (|| -> windows::core::Result<_> {
                let video_device: ID3D11VideoDevice = self.device.cast()?;
                let context: ID3D11VideoContext1 = self.context.cast()?;
                let content = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: DXGI_RATIONAL {
                        Numerator: 60,
                        Denominator: 1,
                    },
                    InputWidth: width,
                    InputHeight: height,
                    OutputFrameRate: DXGI_RATIONAL {
                        Numerator: 60,
                        Denominator: 1,
                    },
                    OutputWidth: width,
                    OutputHeight: height,
                    Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
                };
                let enumerator = video_device.CreateVideoProcessorEnumerator(&content)?;
                let bgra_support =
                    enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM)?;
                let nv12_support = enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_NV12)?;
                let format_enumerator: ID3D11VideoProcessorEnumerator1 = enumerator.cast()?;
                let conversion = format_enumerator.CheckVideoProcessorFormatConversion(
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                    DXGI_FORMAT_NV12,
                    DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
                )?;
                if bgra_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT.0 as u32 == 0
                    || nv12_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32 == 0
                    || !conversion.as_bool()
                {
                    return Err(windows::core::Error::new(
                        E_FAIL,
                        "BGRA to BT.709 NV12 conversion is unsupported",
                    ));
                }
                let processor = video_device.CreateVideoProcessor(&enumerator, 0)?;
                let output_desc = D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_NV12,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                    ..Default::default()
                };
                let mut output = None;
                self.device
                    .CreateTexture2D(&output_desc, None, Some(&mut output))?;
                let output = output.ok_or_else(|| {
                    windows::core::Error::new(E_FAIL, "NV12 output texture was not created")
                })?;
                let output_view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    ..Default::default()
                };
                let mut output_view = None;
                video_device.CreateVideoProcessorOutputView(
                    &output,
                    &enumerator,
                    &output_view_desc,
                    Some(&mut output_view),
                )?;
                let output_view = output_view.ok_or_else(|| {
                    windows::core::Error::new(E_FAIL, "NV12 output view was not created")
                })?;
                let staging_desc = D3D11_TEXTURE2D_DESC {
                    Usage: D3D11_USAGE_STAGING,
                    BindFlags: 0,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    MiscFlags: 0,
                    ..output_desc
                };
                let mut staging = None;
                self.device
                    .CreateTexture2D(&staging_desc, None, Some(&mut staging))?;
                let staging = staging.ok_or_else(|| {
                    windows::core::Error::new(E_FAIL, "NV12 staging texture was not created")
                })?;
                Ok((context, processor, enumerator, output, output_view, staging))
            })()
        };
        let Ok((_, processor, enumerator, output, output_view, staging)) = created else {
            self.nv12_dimensions = (0, 0);
            self.nv12_unavailable_dimensions = (width, height);
            self.nv12_processor = None;
            self.nv12_enumerator = None;
            self.nv12_output = None;
            self.nv12_output_view = None;
            self.nv12_staging = None;
            return false;
        };
        self.nv12_processor = Some(processor);
        self.nv12_enumerator = Some(enumerator);
        self.nv12_output = Some(output);
        self.nv12_output_view = Some(output_view);
        self.nv12_staging = Some(staging);
        self.nv12_dimensions = (width, height);
        self.nv12_unavailable_dimensions = (0, 0);
        true
    }

    unsafe fn try_nv12_packet(
        &mut self,
        source: &ID3D11Texture2D,
        desc: &D3D11_TEXTURE2D_DESC,
        regions: &[RECT],
        sequence: u32,
        cursor: (i32, i32),
    ) -> Option<Vec<u8>> {
        if !self.ensure_nv12_pipeline(desc.Width, desc.Height) {
            return None;
        }
        let (mut region, mut send_full) = nv12_damage_region(regions, desc.Width, desc.Height)?;
        if capture_format_requires_full(self.last_packet_nv12, true) {
            region = RECT {
                left: 0,
                top: 0,
                right: desc.Width as i32,
                bottom: desc.Height as i32,
            };
            send_full = true;
        }
        let width = (region.right - region.left) as u32;
        let height = (region.bottom - region.top) as u32;
        let payload_bytes = nv12_payload_bytes(width, height)?;
        let header_bytes: usize = if send_full { 20 } else { 44 };
        let packet_size = header_bytes.checked_add(payload_bytes)?;
        let context = self.context.cast::<ID3D11VideoContext1>().ok()?;
        let processor = self.nv12_processor.as_ref()?;
        let enumerator = self.nv12_enumerator.as_ref()?;
        let output = self.nv12_output.as_ref()?;
        let output_view = self.nv12_output_view.as_ref()?;
        let staging = self.nv12_staging.as_ref()?;
        let input_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            ..Default::default()
        };
        let video_device = self.device.cast::<ID3D11VideoDevice>().ok()?;
        let mut input_view = None;
        video_device
            .CreateVideoProcessorInputView(source, enumerator, &input_desc, Some(&mut input_view))
            .ok()?;
        let input_view = input_view?;
        let full_bounds = RECT {
            left: 0,
            top: 0,
            right: desc.Width as i32,
            bottom: desc.Height as i32,
        };
        context.VideoProcessorSetStreamFrameFormat(
            processor,
            0,
            D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        );
        context.VideoProcessorSetStreamAutoProcessingMode(processor, 0, false);
        context.VideoProcessorSetStreamColorSpace1(
            processor,
            0,
            DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
        );
        context.VideoProcessorSetOutputColorSpace1(
            processor,
            DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
        );
        context.VideoProcessorSetStreamSourceRect(processor, 0, true, Some(&full_bounds));
        context.VideoProcessorSetStreamDestRect(processor, 0, true, Some(&full_bounds));
        context.VideoProcessorSetOutputTargetRect(processor, true, Some(&full_bounds));
        let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            pInputSurface: std::mem::ManuallyDrop::new(Some(input_view)),
            ..Default::default()
        };
        let blit =
            context.VideoProcessorBlt(processor, output_view, 0, std::slice::from_ref(&stream));
        std::mem::ManuallyDrop::drop(&mut stream.pInputSurface);
        blit.ok()?;
        self.context.CopyResource(staging, output);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        self.context
            .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .ok()?;
        let row_pitch = mapped.RowPitch as usize;
        if mapped.pData.is_null() || row_pitch < desc.Width as usize {
            self.context.Unmap(staging, 0);
            return None;
        }
        let Some(mapped_size) =
            row_pitch.checked_mul(desc.Height as usize + desc.Height as usize / 2)
        else {
            self.context.Unmap(staging, 0);
            return None;
        };
        let mapped_bytes = std::slice::from_raw_parts(mapped.pData as *const u8, mapped_size);
        let mut bytes = self.header_with_cursor(packet_size, cursor);
        bytes[0..4].copy_from_slice(
            &(desc.Width | NV12_V1 | if send_full { FULL_V1 } else { DELTA_V1 }).to_le_bytes(),
        );
        bytes.extend_from_slice(&sequence.to_le_bytes());
        if !send_full {
            bytes.extend_from_slice(&self.sequence.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            for value in [region.left as u32, region.top as u32, width, height] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        if !append_nv12_region(
            &mut bytes,
            mapped_bytes,
            row_pitch,
            desc.Width,
            desc.Height,
            region,
        ) {
            self.context.Unmap(staging, 0);
            return None;
        }
        self.context.Unmap(staging, 0);
        if bytes.len() != packet_size {
            return None;
        }
        self.sequence = sequence;
        self.last_packet_nv12 = true;
        Some(bytes)
    }

    fn ensure_staging(&mut self, source: &D3D11_TEXTURE2D_DESC) -> Result<(), String> {
        match staging_selection(
            self.dimensions,
            self.staging_format,
            self.alternate_staging_format,
            source,
        ) {
            StagingSelection::Current => return Ok(()),
            StagingSelection::Alternate => {
                std::mem::swap(&mut self.staging, &mut self.alternate_staging);
                std::mem::swap(&mut self.staging_format, &mut self.alternate_staging_format);
                return Ok(());
            }
            StagingSelection::Allocate => {}
        }

        let dimensions_changed = self.dimensions != (source.Width, source.Height);
        let mut cpu = *source;
        cpu.Usage = D3D11_USAGE_STAGING;
        cpu.BindFlags = 0;
        cpu.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        cpu.MiscFlags = 0;
        let mut created = None;
        unsafe { self.device.CreateTexture2D(&cpu, None, Some(&mut created)) }
            .map_err(|_| "capture_buffer_failed")?;
        let created = created.ok_or("capture_buffer_failed")?;

        if dimensions_changed {
            self.alternate_staging = None;
            self.alternate_staging_format = None;
        } else {
            self.alternate_staging = self.staging.take();
            self.alternate_staging_format = self.staging_format.take();
        }
        self.staging = Some(created);
        self.staging_format = Some(source.Format);
        self.dimensions = (source.Width, source.Height);
        Ok(())
    }

    unsafe fn changed_region(
        &self,
        info: &DXGI_OUTDUPL_FRAME_INFO,
        width: u32,
        height: u32,
    ) -> Option<Vec<RECT>> {
        let metadata_size = info.TotalMetadataBufferSize as usize;
        if metadata_size == 0
            || metadata_size > MAX_CHANGE_RECTS * std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>()
        {
            return None;
        }
        // DXGI supplies a full current desktop texture. Copy its pixels from
        // each move destination, not from the previous frame's source point.
        // This includes any new dirty paint over that destination, with no
        // dependency on order or in-place texture moves in the WebView.
        let mut moves = [DXGI_OUTDUPL_MOVE_RECT::default(); MAX_CHANGE_RECTS];
        let mut move_bytes = 0;
        if self
            .duplication
            .GetFrameMoveRects(
                std::mem::size_of_val(&moves) as u32,
                moves.as_mut_ptr(),
                &mut move_bytes,
            )
            .is_err()
            || move_bytes as usize > std::mem::size_of_val(&moves)
            || move_bytes as usize % std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>() != 0
        {
            return None;
        }
        let mut dirty = [RECT::default(); MAX_CHANGE_RECTS];
        let mut dirty_bytes = 0;
        if self
            .duplication
            .GetFrameDirtyRects(
                std::mem::size_of_val(&dirty) as u32,
                dirty.as_mut_ptr(),
                &mut dirty_bytes,
            )
            .is_err()
            || dirty_bytes as usize > std::mem::size_of_val(&dirty)
            || dirty_bytes as usize % std::mem::size_of::<RECT>() != 0
            || move_bytes as usize + dirty_bytes as usize > metadata_size
        {
            return None;
        }
        changed_regions(
            &dirty[..dirty_bytes as usize / std::mem::size_of::<RECT>()],
            &moves[..move_bytes as usize / std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>()],
            width,
            height,
        )
    }

    fn cursor_position(&self) -> (i32, i32) {
        let mut cursor = CURSORINFO {
            cbSize: std::mem::size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        let shown = unsafe { GetCursorInfo(&mut cursor).is_ok() } && cursor.flags == CURSOR_SHOWING;
        if shown {
            local_cursor_position(
                (cursor.ptScreenPos.x, cursor.ptScreenPos.y),
                self.desktop_origin,
                self.dimensions,
            )
        } else {
            (-1, -1)
        }
    }

    fn header_with_cursor(&self, capacity: usize, cursor_position: (i32, i32)) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(capacity);
        bytes.extend_from_slice(&self.dimensions.0.to_le_bytes());
        bytes.extend_from_slice(&self.dimensions.1.to_le_bytes());
        bytes.extend_from_slice(&cursor_position.0.to_le_bytes());
        bytes.extend_from_slice(&cursor_position.1.to_le_bytes());
        bytes
    }
}
