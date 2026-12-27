use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};
use windows::core::{Error, IUnknown, Interface, Result, BOOL, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, E_FAIL, HANDLE, HMODULE, RECT};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::{
    Common::*, IDXGIDevice, IDXGIKeyedMutex, IDXGIResource1, DXGI_SHARED_RESOURCE_READ,
};
use windows::Win32::Media::MediaFoundation::{
    IMFDXGIBuffer, IMFSample, MFCreateDXGISurfaceBuffer, MFCreateSample,
};

pub const SYNTHETIC_BURST_FRAME_COUNT: usize = 60;

fn texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    misc_flags: u32,
) -> Result<ID3D11Texture2D> {
    let description = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: if format == DXGI_FORMAT_NV12 {
            D3D11_BIND_RENDER_TARGET.0 as u32 | D3D11_BIND_VIDEO_ENCODER.0 as u32
        } else {
            D3D11_BIND_RENDER_TARGET.0 as u32
        },
        MiscFlags: misc_flags,
        ..Default::default()
    };
    let mut texture = None;
    unsafe { device.CreateTexture2D(&description, None, Some(&mut texture))? };
    texture.ok_or_else(|| Error::new(E_FAIL, "D3D11 texture missing"))
}

struct SharedHandle(HANDLE);

impl Drop for SharedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct KeyedMutexGuard {
    mutex: IDXGIKeyedMutex,
    release_key: Option<u64>,
    release_on_drop: bool,
}

impl KeyedMutexGuard {
    fn acquire(
        mutex: IDXGIKeyedMutex,
        key: u64,
        release_key: u64,
        release_on_drop: bool,
    ) -> Result<Self> {
        unsafe { mutex.AcquireSync(key, 2_000)? };
        Ok(Self {
            mutex,
            release_key: Some(release_key),
            release_on_drop,
        })
    }

    fn release(&mut self) -> Result<()> {
        if let Some(key) = self.release_key {
            unsafe { self.mutex.ReleaseSync(key)? };
            self.release_key = None;
        }
        Ok(())
    }
}

impl Drop for KeyedMutexGuard {
    fn drop(&mut self) {
        if self.release_on_drop {
            if let Some(key) = self.release_key {
                let _ = unsafe { self.mutex.ReleaseSync(key) };
                self.release_key = None;
            }
        }
    }
}

fn extended_resource_sharing(device: &ID3D11Device) -> Result<bool> {
    let mut options = D3D11_FEATURE_DATA_D3D11_OPTIONS::default();
    unsafe {
        device.CheckFeatureSupport(
            D3D11_FEATURE_D3D11_OPTIONS,
            (&mut options as *mut D3D11_FEATURE_DATA_D3D11_OPTIONS).cast(),
            std::mem::size_of::<D3D11_FEATURE_DATA_D3D11_OPTIONS>() as u32,
        )?;
    }
    Ok(options.ExtendedResourceSharing.as_bool())
}

fn extended_nv12_shared_texture_supported(device: &ID3D11Device) -> Result<bool> {
    let mut options = D3D11_FEATURE_DATA_D3D11_OPTIONS4::default();
    unsafe {
        device.CheckFeatureSupport(
            D3D11_FEATURE_D3D11_OPTIONS4,
            (&mut options as *mut D3D11_FEATURE_DATA_D3D11_OPTIONS4).cast(),
            std::mem::size_of::<D3D11_FEATURE_DATA_D3D11_OPTIONS4>() as u32,
        )?;
    }
    Ok(options.ExtendedNV12SharedTextureSupported.as_bool())
}

fn create_second_device(target: &ID3D11Device) -> Result<(ID3D11Device, D3D_FEATURE_LEVEL)> {
    let dxgi_device: IDXGIDevice = target.cast()?;
    let adapter = unsafe { dxgi_device.GetAdapter()? };
    let mut created_device = None;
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
            Some(&mut created_device),
            Some(&mut feature_level),
            Some(&mut context),
        )?;
    }
    let device = created_device.ok_or_else(|| Error::new(E_FAIL, "Second D3D11 device missing"))?;
    if feature_level.0 < D3D_FEATURE_LEVEL_11_0.0 {
        return Err(Error::new(
            E_FAIL,
            format!(
                "Second device feature level is below 11.0 (0x{:04x})",
                feature_level.0
            ),
        ));
    }
    if device.cast::<IUnknown>()? == target.cast::<IUnknown>()? {
        return Err(Error::new(
            E_FAIL,
            "Second D3D11 device unexpectedly aliases the target device",
        ));
    }
    Ok((device, feature_level))
}

