import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const componentSource = readFileSync(new URL("./RemoteDisplayWall.tsx", import.meta.url), "utf8");
const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const layoutSource = readFileSync(new URL("./remoteDisplayWall.css", import.meta.url), "utf8");
const metricsSource = readFileSync(new URL("./localPlaybackMetrics.ts", import.meta.url), "utf8");
const playbackEffectStart = componentSource.indexOf("const playWhenVisible = () => {");
const playbackEffectEnd = componentSource.indexOf("\n  }, [", playbackEffectStart);
const playbackEffect = playbackEffectStart >= 0 && playbackEffectEnd > playbackEffectStart
  ? componentSource.slice(playbackEffectStart, playbackEffectEnd)
  : "";

test("accepts slot, stream, and optional state as wall input", () => {
  for (const contract of [
    "export type RemoteDisplayWallItem = {",
    "slotId: string;",
    "stream: MediaStream | null;",
    "state?: string;",
    "hostMaxFramerate?: number;",
    "displays: readonly RemoteDisplayWallItem[];",
  ]) assert.ok(componentSource.includes(contract), `missing contract: ${contract}`);
});

test("shows the configured live-stream cap and reports omitted overflow with fixed text", () => {
  for (const contract of [
    "const MAX_VISIBLE_DISPLAYS = MAX_SHARED_DISPLAY_STREAMS;",
    "liveDisplays.slice(0, MAX_VISIBLE_DISPLAYS)",
    "liveDisplays.length > MAX_VISIBLE_DISPLAYS",
    "const OMITTED_DISPLAY_STATUS = \"最多同时显示两块副屏；其余副屏已省略。\";",
    "{hasOmittedDisplays &&",
  ]) assert.ok(componentSource.includes(contract), `missing overflow behavior: ${contract}`);
});

test("drops ended or invalid streams and clears playback attachment", () => {
  for (const contract of [
    "display.state.trim().toLowerCase() === \"ended\"",
    "stream.active === false",
    "stream.getVideoTracks().some(track => track.readyState === \"live\")",
    "track.addEventListener(\"ended\", markEnded)",
    "stream.addEventListener(\"inactive\", markEnded)",
    "video.srcObject = display.stream",
    "video.srcObject = null",
  ]) assert.ok(componentSource.includes(contract), `missing stream lifecycle behavior: ${contract}`);
});

