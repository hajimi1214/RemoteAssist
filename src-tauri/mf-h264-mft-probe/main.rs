use std::ffi::c_void;
use std::ptr;
use windows::core::{Result, GUID, PWSTR};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
};

const WIDTH: u32 = 1280;
const HEIGHT: u32 = 720;
const FRAME_RATE: u64 = 60;

struct MediaFoundationSession;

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

fn main() -> Result<()> {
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
    println!("hardware_flag_h264_nv12_mft_candidates={count}");
    let mut activated = 0usize;
    let mut negotiated = 0usize;
    for index in 0..count as usize {
        let Some(activation) = (unsafe { activations.take(index) }) else {
            continue;
        };
        let friendly_name = activation_string(&activation, &MFT_FRIENDLY_NAME_Attribute)
            .unwrap_or_else(|| "unavailable".into());
        let vendor_id = unsafe { activation.GetUINT32(&MFT_ENUM_HARDWARE_VENDOR_ID_Attribute) }
            .map(|value| format!("{value:04x}"))
            .unwrap_or_else(|_| "unavailable".into());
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
        let negotiation = unsafe {
            transform
                .SetOutputType(0, &output_type, 0)
                .and_then(|_| transform.SetInputType(0, &input_type, 0))
        };
        match negotiation {
            Ok(()) => {
                negotiated += 1;
                println!(
                    "candidate_index={index} name={friendly_name:?} vendor_id={vendor_id} clsid={clsid:?} activation=ok async_transform={asynchronous} async_unlock={} type_negotiation=ok input_samples=0 output_samples=0",
                    asynchronous
                );
            }
            Err(error) => {
                println!("candidate_index={index} name={friendly_name:?} vendor_id={vendor_id} clsid={clsid:?} activation=ok async_transform={asynchronous} type_negotiation=failed error={error:?}");
            }
        }
    }
    println!("activated_candidates={activated} type_negotiated_candidates={negotiated} input_samples=0 output_samples=0");
    println!("physical_hardware_engine_not_verified=true");
    Ok(())
}