fn wait_for_gpu(context: &ID3D11DeviceContext, query: &ID3D11Query) -> Result<()> {
    unsafe {
        context.End(query);
        context.Flush();
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let mut completed = BOOL(0);
        unsafe {
            context.GetData(
                query,
                Some((&mut completed as *mut BOOL).cast()),
                std::mem::size_of::<BOOL>() as u32,
                D3D11_ASYNC_GETDATA_DONOTFLUSH.0 as u32,
            )?;
        }
        if completed.as_bool() {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(Error::new(
                E_FAIL,
                "Synthetic GPU conversion completion timed out",
            ));
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn read_synthetic_nv12_sample(
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
    output: &ID3D11Texture2D,
    query: &ID3D11Query,
    width: u32,
    height: u32,
) -> Result<(u8, u8, u8)> {
    let description = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_NV12,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };
    let mut staging = None;
    unsafe { device.CreateTexture2D(&description, None, Some(&mut staging))? };
    let staging = staging.ok_or_else(|| Error::new(E_FAIL, "NV12 readback texture missing"))?;
    unsafe { context.CopyResource(&staging, output) };
    wait_for_gpu(context, query)?;

    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe { context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))? };
    let samples = if mapped.pData.is_null() || mapped.RowPitch < width {
        Err(Error::new(
            E_FAIL,
            "NV12 readback returned invalid mapped storage",
        ))
    } else {
        let row_pitch = mapped.RowPitch as usize;
        let chroma_offset = row_pitch.checked_mul(height as usize);
        if let Some(chroma_offset) = chroma_offset {
            let bytes = unsafe {
                std::slice::from_raw_parts(
                    mapped.pData as *const u8,
                    row_pitch * (height as usize + height as usize / 2),
                )
            };
            let y_offset = (height as usize / 2) * row_pitch + width as usize / 2;
            let uv_offset = chroma_offset + (height as usize / 4) * row_pitch + width as usize / 2;
            if uv_offset + 1 < bytes.len() {
                Ok((bytes[y_offset], bytes[uv_offset], bytes[uv_offset + 1]))
            } else {
                Err(Error::new(
                    E_FAIL,
                    "NV12 readback plane layout was truncated",
                ))
            }
        } else {
            Err(Error::new(E_FAIL, "NV12 readback plane offset overflowed"))
        }
    };
    unsafe { context.Unmap(&staging, 0) };
    samples
}

