import { invoke } from "@tauri-apps/api/core";
import { parseCaptureFrame, shouldResyncCaptureFrame } from "./captureFrame";
import type { CaptureBaseline } from "./captureFrame";
import { CaptureResyncBudget } from "./captureResync";
import { captureDamage, visibleCaptureCursor } from "./captureDamage";
import type { CaptureCursor } from "./captureDamage";
import { CaptureDrawBudgetPolicy, captureDrawPressureEvidence } from "./captureDrawBudget";
import { CaptureFramePacingPolicy } from "./captureFramePacing";
import { captureFragmentShaderSource, captureTextureLayout, captureUploadPlanFromExtension } from "./captureUpload";
import { CaptureTimingWindow } from "./captureTiming";
import type { CaptureRuntimeSummary, CaptureTimingSummary } from "./captureTiming";
import { createAsyncGpuTimer } from "./gpuTiming";
import { captureAcquireTimeoutMs, captureFrameIntervalMs, DEFAULT_CAPTURE_FPS, isTransientCaptureAcquireError, MAX_CAPTURE_FPS, nextCapturePollAt, nextCapturePollAtAfterEmpty, startupCaptureAcquireTimeoutMs, startupCaptureRetryWaitMs, STEADY_CAPTURE_RETRY_ATTEMPTS, STEADY_CAPTURE_RETRY_DELAY_MS } from "./framePacing";

export interface SharedDisplayCaptureSource { slotId: string; displayEpoch: number; requestId: string }

async function nextCaptureFrame(token: string, timeoutMs: number, forceFull: boolean, source?: SharedDisplayCaptureSource): Promise<ArrayBuffer> {
  if (source) return invoke<ArrayBuffer>("next_shared_display_frame", { sessionToken: token, requestId: source.requestId, slotId: source.slotId, displayEpoch: source.displayEpoch, timeoutMs, forceFull });
  return invoke<ArrayBuffer>("next_desktop_frame", { sessionToken: token, timeoutMs, forceFull });
}