test("renders stable labels without exposing internal slot IDs", () => {
  assert.ok(componentSource.includes("aria-label={`${display.label}，只读副屏`}"));
  assert.ok(componentSource.includes("<figcaption>{display.label}"));
  assert.ok(componentSource.includes("labelRegistry.labelFor(display.slotId)"));
  assert.ok(componentSource.includes("normalizeSharedDisplayDimensions(display.displayDimensions)"));
  assert.ok(componentSource.includes(" · ${displayDimensions.width} × ${displayDimensions.height}"));
  assert.ok(componentSource.includes(" · ${displayDimensions.width} × ${displayDimensions.height}"));
  assert.ok(appSource.includes("displayDimensions:display.displayDimensions"));
  assert.equal(componentSource.includes("{display.label}（{display.slotId}）"), false);
  assert.ok(componentSource.includes("new RemoteDisplayLabelRegistry(), [displayEnded]"));
  assert.match(appSource, /remoteDisplayStreams\.map\(display=>\(\{slotId:display\.slotId,stream:display\.stream,/);
  assert.doesNotMatch(appSource, /label:`副屏 \${index\+1}`/);
  assert.ok(componentSource.includes("controls={false} tabIndex={-1}"));
  const videoStart=componentSource.indexOf("<video");
  const videoEnd=componentSource.indexOf(" />",videoStart);
  assert.ok(videoStart>=0&&videoEnd>videoStart);
  const videoElement=componentSource.slice(videoStart,videoEnd);
  for (const interaction of ["onClick=", "onKeyDown=", "onPointerDown="]) {
    assert.equal(videoElement.includes(interaction), false, `unexpected video interaction: ${interaction}`);
  }
  assert.equal(componentSource.includes("dangerouslySetInnerHTML"),false);
});

test("announces playback rejection and exposes an accessible manual playback action", () => {
  const playbackRejection = /void video\.play\(\)\.then\(\(\) => \{[\s\S]*?setPlaybackBlocked\(false\);[\s\S]*?\}\)\.catch\(\(\) => \{[\s\S]*?setPlaybackBlocked\(true\);[\s\S]*?\}\);/.test(componentSource);
  const accessibleFallback = [
    '<p role="status" aria-live="polite">副屏视频当前无法播放。</p>',
    '<button type="button" className="secondary-action" disabled={playbackResuming} onClick={retryPlayback}>手动播放副屏画面</button>',
  ].every(contract => componentSource.includes(contract));
  assert.ok(playbackRejection && accessibleFallback, "playback rejection must expose a live status and an accessible manual retry");
});

test("manual playback retry calls only video.play and is wired to the fallback button", () => {
  const retryStart = componentSource.indexOf("const retryPlayback = () => {");
  const retryEnd = componentSource.indexOf("\n  };", retryStart);
  const retryHandler = retryStart >= 0 && retryEnd > retryStart
    ? componentSource.slice(retryStart, retryEnd + 5).replace(/\s+/g, " " ).trim()
    : "";
  assert.ok(retryHandler.includes("video.play()"));
  assert.ok(retryHandler.includes("attempt !== playbackAttemptRef.current"));
  assert.ok(retryHandler.includes("video.pause()"));
  assert.equal(/peer|sendInput|connect/i.test(retryHandler), false);
  assert.equal(componentSource.includes("onClick={retryPlayback}"), true);
});

test("clears the playback-blocked status when the video starts playing", () => {
  assert.ok(componentSource.includes("onPlaying={() => setPlaybackBlocked(false)}"));
});

test("secondary-display refresh is manual, slot-scoped, and reports observed evidence only",()=>{
  assert.ok(componentSource.includes("画面卡住？手动请求刷新副屏"));
  assert.ok(componentSource.includes("onRequestKeyFrame?.(display.slotId)===true"));
  assert.ok(componentSource.includes("观察到副屏新帧；请确认画面是否恢复。"));
  assert.ok(componentSource.includes("未检测到新帧；稍后可手动重试"));
  assert.ok(componentSource.includes("当前 WebView 无法确认新帧"));
  assert.ok(componentSource.includes("addtrack"));
  assert.ok(componentSource.includes("removetrack"));
  assert.ok(componentSource.includes("isCurrentLiveDisplayTrack(display.stream, requestedTrack)"));
  assert.ok(componentSource.includes("safeVideoFrameCount(() => video.getVideoPlaybackQuality().totalVideoFrames)"));
  assert.ok(componentSource.indexOf("const accepted=onRequestKeyFrame?.(display.slotId)===true") < componentSource.indexOf("baselineFrames = safeVideoFrameCount"),"the recovery baseline is captured after the explicit keyframe request is accepted");
  assert.ok(componentSource.includes("video.cancelVideoFrameCallback(keyFrameFrameCallbackRef.current)"));
  assert.match(componentSource, /requestVideoFrameCallback\([\s\S]{0,160}finish\(true\)/);
  assert.ok(appSource.includes("requestSharedDisplayKeyFrame(slotId)"));
  assert.equal(componentSource.includes("onRequestKeyFrame(display.slotId)"),false,"a keyframe is not requested without an explicit button action");
});

test("keeps a polite manual re-share status after the final secondary stream ends", () => {
  assert.ok(componentSource.includes("displayEnded || streamEnded"));
  assert.ok(componentSource.includes("副屏共享已结束。请主机重新选择副屏并手动重新共享后再观看。"));
  assert.ok(componentSource.includes("<p role=\"status\" aria-live=\"polite\">{displayEnded || streamEnded"));
  assert.ok(appSource.includes("remoteDisplayStreams.length>0||remoteDisplayStatus===\"ended\""));
  assert.ok(appSource.includes("displayEnded={remoteDisplayStatus===\"ended\"}"));
});

test("clears stale end status on a new share and resets it when the session ends", () => {
  assert.ok(componentSource.includes("setStreamEnded(false)"));
  assert.ok(appSource.includes("setRemoteDisplayStatus(\"idle\")"));
});

test("registers a visibilitychange listener for secondary playback", () => {
  assert.ok(playbackEffect.includes("document.addEventListener(\"visibilitychange\", onVisibilityChange);"));
});

test("pauses muted secondary playback while the document is hidden", () => {
  assert.ok(componentSource.includes("<video ref={videoRef} autoPlay muted playsInline"));
  assert.match(
    playbackEffect,
    /const onVisibilityChange = \(\) => \{[\s\S]*?document\.visibilityState === \"hidden\"[\s\S]*?video\.pause\(\)[\s\S]*?clearKeyFrameRecoveryObservation\(true\)[\s\S]*?return;[\s\S]*?playWhenVisible\(\);/,
  );
});

test("attempts local playback when the document becomes visible", () => {
  assert.match(
    playbackEffect,
    /const playWhenVisible = \(\) => \{[\s\S]*?if \(document\.visibilityState === \"hidden\" \|\| manuallyPausedRef\.current\) \{[\s\S]*?return;\s*\}\s*void video\.play\(\)/,
  );
});

test("removes the visibilitychange listener when playback effect cleans up", () => {
  assert.match(playbackEffect, /return \(\) => \{[\s\S]*?document\.removeEventListener\(\"visibilitychange\", onVisibilityChange\);/);
});

test("keeps hidden-view playback local without signaling or input side effects", () => {
  assert.doesNotMatch(playbackEffect, /\b(?:signal|signaling|input|send|socket|dataChannel|peerConnection)\b/i);
});

test("pauses secondary video while hidden and resumes local playback when visible", () => {
  assert.ok(componentSource.includes("document.addEventListener(\"visibilitychange\", onVisibilityChange)"));
  assert.ok(componentSource.includes("if (document.visibilityState === \"hidden\") {"));
  assert.ok(componentSource.includes("video.pause();"));
  assert.ok(componentSource.includes("playWhenVisible();"));
  assert.ok(componentSource.includes("document.removeEventListener(\"visibilitychange\", onVisibilityChange)"));
  assert.ok(componentSource.includes("video.srcObject = null;"));
  assert.equal(componentSource.includes("track.stop()"), false);
});

test("ignores stale playback promises after visibility or stream changes", () => {
  assert.ok(componentSource.includes("attempt === playbackAttemptRef.current && videoRef.current === video"));
  assert.ok(componentSource.includes("clearResumeFrameObservation();"));
  assert.ok(componentSource.includes("isCurrentLiveDisplayTrack(display.stream, requestedTrack)"));
  assert.ok(componentSource.includes("attempt !== playbackAttemptRef.current"));
});

test("offers explicit local fullscreen enter and exit actions without controlling the peer", () => {
  assert.ok(componentSource.includes("onClick={toggleLocalFullscreen}"));
  assert.ok(componentSource.includes("aria-pressed={localFullscreenActive}"));
  assert.ok(componentSource.includes("aria-busy={fullscreenPending}"));
  assert.ok(componentSource.includes("disabled={fullscreenPending || (Boolean(document.fullscreenElement) && !localFullscreenActive)}"));
  assert.ok(componentSource.includes("if (!figure || fullscreenPendingRef.current) return;"));
  assert.ok(componentSource.includes("fullscreenPendingRef.current = false;"));
  assert.ok(componentSource.includes("figure.requestFullscreen()"));
  assert.ok(componentSource.includes("document.exitFullscreen()"));
  assert.ok(componentSource.includes("document.addEventListener(\"fullscreenchange\", updateFullscreenState)"));
  assert.ok(componentSource.includes("document.removeEventListener(\"fullscreenchange\", updateFullscreenState)"));
  assert.ok(componentSource.includes("退出本地全屏"));
  assert.ok(componentSource.includes("正在切换全屏…"));
  const fullscreenStart = componentSource.indexOf("const toggleLocalFullscreen = () => {");
  const fullscreenEnd = componentSource.indexOf("\n  };", fullscreenStart);
  const fullscreenHandler = componentSource.slice(fullscreenStart, fullscreenEnd);
  assert.equal(/peer|sendInput|connect/i.test(fullscreenHandler), false);
});

test("lays out secondary displays in an adaptive grid with contained fullscreen video", () => {
  assert.ok(componentSource.includes('className="remote-display-wall"'));
  assert.ok(componentSource.includes('className="remote-display-tile"'));
  assert.match(layoutSource, /grid-template-columns:\s*repeat\(auto-fit/);
  assert.match(layoutSource, /min\(100%, 420px\)/);
  assert.match(layoutSource, /\.remote-display-tile:fullscreen video/);
  assert.match(layoutSource, /object-fit:\s*contain/);
});

test("shows local WebView frame-drop observations without labeling them network loss", () => {
  assert.ok(componentSource.includes("video.getVideoPlaybackQuality()"));
  assert.ok(componentSource.includes("localPlaybackFrameRate(quality.totalVideoFrames, previousTotalFrames, sampledAt - previousSampleAt)"));
  assert.ok(componentSource.includes("onReportPresentationRate?.(display.slotId,display.stream.id,fps,undefined,droppedFramePercent)"));
  assert.ok(componentSource.includes("onResetPresentationRate?.(display.slotId, display.stream.id)"));
  assert.ok(appSource.includes("reportSharedDisplayPresentation(slotId,streamId,fps,visible,droppedFramePercent)"));
  assert.ok(appSource.includes("clearSharedDisplayPresentation(slotId,streamId)"));
  assert.ok(componentSource.includes("resetRateBaseline();"));
  assert.ok(componentSource.includes("window.setInterval(sample, 2_000)"));
  assert.ok(componentSource.includes("let samplingTimer: number | undefined;"));
  assert.ok(componentSource.includes("samplingTimer !== undefined || document.visibilityState ==="));
  assert.ok(componentSource.includes("samplingTimer = window.setInterval(sample, 2_000);"));
  assert.ok(componentSource.includes("if (samplingTimer !== undefined) window.clearInterval(samplingTimer);"));
  assert.ok(componentSource.includes('if (document.visibilityState === "visible") startSampling();'));
  assert.ok(componentSource.includes("else stopSampling();"));
  assert.ok(componentSource.includes("仅本机 WebView 统计，不代表网络丢包"));
  assert.ok(componentSource.includes("aria-live=\"off\""));
  assert.ok(metricsSource.includes("dropped / total"));
});

test("shows a fixed host-applied cap separately from local presentation FPS",()=>{
  assert.ok(componentSource.includes("主机已应用发送上限："));
  assert.ok(componentSource.includes("主机应用发送上限：等待确认"));
  assert.ok(componentSource.includes("className=\"remote-display-host-limit\" aria-live=\"off\""));
  assert.ok(componentSource.includes("仅本机 WebView 统计，不代表网络丢包"));
  assert.ok(appSource.includes("hostMaxFramerate:display.hostMaxFramerate"));
});

test("shows the host-applied secondary bitrate budget separately from local presentation FPS",()=>{
  assert.ok(componentSource.includes("主机已应用码率预算："));
  assert.ok(componentSource.includes("hostMaxBitrateKbps?: number;"));
  assert.ok(componentSource.includes("hostBitrateStatus(display.hostMaxBitrateKbps)"));
  assert.ok(appSource.includes("hostMaxBitrateKbps:display.hostMaxBitrateKbps"));
});

test("secondary playback can be paused locally and asks the host to reduce only that display",()=>{
  assert.ok(componentSource.includes("暂停本机副屏播放"));
  assert.ok(componentSource.includes("继续本机副屏播放"));
  assert.ok(componentSource.includes("playbackBlocked && !manuallyPaused"), "manual resume failure leaves only the single continue action");
  assert.ok(componentSource.includes("onReportPresentationRate?.(display.slotId, display.stream.id, 0, false)"));
  assert.ok(componentSource.includes("presentationRateReporterRef.current?.(display.slotId, display.stream.id, 5, true, 0)"));
  assert.ok(componentSource.includes("localPlaybackDroppedFramePercent("));
  assert.ok(componentSource.includes("onReportPresentationRate?.(display.slotId,display.stream.id,fps,undefined,droppedFramePercent)"));
  assert.equal(componentSource.includes("display.stream.id, 30, true"), false, "manual resume does not overstate presentation FPS");
  assert.ok(componentSource.includes("requestVideoFrameCallback((_now, metadata) =>"));
  assert.ok(componentSource.includes("hasFreshSecondaryDisplayFrame(resumeFrameBaselineRef.current, presentedFrames"));
  assert.ok(componentSource.includes("confirmResumeAfterFrame(attempt)"));
  assert.ok(componentSource.includes("SECONDARY_DISPLAY_RESUME_FRAME_TIMEOUT_MS = 5_000"));
  assert.ok(componentSource.includes("恢复等待超时，尚未观察到副屏新帧"));
  assert.ok(componentSource.includes("if (!viewportVisibleRef.current) {"));
  assert.ok(componentSource.includes("返回可见区域后可手动继续"));
  assert.ok(componentSource.includes("播放请求已接受，等待副屏新帧；发送端仍维持低负载。"));
  assert.ok(componentSource.includes("if (manuallyPausedRef.current) {"));
  assert.ok(componentSource.includes("manuallyPausedRef.current"));
  assert.ok(appSource.includes("reportSharedDisplayPresentation(slotId,streamId,fps,visible,droppedFramePercent)"));
  const pauseStart=componentSource.indexOf("const pauseLocalPlayback = () => {");
  const pauseEnd=componentSource.indexOf("\n  };",pauseStart);
  const pauseHandler=componentSource.slice(pauseStart,pauseEnd);
  assert.equal(/getTracks\(\)\.forEach\(track => track.stop\(\)\)/.test(pauseHandler),false,"pausing a tile cannot stop the remote share or session");
});
