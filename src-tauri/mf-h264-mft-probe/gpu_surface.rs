use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};
use windows::core::{Error, IUnknown, Interface, Result, BOOL};
use windows::Win32::Foundation::{E_FAIL, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_11_0};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Media::MediaFoundation::{IMFDXGIBuffer, MFCreateDXGISurfaceBuffer};

fn texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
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
        BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
        ..Default::default()
    };
    let mut texture = None;
    unsafe { device.CreateTexture2D(&description, None, Some(&mut texture))? };
    texture.ok_or_else(|| Error::new(E_FAIL, "D3D11 texture missing"))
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

pub fn run(
    device: &ID3D11Device,
    feature_level: D3D_FEATURE_LEVEL,
    width: u32,
    height: u32,
) -> Result<()> {
    if feature_level.0 < D3D_FEATURE_LEVEL_11_0.0 {
        return Err(Error::new(
            E_FAIL,
            format!(
                "Event-query completion is not a safe video-blit fence below D3D feature level 11.0 (0x{:04x})",
                feature_level.0
            ),
        ));
    }
    println!("surface_preflight_stage=capabilities synthetic_only=true feature_level=0x{:04x} desktop_frames_acquired=0", feature_level.0);
    let video_device: ID3D11VideoDevice = device.cast()?;
    let context = unsafe { device.GetImmediateContext()? };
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
    let input_texture = texture(device, width, height, DXGI_FORMAT_B8G8R8A8_UNORM)?;
    let output_texture = texture(device, width, height, DXGI_FORMAT_NV12)?;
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
        device.CreateRenderTargetView(&input_texture, None, Some(&mut render_target))?;
        device.CreateQuery(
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
    println!("surface_preflight_stage=synthetic_conversion input_pattern=opaque_black");
    unsafe {
        context.ClearRenderTargetView(&render_target, &[0.0, 0.0, 0.0, 1.0]);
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
    let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
        Enable: true.into(),
        pInputSurface: ManuallyDrop::new(Some(input_view)),
        ..Default::default()
    };
    let conversion = unsafe {
        video_context.VideoProcessorBlt(&processor, &output_view, 0, std::slice::from_ref(&stream))
    };
    unsafe { ManuallyDrop::drop(&mut stream.pInputSurface) };
    conversion?;
    wait_for_gpu(&context, &completion_query)?;
    println!("surface_preflight_stage=mf_surface_wrap gpu_command_completed=true");
    let buffer =
        unsafe { MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &output_texture, 0, false)? };
    let dxgi_buffer: IMFDXGIBuffer = buffer.cast()?;
    let mut raw_texture = std::ptr::null_mut();
    unsafe { dxgi_buffer.GetResource(&ID3D11Texture2D::IID, &mut raw_texture)? };
    if raw_texture.is_null() {
        return Err(Error::new(E_FAIL, "MF surface buffer returned no texture"));
    }
    let wrapped_texture = unsafe { ID3D11Texture2D::from_raw(raw_texture) };
    let same_resource = wrapped_texture.cast::<IUnknown>()? == output_texture.cast::<IUnknown>()?;
    let same_device =
        unsafe { wrapped_texture.GetDevice()? }.cast::<IUnknown>()? == device.cast::<IUnknown>()?;
    let subresource = unsafe { dxgi_buffer.GetSubresourceIndex()? };
    if !same_resource || !same_device || subresource != 0 {
        return Err(Error::new(
            E_FAIL,
            "MF surface buffer changed texture/device/subresource identity",
        ));
    }
    unsafe { device.GetDeviceRemovedReason()? };
    println!("surface_preflight=ok synthetic_conversions=1 mf_same_texture=true mf_same_device=true subresource=0 cpu_pixel_maps=0 desktop_frames_acquired=0 input_samples=0 output_samples=0");
    Ok(())
}