/** One raw BGRA frame in flight; GPU swizzle feeds the browser's WebRTC encoder. */
export async function startNativeStream(token: string, onFailure: () => void, onTiming?: (summary: CaptureTimingSummary) => void, source?: SharedDisplayCaptureSource): Promise<{ stream: MediaStream; stop: () => void; setFrameRate: (fps: number) => void }> {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    preserveDrawingBuffer: true,
    desynchronized: true,
    powerPreference: "high-performance",
  });
  if (!gl) throw new Error("GPU canvas unavailable");
  const gpuTimer = createAsyncGpuTimer(gl);
  const drawBudget = new CaptureDrawBudgetPolicy();
  const framePacing = new CaptureFramePacingPolicy();
  let requestedFps = DEFAULT_CAPTURE_FPS;
  let fps = DEFAULT_CAPTURE_FPS;
  let timingReportRevision = 0;
  const uploadPlan = captureUploadPlanFromExtension(gl.RGBA, () =>
    gl.getExtension("EXT_texture_format_BGRA8888") as { BGRA_EXT?: number } | null);
  // Partial draws require the previous canvas pixels to survive presentation.
  const partialDraws = gl.getContextAttributes()?.preserveDrawingBuffer === true;
  const shaders: WebGLShader[] = [];
  const shader = (type: number, source: string) => {
    const value = gl.createShader(type); if (!value) throw new Error("GPU shader unavailable");
    shaders.push(value);
    gl.shaderSource(value, type===gl.FRAGMENT_SHADER?captureFragmentShaderSource(source,uploadPlan):source); gl.compileShader(value);
    if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) throw new Error("GPU shader unavailable");
    return value;
  };
  let program: WebGLProgram | null = null, buffer: WebGLBuffer | null = null, texture: WebGLTexture | null = null;
  let lumaTexture: WebGLTexture | null = null, chromaTexture: WebGLTexture | null = null;
  let stream: MediaStream | undefined, timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
  const captureTiming = new CaptureTimingWindow();
  let timingWindowStarted = performance.now();
  const runtimeStats: CaptureRuntimeSummary = {
    windowMs: 1, requests: 0, pixelFrames: 0, fullFrames: 0, deltaFrames: 0,
    cursorPackets: 0, emptyResponses: 0, failedRequests: 0, deltaRectangles: 0,
    frameResponseBytes: 0, fullFrameEquivalentBytes: 0, textureUploadCalls: 0, textureUploadBytes: 0
  };
  runtimeStats.textureUploadPath = uploadPlan.swizzleChannels ? "rgba-swizzle" : "bgra-direct";
  const resetRuntimeStats = () => {
    runtimeStats.windowMs = 1;
    runtimeStats.requests = 0; runtimeStats.pixelFrames = 0;
    runtimeStats.fullFrames = 0; runtimeStats.deltaFrames = 0;
    runtimeStats.cursorPackets = 0; runtimeStats.emptyResponses = 0;
    runtimeStats.failedRequests = 0; runtimeStats.deltaRectangles = 0;
    runtimeStats.frameResponseBytes = 0;
    runtimeStats.fullFrameEquivalentBytes = 0;
    runtimeStats.textureUploadCalls = 0;
    runtimeStats.textureUploadBytes = 0;
  };
  const reportTimings = () => {
    const now = performance.now();
    if (gpuTimer) {
      const gpuSamples = gpuTimer.collect();
      if (gpuSamples === null) captureTiming.resetGpuImageTimes();
      else for (const milliseconds of gpuSamples) captureTiming.addGpuImageTime(milliseconds);
    }
    const timing = captureTiming.snapshot();
    const drawPressureEvidence = captureDrawPressureEvidence(timing);
    const framePressureEvidence = captureDrawPressureEvidence({
      ...(timing ?? { samples: 0 }),
      capture: { ...runtimeStats },
    });
    drawBudget.observe(drawPressureEvidence, now);
    timingReportRevision++;
    fps = framePacing.observe(framePressureEvidence, requestedFps, now, timingReportRevision);
    runtimeStats.windowMs = Math.max(1, now - timingWindowStarted);
    runtimeStats.pixelFps = Math.round(runtimeStats.pixelFrames * 1000 / runtimeStats.windowMs * 10) / 10;
    runtimeStats.fullFramePercent = runtimeStats.pixelFrames
      ? Math.round(runtimeStats.fullFrames * 10_000 / runtimeStats.pixelFrames) / 100
      : 0;
    onTiming?.({ ...(timing ?? { samples: 0 }), capture: { ...runtimeStats } });
    timingWindowStarted = now;
    resetRuntimeStats();
  };
  const contextLost = () => { if (!stopped) { stop(); onFailure(); } };
  canvas.addEventListener("webglcontextlost", contextLost);
  const stop = () => {
    if (stopped) return;
    stopped = true; clearTimeout(timer); stream?.getTracks().forEach(track => track.stop());
    gpuTimer?.stop();
    canvas.removeEventListener("webglcontextlost", contextLost);
    gl.deleteTexture(texture); gl.deleteTexture(lumaTexture); gl.deleteTexture(chromaTexture); gl.deleteBuffer(buffer); gl.deleteProgram(program); shaders.forEach(value => gl.deleteShader(value));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  try {
    const vertex = shader(gl.VERTEX_SHADER, "attribute vec2 p; varying vec2 uv; void main(){uv=vec2((p.x+1.)*.5,(1.-p.y)*.5);gl_Position=vec4(p,0.,1.);}");
    const fragment = shader(gl.FRAGMENT_SHADER, "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\nvarying vec2 uv; uniform sampler2D frame; uniform sampler2D luma; uniform sampler2D chroma; uniform vec2 cursor; uniform vec2 dimensions; uniform bool cursorVisible; uniform bool nv12; uniform bool swizzle; void main(){vec4 c=texture2D(frame,uv);if(nv12){float y=(texture2D(luma,uv).r*255.-16.)/219.;vec4 uvSample=texture2D(chroma,uv);float cb=(uvSample.r*255.-128.)/224.;float cr=(uvSample.a*255.-128.)/224.;c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}vec4 outputColor=nv12?c:(swizzle?vec4(c.b,c.g,c.r,1.):vec4(c.rgb,1.));if(cursorVisible){vec2 d=(uv-cursor)*dimensions;bool arrow=d.x>=0.&&d.y>=0.&&d.x<12.&&d.y<20.&&d.x<d.y*.65;gl_FragColor=arrow?vec4(vec3(d.x<1.5||d.y-d.x/0.65<2.?0.:1.),1.):outputColor;}else{gl_FragColor=outputColor;}}");
    program = gl.createProgram(); if (!program) throw new Error("GPU program unavailable");
    gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("GPU program unavailable"); gl.useProgram(program);
    buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
    const attribute = gl.getAttribLocation(program, "p"); gl.enableVertexAttribArray(attribute); gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 0, 0);
    texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    lumaTexture = gl.createTexture(); chromaTexture = gl.createTexture();
    if(!lumaTexture||!chromaTexture)throw new Error("GPU YUV textures unavailable");
    for(const [unit,plane] of [[gl.TEXTURE1,lumaTexture],[gl.TEXTURE2,chromaTexture]] as const){
      gl.activeTexture(unit);gl.bindTexture(gl.TEXTURE_2D,plane);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    }
    gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.disable(gl.DITHER);
    const dimensionsUniform = gl.getUniformLocation(program, "dimensions"), cursorUniform = gl.getUniformLocation(program, "cursor"), visibleUniform = gl.getUniformLocation(program, "cursorVisible");
    const nv12Uniform=gl.getUniformLocation(program,"nv12"),swizzleUniform=gl.getUniformLocation(program,"swizzle");
    gl.uniform1i(gl.getUniformLocation(program,"frame"),0);gl.uniform1i(gl.getUniformLocation(program,"luma"),1);gl.uniform1i(gl.getUniformLocation(program,"chroma"),2);
    gl.uniform1i(swizzleUniform,uploadPlan.swizzleChannels?1:0);
    const maximumTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    // These capability queries happen once at setup, never in the per-frame GPU path.
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error("GPU capture setup failed");
    let width = 0, height = 0, gpuTimingActive = false;
    let baseline: CaptureBaseline | null = null;
    let forceFullFrame = false;
    const resyncBudget = new CaptureResyncBudget();
    let cursor: CaptureCursor = null;
    const exactScissor = partialDraws && (gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision ?? 0) >= 16;
    const render = (raw: ArrayBuffer, requestFrame?: () => void) => {
      if (stopped) return false;
      runtimeStats.frameResponseBytes = (runtimeStats.frameResponseBytes ?? 0) + raw.byteLength;
      if (raw.byteLength === 0) { runtimeStats.emptyResponses++; return false; }
      const frame = parseCaptureFrame(raw, baseline, maximumTexture);
      if (!frame) { runtimeStats.failedRequests++; return false; }
      runtimeStats.textureUploadPath=frame.format==="nv12"?"nv12-yuv420":uploadPlan.swizzleChannels?"rgba-swizzle":"bgra-direct";
      if (frame.kind === "full") { forceFullFrame = false; resyncBudget.reset(); }
      runtimeStats.fullFrameEquivalentBytes = (runtimeStats.fullFrameEquivalentBytes ?? 0) +
        (frame.kind === "cursor" ? 16 : 20 + frame.width * frame.height * (frame.format==="nv12"?1.5:4));
      const nextWidth = frame.width, nextHeight = frame.height;
      const resized = width !== nextWidth || height !== nextHeight;
      if (resized) {
        width = nextWidth; height = nextHeight; canvas.width = width; canvas.height = height; gl.viewport(0,0,width,height);
      }
      if (resized || baseline?.format !== frame.format) {
        const layout = captureTextureLayout(frame.format ?? "bgra8", width, height);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, layout.bgra.width, layout.bgra.height, 0, uploadPlan.format, gl.UNSIGNED_BYTE, null);
        gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,lumaTexture);gl.texImage2D(gl.TEXTURE_2D,0,gl.LUMINANCE,layout.luma.width,layout.luma.height,0,gl.LUMINANCE,gl.UNSIGNED_BYTE,null);
        gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,chromaTexture);gl.texImage2D(gl.TEXTURE_2D,0,gl.LUMINANCE_ALPHA,layout.chroma.width,layout.chroma.height,0,gl.LUMINANCE_ALPHA,gl.UNSIGNED_BYTE,null);
        gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,texture);
        // A display-size change is rare; checking allocation errors here avoids a
        // synchronous GPU query after every ordinary upload and draw.
        if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error("GPU capture allocation failed");
      }
      const nextCursor = visibleCaptureCursor(frame.cursorX, frame.cursorY, width, height);
      const fullDraw = resized || frame.kind === "full" || !exactScissor;
      const damage = fullDraw ? undefined : captureDamage(frame.rects, cursor, nextCursor, width, height, drawBudget.target);
      const gpuQuery = gpuTimingActive && (fullDraw || damage!.length > 0) ? gpuTimer?.begin() : undefined;
      let gpuQueryEnded = false;
      try {
        gl.uniform2f(dimensionsUniform, width, height); gl.uniform2f(cursorUniform, (nextCursor?.x ?? 0) / width, (nextCursor?.y ?? 0) / height); gl.uniform1i(visibleUniform, nextCursor ? 1 : 0);gl.uniform1i(nv12Uniform,frame.format==="nv12"?1:0);
        if(frame.format==="nv12"){
          gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,lumaTexture);
          gl.activeTexture(gl.TEXTURE2);gl.bindTexture(gl.TEXTURE_2D,chromaTexture);
          gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,texture);
        }else gl.bindTexture(gl.TEXTURE_2D,texture);
        if(frame.format==="nv12"){
          for(const rect of frame.rects)if(!rect.chroma)throw new Error("missing_nv12_chroma_plane");
          gl.activeTexture(gl.TEXTURE1);
          for(const rect of frame.rects){
            gl.texSubImage2D(gl.TEXTURE_2D,0,rect.x,rect.y,rect.width,rect.height,gl.LUMINANCE,gl.UNSIGNED_BYTE,rect.pixels);
            runtimeStats.textureUploadCalls=(runtimeStats.textureUploadCalls??0)+1;
            runtimeStats.textureUploadBytes=(runtimeStats.textureUploadBytes??0)+rect.pixels.byteLength;
          }
          gl.activeTexture(gl.TEXTURE2);
          for(const rect of frame.rects){
            gl.texSubImage2D(gl.TEXTURE_2D,0,rect.x/2,rect.y/2,rect.width/2,rect.height/2,gl.LUMINANCE_ALPHA,gl.UNSIGNED_BYTE,rect.chroma!);
            runtimeStats.textureUploadCalls=(runtimeStats.textureUploadCalls??0)+1;
            runtimeStats.textureUploadBytes=(runtimeStats.textureUploadBytes??0)+rect.chroma!.byteLength;
          }
          gl.activeTexture(gl.TEXTURE0);
        }else for(const rect of frame.rects){
          gl.texSubImage2D(gl.TEXTURE_2D,0,rect.x,rect.y,rect.width,rect.height,uploadPlan.format,gl.UNSIGNED_BYTE,rect.pixels);
          runtimeStats.textureUploadCalls=(runtimeStats.textureUploadCalls??0)+1;
          runtimeStats.textureUploadBytes=(runtimeStats.textureUploadBytes??0)+rect.pixels.byteLength;
        }
        cursor = nextCursor;
        if (baseline) { baseline.width = width; baseline.height = height; baseline.sequence = frame.sequence;baseline.format=frame.format; }
        else baseline = { width, height, sequence: frame.sequence,format:frame.format };
        if (!fullDraw && !damage!.length) {
          if (frame.kind === "full") { runtimeStats.pixelFrames++; runtimeStats.fullFrames++; }
          else if (frame.kind === "delta") { runtimeStats.pixelFrames++; runtimeStats.deltaFrames++; runtimeStats.deltaRectangles += frame.rects.length; }
          else if (frame.kind === "cursor") runtimeStats.cursorPackets++;
          return false;
        }
        if (fullDraw) gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        else {
          gl.enable(gl.SCISSOR_TEST);
          for (const rect of damage!) {
            gl.scissor(rect.x, height - rect.y - rect.height, rect.width, rect.height);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          }
          gl.disable(gl.SCISSOR_TEST);
        }
        gpuTimer?.end(gpuQuery);
        gpuQueryEnded = true;
        // Canvas capture snapshots the current bitmap when requestFrame is called.
        // Request only after drawing all damage to avoid publishing the prior image.
        requestFrame?.();
        if (frame.kind === "full") { runtimeStats.pixelFrames++; runtimeStats.fullFrames++; }
        else if (frame.kind === "delta") { runtimeStats.pixelFrames++; runtimeStats.deltaFrames++; runtimeStats.deltaRectangles += frame.rects.length; }
        else if (frame.kind === "cursor") runtimeStats.cursorPackets++;
        return true;
      } finally {
        if (!gpuQueryEnded) { gpuTimer?.end(gpuQuery); gpuQueryEnded = true; }
      }
    };
    const firstDeadline = performance.now() + 2500;
    let startupAttempts = 0;
    let startupFailure = false;
    while (!stopped && !width && performance.now() < firstDeadline) {
      runtimeStats.requests++;
      let raw: ArrayBuffer;
      const requestStartedAt=performance.now();
      try {
        raw = await nextCaptureFrame(token, startupCaptureAcquireTimeoutMs(fps, startupAttempts), forceFullFrame, source);
      } catch (error) {
        runtimeStats.failedRequests++;
        if(!isTransientCaptureAcquireError(error))throw new Error("capture_frame_request_failed");
        startupFailure = true;
        startupAttempts++;
        const retryWaitMs=startupCaptureRetryWaitMs(performance.now()-requestStartedAt);
        if (!stopped && retryWaitMs>0 && performance.now() < firstDeadline) {
          await new Promise<void>(resolve => setTimeout(resolve, retryWaitMs));
        }
        continue;
      }
      startupAttempts++;
      let submitted=false;
      try {
        submitted=render(raw);
      } catch (error) {
        if(!shouldResyncCaptureFrame(error)||!resyncBudget.consumeAttempt())throw error;
        runtimeStats.failedRequests++;
        forceFullFrame=true;
        const retryWaitMs=startupCaptureRetryWaitMs(performance.now()-requestStartedAt);
        if (!stopped && retryWaitMs>0 && performance.now() < firstDeadline)
          await new Promise<void>(resolve=>setTimeout(resolve,retryWaitMs));
        continue;
      }
      const retryWaitMs=startupCaptureRetryWaitMs(performance.now()-requestStartedAt);
      if(!submitted&&!width&&!stopped&&retryWaitMs>0&&performance.now()<firstDeadline)
        await new Promise<void>(resolve=>setTimeout(resolve,retryWaitMs));
    }
    if (stopped || !width) throw new Error(startupFailure ? "capture_frame_request_failed" : "desktop produced no frame");
    stream = canvas.captureStream(0);
    const video = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
    if (!video || typeof video.requestFrame !== "function") throw new Error("canvas frame capture unavailable");
    // Paint once with the capture track attached, including on an idle desktop.
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    video.requestFrame();
    // Startup baseline and decoder negotiation are excluded from steady-state request windows.
    timingWindowStarted = performance.now();
    resetRuntimeStats();
    gpuTimingActive = true;
    let lastPull = performance.now();
    let nextPullAt = lastPull;
    let transientRequestFailures = 0;
    const schedulePull = () => {
      timer = setTimeout(() => {
        timer = undefined;
        void poll();
      }, Math.max(0, nextPullAt - performance.now()));
    };
    const poll = async () => {
      if (stopped) return;
      lastPull = performance.now();
      let requestFailed = false;
      let retryableRequestFailure = false;
      let emptyResponse = false;
      try {
        const replyStarted = performance.now();
        runtimeStats.requests++;
        let raw: ArrayBuffer;
        try { raw = await nextCaptureFrame(token, captureAcquireTimeoutMs(fps, true), forceFullFrame, source); transientRequestFailures = 0; }
        catch (error) {
          requestFailed = true;
          retryableRequestFailure = isTransientCaptureAcquireError(error);
          runtimeStats.failedRequests++;
          throw new Error("capture_frame_request_failed");
        }
        emptyResponse = raw.byteLength === 0;
        const replyMs = performance.now() - replyStarted;
        const renderStarted = performance.now();
        const submitted = render(raw, () => video.requestFrame());
        if (submitted) {
          captureTiming.add(replyMs, performance.now() - renderStarted);
        }
        if (runtimeStats.requests >= 30) reportTimings();
      } catch (error) {
        if (!requestFailed && shouldResyncCaptureFrame(error) && resyncBudget.consumeAttempt()) {
          runtimeStats.failedRequests++;
          forceFullFrame = true;
          nextPullAt = nextCapturePollAt(lastPull, performance.now(), fps);
          if (!stopped) schedulePull();
          return;
        }
        if (requestFailed && retryableRequestFailure && transientRequestFailures < STEADY_CAPTURE_RETRY_ATTEMPTS) {
          transientRequestFailures++;
          nextPullAt = performance.now() + STEADY_CAPTURE_RETRY_DELAY_MS;
          if (!stopped) schedulePull();
          return;
        }
        if (!requestFailed) runtimeStats.failedRequests++;
        reportTimings();
        if (!stopped) { stop(); onFailure(); }
        return;
      }
      nextPullAt = nextCapturePollAtAfterEmpty(lastPull, performance.now(), fps, emptyResponse);
      if (!stopped) schedulePull();
    };
    schedulePull();
    return { stream, stop, setFrameRate: value => {
      if (stopped || !Number.isFinite(value) || value < 1 || value > MAX_CAPTURE_FPS || value === requestedFps) return;
      requestedFps = value;
      fps = framePacing.limit(requestedFps);
      if (timer !== undefined) {
        clearTimeout(timer);
        nextPullAt = lastPull + captureFrameIntervalMs(fps);
        schedulePull();
      }
    } };
  } catch (error) { stop(); throw error; }
}