pub fn run(
    device: &ID3D11Device,
    feature_level: D3D_FEATURE_LEVEL,
    width: u32,
    height: u32,
) -> Result<IMFSample> {
    if feature_level.0 < D3D_FEATURE_LEVEL_11_0.0 {
        return Err(Error::new(
            E_FAIL,
            format!(
                "Event-query completion is not a safe video-blit fence below D3D feature level 11.0 (0x{:04x})",
                feature_level.0
            ),
        ));
    }
    let (source_device, source_feature_level) = create_second_device(device)?;
    if !extended_resource_sharing(&source_device)?
        || !extended_resource_sharing(device)?
        || !extended_nv12_shared_texture_supported(&source_device)?
        || !extended_nv12_shared_texture_supported(device)?
    {
        return Err(Error::new(
            E_FAIL,
            "D3D11 ExtendedResourceSharing or ExtendedNV12SharedTextureSupported is unavailable on the source or target device",
        ));
    }
    println!("surface_preflight_stage=capabilities synthetic_only=true source_feature_level=0x{:04x} target_feature_level=0x{:04x} distinct_devices=true extended_nv12_shared_texture=true desktop_frames_acquired=0", source_feature_level.0, feature_level.0);
    let video_device: ID3D11VideoDevice = source_device.cast()?;
    let context = unsafe { source_device.GetImmediateContext()? };
    let video_context: ID3D11VideoContext1 = context.cast()?;
    let frame_rate = DXGI_RATIONAL {
        Numerator: 60,
        Denominator: 1,
    };
    let description = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
        InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        InputFrameRate: frame_rate,
        InputWidth: width,
        InputHeight: height,
        OutputFrameRate: frame_rate,
        OutputWidth: width,
        OutputHeight: height,
        Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
    };
    let enumerator = unsafe { video_device.CreateVideoProcessorEnumerator(&description)? };
    let input_support =
        unsafe { enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM)? };
    let output_support = unsafe { enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_NV12)? };
    let format_enumerator: ID3D11VideoProcessorEnumerator1 = enumerator.cast()?;
    let conversion_supported = unsafe {
        format_enumerator.CheckVideoProcessorFormatConversion(
            DXGI_FORMAT_B8G8R8A8_UNORM,
            DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            DXGI_FORMAT_NV12,
            DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
        )?
    };
    if input_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT.0 as u32 == 0
        || output_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32 == 0
        || !conversion_supported.as_bool()
    {
        return Err(Error::new(
            E_FAIL,
            "BGRA to studio-range BT.709 NV12 conversion unsupported",
        ));
    }
    println!("surface_preflight_stage=allocate width={width} height={height} bgra_input_supported=true nv12_output_supported=true bt709_conversion_supported=true");
    let input_texture = texture(&source_device, width, height, DXGI_FORMAT_B8G8R8A8_UNORM, 0)?;
    let shared_flags =
        (D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0) as u32;
    let output_texture = texture(
        &source_device,
        width,
        height,
        DXGI_FORMAT_NV12,
        shared_flags,
    )?;
    let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0)? };
    let input_description = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
        ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
        ..Default::default()
    };
    let output_description = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
        ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
        ..Default::default()
    };
    let mut input_view = None;
    let mut output_view = None;
    let mut render_target = None;
    let mut completion_query = None;
    unsafe {
        video_device.CreateVideoProcessorInputView(
            &input_texture,
            &enumerator,
            &input_description,
            Some(&mut input_view),
        )?;
        video_device.CreateVideoProcessorOutputView(
            &output_texture,
            &enumerator,
            &output_description,
            Some(&mut output_view),
        )?;
        source_device.CreateRenderTargetView(&input_texture, None, Some(&mut render_target))?;
        source_device.CreateQuery(
            &D3D11_QUERY_DESC {
                Query: D3D11_QUERY_EVENT,
                MiscFlags: 0,
            },
            Some(&mut completion_query),
        )?;
    }
    let input_view = input_view.ok_or_else(|| Error::new(E_FAIL, "Input view missing"))?;
    let output_view = output_view.ok_or_else(|| Error::new(E_FAIL, "Output view missing"))?;
    let render_target = render_target.ok_or_else(|| Error::new(E_FAIL, "Render target missing"))?;
    let completion_query =
        completion_query.ok_or_else(|| Error::new(E_FAIL, "Completion query missing"))?;
    let bounds = RECT {
        left: 0,
        top: 0,
        right: width as i32,
        bottom: height as i32,
    };
    let color_cases = [
        ("black", [0.0, 0.0, 0.0, 1.0], (16, 128, 128)),
        ("white", [1.0, 1.0, 1.0, 1.0], (235, 128, 128)),
        (
            "gray",
            [128.0 / 255.0, 128.0 / 255.0, 128.0 / 255.0, 1.0],
            (127, 128, 128),
        ),
        ("red", [1.0, 0.0, 0.0, 1.0], (63, 102, 240)),
        ("green", [0.0, 1.0, 0.0, 1.0], (173, 42, 26)),
        ("blue", [0.0, 0.0, 1.0, 1.0], (32, 240, 118)),
    ];
    println!("surface_preflight_stage=synthetic_conversion input_pattern=opaque_solid_bt709_color_sweep cases={}", color_cases.len());
    unsafe {
        video_context.VideoProcessorSetStreamFrameFormat(
            &processor,
            0,
            D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        );
        video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
        video_context.VideoProcessorSetStreamColorSpace1(
            &processor,
            0,
            DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
        );
        video_context.VideoProcessorSetOutputColorSpace1(
            &processor,
            DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
        );
        video_context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&bounds));
        video_context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&bounds));
        video_context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&bounds));
    }
    let shared_resource: IDXGIResource1 = output_texture.cast()?;
    let shared_handle = SharedHandle(unsafe {
        shared_resource.CreateSharedHandle(None, DXGI_SHARED_RESOURCE_READ.0, PCWSTR::null())?
    });
    let source_mutex: IDXGIKeyedMutex = output_texture.cast()?;
    let mut source_guard = KeyedMutexGuard::acquire(source_mutex, 0, 1, false)?;
    for (name, color, expected) in color_cases {
        unsafe { context.ClearRenderTargetView(&render_target, &color) };
        let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            pInputSurface: ManuallyDrop::new(Some(input_view.clone())),
            ..Default::default()
        };
        let conversion = unsafe {
            video_context.VideoProcessorBlt(
                &processor,
                &output_view,
                0,
                std::slice::from_ref(&stream),
            )
        };
        unsafe { ManuallyDrop::drop(&mut stream.pInputSurface) };
        conversion?;
        wait_for_gpu(&context, &completion_query)?;
        let actual = read_synthetic_nv12_sample(
            &source_device,
            &context,
            &output_texture,
            &completion_query,
            width,
            height,
        )?;
        if actual.0.abs_diff(expected.0) > 3
            || actual.1.abs_diff(expected.1) > 3
            || actual.2.abs_diff(expected.2) > 3
        {
            return Err(Error::new(
                E_FAIL,
                format!(
                    "Synthetic BT.709 {name} converted to unexpected NV12 YUV={},{},{} expected={},{},{}",
                    actual.0, actual.1, actual.2, expected.0, expected.1, expected.2
                ),
            ));
        }
        println!(
            "surface_preflight_stage=synthetic_color_readback color={name} yuv={},{},{} expected={},{},{} within_tolerance=true",
            actual.0, actual.1, actual.2, expected.0, expected.1, expected.2
        );
    }
    source_guard.release_on_drop = true;
    source_guard.release()?;
    println!("surface_preflight_stage=shared_handle_open gpu_command_completed=true keyed_mutex_handoff=true");
    let target_device: ID3D11Device1 = device.cast()?;
    let imported_texture: ID3D11Texture2D =
        unsafe { target_device.OpenSharedResource1(shared_handle.0)? };
    let imported_mutex: IDXGIKeyedMutex = imported_texture.cast()?;
    let mut target_guard = KeyedMutexGuard::acquire(imported_mutex, 1, 0, true)?;
    let mut imported_description = D3D11_TEXTURE2D_DESC::default();
    unsafe { imported_texture.GetDesc(&mut imported_description) };
    if imported_description.Width != width
        || imported_description.Height != height
        || imported_description.Format != DXGI_FORMAT_NV12
    {
        return Err(Error::new(
            E_FAIL,
            "Imported shared texture descriptor changed",
        ));
    }
    let buffer =
        unsafe { MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &imported_texture, 0, false)? };
    let dxgi_buffer: IMFDXGIBuffer = buffer.cast()?;
    let mut raw_texture = std::ptr::null_mut();
    unsafe { dxgi_buffer.GetResource(&ID3D11Texture2D::IID, &mut raw_texture)? };
    if raw_texture.is_null() {
        return Err(Error::new(E_FAIL, "MF surface buffer returned no texture"));
    }
    let wrapped_texture = unsafe { ID3D11Texture2D::from_raw(raw_texture) };
    let same_resource =
        wrapped_texture.cast::<IUnknown>()? == imported_texture.cast::<IUnknown>()?;
    let same_device =
        unsafe { wrapped_texture.GetDevice()? }.cast::<IUnknown>()? == device.cast::<IUnknown>()?;
    let subresource = unsafe { dxgi_buffer.GetSubresourceIndex()? };
    if !same_resource || !same_device || subresource != 0 {
        return Err(Error::new(
            E_FAIL,
            "MF surface buffer changed imported texture/device/subresource identity",
        ));
    }
    let sample = unsafe { MFCreateSample()? };
    unsafe { sample.AddBuffer(&buffer)? };
    if unsafe { sample.GetBufferCount()? } != 1 {
        return Err(Error::new(
            E_FAIL,
            "MF sample did not retain exactly one DXGI buffer",
        ));
    }
    let sample_buffer = unsafe { sample.GetBufferByIndex(0)? };
    let sample_buffer_identity = sample_buffer.cast::<IUnknown>()? == buffer.cast::<IUnknown>()?;
    let sample_dxgi_buffer: IMFDXGIBuffer = sample_buffer.cast()?;
    let mut sample_raw_texture = std::ptr::null_mut();
    unsafe { sample_dxgi_buffer.GetResource(&ID3D11Texture2D::IID, &mut sample_raw_texture)? };
    if sample_raw_texture.is_null() {
        return Err(Error::new(
            E_FAIL,
            "MF sample buffer returned no DXGI texture",
        ));
    }
    let sample_texture = unsafe { ID3D11Texture2D::from_raw(sample_raw_texture) };
    let sample_same_texture =
        sample_texture.cast::<IUnknown>()? == imported_texture.cast::<IUnknown>()?;
    let sample_same_device =
        unsafe { sample_texture.GetDevice()? }.cast::<IUnknown>()? == device.cast::<IUnknown>()?;
    let sample_subresource = unsafe { sample_dxgi_buffer.GetSubresourceIndex()? };
    if !sample_buffer_identity
        || !sample_same_texture
        || !sample_same_device
        || sample_subresource != 0
    {
        return Err(Error::new(
            E_FAIL,
            "MF sample buffer changed imported texture/device/subresource identity",
        ));
    }
    unsafe {
        source_device.GetDeviceRemovedReason()?;
        device.GetDeviceRemovedReason()?;
    }
    target_guard.release()?;
    println!("surface_preflight=ok synthetic_conversions={} synthetic_nv12_color_samples={} cross_device_shared_nv12=true distinct_devices=true same_adapter=true extended_resource_sharing=true extended_nv12_shared_texture=true keyed_mutex_handoff=true read_only_shared_handle=true mf_sample_buffer_same_object=true mf_sample_same_texture=true mf_sample_target_device=true subresource=0 synthetic_cpu_pixel_maps={} desktop_frames_acquired=0 mf_samples_ready=1",color_cases.len(),color_cases.len(),color_cases.len());
    Ok(sample)
}

fn make_encoder_local_texture(
    device: &ID3D11Device,
    shared_sample: &IMFSample,
    width: u32,
    height: u32,
) -> Result<ID3D11Texture2D> {
    let shared_buffer = unsafe { shared_sample.GetBufferByIndex(0)? };
    let dxgi_buffer: IMFDXGIBuffer = shared_buffer.cast()?;
    let mut raw_texture = std::ptr::null_mut();
    unsafe { dxgi_buffer.GetResource(&ID3D11Texture2D::IID, &mut raw_texture)? };
    let shared_texture = unsafe { ID3D11Texture2D::from_raw(raw_texture) };
    let shared_mutex: IDXGIKeyedMutex = shared_texture.cast()?;
    let mut shared_guard = KeyedMutexGuard::acquire(shared_mutex, 0, 0, true)?;

    let description = D3D11_TEXTURE2D_DESC {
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
        BindFlags: D3D11_BIND_VIDEO_ENCODER.0 as u32,
        MiscFlags: 0,
        ..Default::default()
    };
    let mut local_texture = None;
    unsafe { device.CreateTexture2D(&description, None, Some(&mut local_texture))? };
    let local_texture =
        local_texture.ok_or_else(|| Error::new(E_FAIL, "Encoder input texture missing"))?;
    let context = unsafe { device.GetImmediateContext()? };
    let query_description = D3D11_QUERY_DESC {
        Query: D3D11_QUERY_EVENT,
        MiscFlags: 0,
    };
    let mut query = None;
    unsafe { device.CreateQuery(&query_description, Some(&mut query))? };
    let query = query.ok_or_else(|| Error::new(E_FAIL, "Encoder input copy query missing"))?;
    unsafe { context.CopyResource(&local_texture, &shared_texture) };
    wait_for_gpu(&context, &query)?;
    shared_guard.release()?;
    Ok(local_texture)
}

fn make_sample_for_encoder_texture(local_texture: &ID3D11Texture2D) -> Result<IMFSample> {
    let local_buffer =
        unsafe { MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, local_texture, 0, false)? };
    let local_sample = unsafe { MFCreateSample()? };
    unsafe { local_sample.AddBuffer(&local_buffer)? };
    Ok(local_sample)
}

pub fn make_encoder_local_sample(
    device: &ID3D11Device,
    shared_sample: &IMFSample,
    width: u32,
    height: u32,
) -> Result<IMFSample> {
    let local_texture = make_encoder_local_texture(device, shared_sample, width, height)?;
    make_sample_for_encoder_texture(&local_texture)
}

pub fn make_encoder_local_burst_samples(
    device: &ID3D11Device,
    shared_sample: &IMFSample,
    width: u32,
    height: u32,
) -> Result<Vec<IMFSample>> {
    let local_texture = make_encoder_local_texture(device, shared_sample, width, height)?;
    (0..SYNTHETIC_BURST_FRAME_COUNT)
        .map(|_| make_sample_for_encoder_texture(&local_texture))
        .collect()
}
