import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MAX_SHARED_DISPLAY_STREAMS } from "./sharedDisplayLimits.ts";
import { MAX_CAPTURE_FPS } from "./framePacing.ts";
import { localPlaybackDroppedFramePercent, localPlaybackFrameRate, localPlaybackSummary } from "./localPlaybackMetrics.ts";
import { isCurrentLiveDisplayTrack, safeVideoFrameCount } from "./secondaryDisplayRecovery.ts";
import { RemoteDisplayLabelRegistry } from "./remoteDisplayLabels.ts";
import { normalizeSharedDisplayDimensions } from "./sharedDisplayDimensions.ts";
import type { SharedDisplayDimensions } from "./sharedDisplayDimensions.ts";
import { hasFreshSecondaryDisplayFrame, isSecondaryDisplayViewportVisible, SECONDARY_DISPLAY_VIEWPORT_THRESHOLD } from "./secondaryDisplayViewport.ts";
import "./remoteDisplayWall.css";

const SECONDARY_DISPLAY_RESUME_FRAME_TIMEOUT_MS = 5_000;

function hostFrameRateStatus(value:unknown):string {
  if(typeof value!=="number"||!Number.isFinite(value)||value<1||value>MAX_CAPTURE_FPS)return "主机应用发送上限：等待确认";
  return `主机已应用发送上限：${value.toFixed(1)} FPS`;
}

function hostBitrateStatus(value:unknown):string {
  if(typeof value!=="number"||!Number.isFinite(value)||value<1||value>2_000)return "主机应用码率预算：等待确认";
  return "主机已应用码率预算：" + Math.round(value) + " kbps";
}

export type RemoteDisplayWallItem = {
  slotId: string;
  stream: MediaStream | null;
  displayDimensions?: SharedDisplayDimensions;
  state?: string;
  hostMaxFramerate?: number;
  hostMaxBitrateKbps?: number;
};

export type RemoteDisplayWallProps = {
  displays: readonly RemoteDisplayWallItem[];
  displayEnded?: boolean;
  onRequestKeyFrame?: (slotId: string) => boolean;
  onReportPresentationRate?: (slotId: string, streamId: string, fps: number, visible?: boolean, droppedFramePercent?: number) => void;
  onResetPresentationRate?: (slotId: string, streamId: string) => void;
};

type LiveRemoteDisplayWallItem = RemoteDisplayWallItem & {
  stream: MediaStream;
};

type LabeledRemoteDisplayWallItem = LiveRemoteDisplayWallItem & {
  label: string;
};

const MAX_VISIBLE_DISPLAYS = MAX_SHARED_DISPLAY_STREAMS;
const OMITTED_DISPLAY_STATUS = "最多同时显示两块副屏；其余副屏已省略。";

function isLiveDisplay(display: RemoteDisplayWallItem): display is LiveRemoteDisplayWallItem {
  if (typeof display.slotId !== "string") return false;
  if (typeof display.state === "string" && display.state.trim().toLowerCase() === "ended") return false;

  const stream = display.stream;
  if (!stream || typeof stream.getVideoTracks !== "function" || stream.active === false) return false;

  try {
    return stream.getVideoTracks().some(track => track.readyState === "live");
  } catch {
    return false;
  }
}

type RemoteDisplayTileProps = {
  display: LabeledRemoteDisplayWallItem;
  onStreamEnded: (stream: MediaStream) => void;
  onRequestKeyFrame?: (slotId: string) => boolean;
  onReportPresentationRate?: (slotId: string, streamId: string, fps: number, visible?: boolean, droppedFramePercent?: number) => void;
  onResetPresentationRate?: (slotId: string, streamId: string) => void;
};

function RemoteDisplayTile({ display, onStreamEnded, onRequestKeyFrame, onReportPresentationRate, onResetPresentationRate }: RemoteDisplayTileProps) {
  const figureRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const playbackAttemptRef = useRef(0);
  const playbackPendingRef = useRef(false);
  const manuallyPausedRef = useRef(false);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const [manuallyPaused, setManuallyPaused] = useState(false);
  const [playbackResuming, setPlaybackResuming] = useState(false);
  const [resumeAwaitingFrame, setResumeAwaitingFrame] = useState(false);
  const [resumeFrameTimedOut, setResumeFrameTimedOut] = useState(false);
  const [viewportPlaybackDeferred, setViewportPlaybackDeferred] = useState(false);
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const [localFullscreenActive, setLocalFullscreenActive] = useState(false);
  const [fullscreenPending, setFullscreenPending] = useState(false);
  const fullscreenPendingRef = useRef(false);
  const [localMetrics, setLocalMetrics] = useState("本地呈现统计不可用。");
  const [keyFrameRequestNotice, setKeyFrameRequestNotice] = useState<string | null>(null);
  const keyFrameRecoveryAttemptRef = useRef(0);
  const keyFrameRecoveryTimerRef = useRef<number | undefined>(undefined);
  const keyFrameRecoveryPollRef = useRef<number | undefined>(undefined);
  const keyFrameFrameCallbackRef = useRef<number | undefined>(undefined);
  const resumeAwaitingFrameRef = useRef(false);
  const resumeFrameBaselineRef = useRef<number | undefined>(undefined);
  const resumeMediaTimeBaselineRef = useRef<number | undefined>(undefined);
  const resumeFrameTrackRef = useRef<MediaStreamTrack | undefined>(undefined);
  const resumeFrameReasonRef = useRef<"manual" | "viewport" | undefined>(undefined);
  const resumeFrameCallbackRef = useRef<number | undefined>(undefined);
  const resumeFrameTimeoutRef = useRef<number | undefined>(undefined);
  const viewportVisibleRef = useRef(true);
  const viewportResumePendingRef = useRef(false);
  const presentationRateReporterRef = useRef(onReportPresentationRate);
  presentationRateReporterRef.current = onReportPresentationRate;

  const clearKeyFrameRecoveryObservation = useCallback((clearNotice: boolean) => {
    keyFrameRecoveryAttemptRef.current++;
    if (keyFrameRecoveryTimerRef.current !== undefined) window.clearTimeout(keyFrameRecoveryTimerRef.current);
    if (keyFrameRecoveryPollRef.current !== undefined) window.clearInterval(keyFrameRecoveryPollRef.current);
    const video = videoRef.current;
    if (video && keyFrameFrameCallbackRef.current !== undefined && typeof video.cancelVideoFrameCallback === "function") {
      video.cancelVideoFrameCallback(keyFrameFrameCallbackRef.current);
    }
    keyFrameRecoveryTimerRef.current = undefined;
    keyFrameRecoveryPollRef.current = undefined;
    keyFrameFrameCallbackRef.current = undefined;
    if (clearNotice) setKeyFrameRequestNotice(null);
  }, []);

  const clearResumeFrameObservation = useCallback((updateState = true) => {
    const video = videoRef.current;
    if (resumeFrameTimeoutRef.current !== undefined) window.clearTimeout(resumeFrameTimeoutRef.current);
    if (video && resumeFrameCallbackRef.current !== undefined && typeof video.cancelVideoFrameCallback === "function") {
      try { video.cancelVideoFrameCallback(resumeFrameCallbackRef.current); } catch {}
    }
    resumeFrameCallbackRef.current = undefined;
    resumeFrameTimeoutRef.current = undefined;
    resumeFrameBaselineRef.current = undefined;
    resumeMediaTimeBaselineRef.current = undefined;
    resumeFrameTrackRef.current = undefined;
    resumeFrameReasonRef.current = undefined;
    resumeAwaitingFrameRef.current = false;
    if (updateState) {
      setResumeAwaitingFrame(false);
      setResumeFrameTimedOut(false);
    }
  }, []);

  const confirmResumeAfterFrame = useCallback((attempt: number) => {
    const video = videoRef.current;
    const requestedTrack = resumeFrameTrackRef.current;
    const reason = resumeFrameReasonRef.current;
    if (attempt !== playbackAttemptRef.current || !video ||
        document.visibilityState === "hidden" || !viewportVisibleRef.current || !reason || !resumeAwaitingFrameRef.current ||
        reason === "manual" && !manuallyPausedRef.current || reason === "viewport" && (manuallyPausedRef.current || !viewportVisibleRef.current)) return false;
    if (!requestedTrack || !isCurrentLiveDisplayTrack(display.stream, requestedTrack)) {
      clearResumeFrameObservation();
      return false;
    }
    clearResumeFrameObservation();
    viewportResumePendingRef.current = false;
    if (reason === "manual") {
      manuallyPausedRef.current = false;
      setManuallyPaused(false);
    }
    setPlaybackBlocked(false);
    presentationRateReporterRef.current?.(display.slotId, display.stream.id, 5, true, 0);
    return true;
  }, [clearResumeFrameObservation, display.slotId, display.stream]);

  const beginResumeFrameObservation = useCallback((reason: "manual" | "viewport", attempt: number) => {
    const video = videoRef.current;
    if (!video || attempt !== playbackAttemptRef.current || document.visibilityState === "hidden") return false;
    let requestedTrack: MediaStreamTrack | undefined;
    try { requestedTrack = display.stream.getVideoTracks().find(track => track.readyState === "live"); } catch {}
    if (!requestedTrack) return false;
    resumeFrameReasonRef.current = reason;
    resumeFrameTrackRef.current = requestedTrack;
    resumeFrameBaselineRef.current = typeof video.getVideoPlaybackQuality === "function"
      ? safeVideoFrameCount(() => video.getVideoPlaybackQuality().totalVideoFrames)
      : undefined;
    resumeMediaTimeBaselineRef.current = Number.isFinite(video.currentTime) ? video.currentTime : undefined;
    resumeAwaitingFrameRef.current = true;
    setResumeAwaitingFrame(true);
    setResumeFrameTimedOut(false);
    resumeFrameTimeoutRef.current = window.setTimeout(() => {
      resumeFrameTimeoutRef.current = undefined;
      if (attempt !== playbackAttemptRef.current || !resumeAwaitingFrameRef.current) return;
      clearResumeFrameObservation();
      setResumeFrameTimedOut(true);
      setPlaybackBlocked(true);
    }, SECONDARY_DISPLAY_RESUME_FRAME_TIMEOUT_MS);
    if (typeof video.requestVideoFrameCallback === "function") {
      const observeNextFrame = () => {
        try {
          resumeFrameCallbackRef.current = video.requestVideoFrameCallback((_now, metadata) => {
            resumeFrameCallbackRef.current = undefined;
            if (attempt !== playbackAttemptRef.current || !resumeAwaitingFrameRef.current) return;
            const presentedFrames = safeVideoFrameCount(() => metadata.presentedFrames);
            const mediaTime = Number.isFinite(metadata.mediaTime) ? metadata.mediaTime : undefined;
            if (hasFreshSecondaryDisplayFrame(resumeFrameBaselineRef.current, presentedFrames, resumeMediaTimeBaselineRef.current, mediaTime)) {
              confirmResumeAfterFrame(attempt);
              return;
            }
            observeNextFrame();
          });
        } catch {}
      };
      observeNextFrame();
    }
    return true;
  }, [clearResumeFrameObservation, confirmResumeAfterFrame, display.stream]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let active = true;
    clearKeyFrameRecoveryObservation(true);
    const playWhenVisible = () => {
      const attempt = ++playbackAttemptRef.current;
      if (!viewportVisibleRef.current) {
        video.pause();
        return;
      }
      if (document.visibilityState === "hidden" || manuallyPausedRef.current) {
        video.pause();
        return;
      }
      void video.play().then(() => {
        if (active && attempt === playbackAttemptRef.current && videoRef.current === video) {
          setPlaybackBlocked(false);
          if (viewportResumePendingRef.current && !manuallyPausedRef.current) beginResumeFrameObservation("viewport", attempt);
        }
      }).catch(() => {
        if (active && attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(true);
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        playbackAttemptRef.current++;
        playbackPendingRef.current = false;
        setPlaybackResuming(false);
        clearResumeFrameObservation();
        video.pause();
        clearKeyFrameRecoveryObservation(true);
        return;
      }
      playWhenVisible();
    };
    const onStreamTracksChanged = () => {
      const attempt = ++playbackAttemptRef.current;
      playbackPendingRef.current = false;
      setPlaybackResuming(false);
      clearResumeFrameObservation();
      clearKeyFrameRecoveryObservation(true);
      if (viewportResumePendingRef.current && viewportVisibleRef.current && document.visibilityState !== "hidden" && !manuallyPausedRef.current) {
        void video.play().then(() => {
          if (attempt !== playbackAttemptRef.current || videoRef.current !== video || document.visibilityState === "hidden" ||
              !viewportVisibleRef.current || manuallyPausedRef.current) {
            video.pause();
            return;
          }
          setPlaybackBlocked(false);
          beginResumeFrameObservation("viewport", attempt);
        }).catch(() => {
          if (attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(true);
        });
      }
    };
    setPlaybackBlocked(false);
    video.srcObject = display.stream;
    document.addEventListener("visibilitychange", onVisibilityChange);
    display.stream.addEventListener("addtrack", onStreamTracksChanged);
    display.stream.addEventListener("removetrack", onStreamTracksChanged);
    playWhenVisible();
    return () => {
      active = false;
      clearResumeFrameObservation(false);
      clearKeyFrameRecoveryObservation(false);
      playbackAttemptRef.current++;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      display.stream.removeEventListener("addtrack", onStreamTracksChanged);
      display.stream.removeEventListener("removetrack", onStreamTracksChanged);
      video.pause();
      if (video.srcObject === display.stream) video.srcObject = null;
    };
  }, [beginResumeFrameObservation, clearKeyFrameRecoveryObservation, clearResumeFrameObservation, display.stream]);

  useEffect(() => {
    const figure = figureRef.current;
    const video = videoRef.current;
    if (!figure || !video || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(entries => {
      const entry = entries.find(value => value.target === figure);
      if (!entry) return;
      const viewportVisible = isSecondaryDisplayViewportVisible(entry.isIntersecting, entry.intersectionRatio);
      if (viewportVisibleRef.current === viewportVisible) return;
      viewportVisibleRef.current = viewportVisible;
      const attempt = ++playbackAttemptRef.current;
      playbackPendingRef.current = false;
      setPlaybackResuming(false);
      clearResumeFrameObservation();
      if (!viewportVisible) {
        viewportResumePendingRef.current = true;
        setViewportPlaybackDeferred(true);
        video.pause();
        presentationRateReporterRef.current?.(display.slotId, display.stream.id, 0, false);
        return;
      }
      setViewportPlaybackDeferred(false);
      if (manuallyPausedRef.current || document.visibilityState === "hidden") return;
      void video.play().then(() => {
        if (attempt !== playbackAttemptRef.current || videoRef.current !== video || document.visibilityState === "hidden" ||
            !viewportVisibleRef.current || manuallyPausedRef.current) {
          video.pause();
          return;
        }
        setPlaybackBlocked(false);
        beginResumeFrameObservation("viewport", attempt);
      }).catch(() => {
        if (attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(true);
      });
    }, { threshold: SECONDARY_DISPLAY_VIEWPORT_THRESHOLD });
    observer.observe(figure);
    return () => observer.disconnect();
  }, [beginResumeFrameObservation, clearResumeFrameObservation, display.slotId, display.stream]);

  useEffect(() => {
    const stream = display.stream;
    const invalidateKeyFrameRecovery = () => clearKeyFrameRecoveryObservation(true);
    stream.addEventListener("addtrack", invalidateKeyFrameRecovery);
    stream.addEventListener("removetrack", invalidateKeyFrameRecovery);
    return () => {
      stream.removeEventListener("addtrack", invalidateKeyFrameRecovery);
      stream.removeEventListener("removetrack", invalidateKeyFrameRecovery);
    };
  }, [clearKeyFrameRecoveryObservation, display.stream]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let previousTotalFrames: number | undefined;
    let previousDroppedFrames: number | undefined;
    let previousSampleAt: number | undefined;
    let samplingTimer: number | undefined;
    const resetRateBaseline = () => {
      previousTotalFrames = undefined;
      previousDroppedFrames = undefined;
      previousSampleAt = undefined;
    };
    const resetTrackPresentation = () => {
      resetRateBaseline();
      onResetPresentationRate?.(display.slotId, display.stream.id);
    };
    const sample = () => {
      if (document.visibilityState === "hidden") {
        resetRateBaseline();
        return;
      }
      if (!viewportVisibleRef.current) {
        resetRateBaseline();
        onReportPresentationRate?.(display.slotId, display.stream.id, 0, false);
        return;
      }
      if (resumeAwaitingFrameRef.current) {
        const presentedFrames = typeof video.getVideoPlaybackQuality === "function"
          ? safeVideoFrameCount(() => video.getVideoPlaybackQuality().totalVideoFrames)
          : undefined;
        const mediaTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;
        if (hasFreshSecondaryDisplayFrame(resumeFrameBaselineRef.current, presentedFrames, resumeMediaTimeBaselineRef.current, mediaTime)) {
          confirmResumeAfterFrame(playbackAttemptRef.current);
        }
      }
      if (resumeAwaitingFrameRef.current) {
        resetRateBaseline();
        onReportPresentationRate?.(display.slotId, display.stream.id, 0, false);
        return;
      }
      if (manuallyPausedRef.current) {
        resetRateBaseline();
        onReportPresentationRate?.(display.slotId, display.stream.id, 0, false);
        return;
      }
      if (typeof video.getVideoPlaybackQuality !== "function") {
        resetRateBaseline();
        return;
      }
      try {
        const quality = video.getVideoPlaybackQuality();
        const sampledAt = performance.now();
        const fps = previousTotalFrames !== undefined && previousSampleAt !== undefined
          ? localPlaybackFrameRate(quality.totalVideoFrames, previousTotalFrames, sampledAt - previousSampleAt)
          : undefined;
        const droppedFramePercent = previousTotalFrames !== undefined && previousDroppedFrames !== undefined
          ? localPlaybackDroppedFramePercent(quality.totalVideoFrames, previousTotalFrames,
            quality.droppedVideoFrames, previousDroppedFrames)
          : undefined;
        setLocalMetrics(localPlaybackSummary(quality.totalVideoFrames, quality.droppedVideoFrames, fps) ?? "本地呈现统计不可用。");
        if(fps!==undefined)onReportPresentationRate?.(display.slotId,display.stream.id,fps,undefined,droppedFramePercent);
        previousTotalFrames = quality.totalVideoFrames;
        previousDroppedFrames = quality.droppedVideoFrames;
        previousSampleAt = sampledAt;
      } catch {
        resetRateBaseline();
        setLocalMetrics("本地呈现统计不可用。");
      }
    };
    const startSampling = () => {
      if (samplingTimer !== undefined || document.visibilityState === "hidden") return;
      sample();
      samplingTimer = window.setInterval(sample, 2_000);
    };
    const stopSampling = () => {
      if (samplingTimer !== undefined) window.clearInterval(samplingTimer);
      samplingTimer = undefined;
      resetRateBaseline();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") startSampling();
      else stopSampling();
    };
    const onStreamTracksChanged = () => resetTrackPresentation();
    startSampling();
    document.addEventListener("visibilitychange", onVisibilityChange);
    display.stream.addEventListener("addtrack", onStreamTracksChanged);
    display.stream.addEventListener("removetrack", onStreamTracksChanged);
    return () => {
      stopSampling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      display.stream.removeEventListener("addtrack", onStreamTracksChanged);
      display.stream.removeEventListener("removetrack", onStreamTracksChanged);
      resetTrackPresentation();
    };
  }, [confirmResumeAfterFrame, display.stream]);

  const retryPlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    if (playbackPendingRef.current) return;
    if (!viewportVisibleRef.current) {
      setViewportPlaybackDeferred(true);
      return;
    }
    const attempt = ++playbackAttemptRef.current;
    clearResumeFrameObservation();
    if (document.visibilityState === "hidden") {
      video.pause();
      return;
    }
    const resumingManualPause = manuallyPausedRef.current;
    playbackPendingRef.current = resumingManualPause;
    if (resumingManualPause) setPlaybackResuming(true);
    void video.play().then(() => {
      if (attempt !== playbackAttemptRef.current || videoRef.current !== video || document.visibilityState === "hidden") {
        video.pause();
        return;
      }
      setPlaybackBlocked(false);
      if (resumingManualPause) {
        if (!beginResumeFrameObservation("manual", attempt)) setPlaybackBlocked(true);
      }
    }).catch(() => {
      if (attempt === playbackAttemptRef.current && videoRef.current === video) {
        clearResumeFrameObservation();
        setPlaybackBlocked(true);
      }
    }).finally(() => {
      if (attempt === playbackAttemptRef.current) {
        playbackPendingRef.current = false;
        setPlaybackResuming(false);
      }
    });
  };
  const pauseLocalPlayback = () => {
    const video = videoRef.current;
    if (!video || manuallyPausedRef.current) return;
    manuallyPausedRef.current = true;
    playbackAttemptRef.current++;
    clearResumeFrameObservation();
    playbackPendingRef.current = false;
    setPlaybackResuming(false);
    setManuallyPaused(true);
    setPlaybackBlocked(false);
    clearKeyFrameRecoveryObservation(true);
    video.pause();
    onReportPresentationRate?.(display.slotId, display.stream.id, 0, false);
  };
  const requestDisplayKeyFrame = () => {
    if (document.visibilityState === "hidden") {
      setKeyFrameRequestNotice("页面处于后台，未发送副屏刷新请求。回到页面后可手动重试。");
      return;
    }
    clearKeyFrameRecoveryObservation(false);
    const video = videoRef.current;
    let requestedTrack: MediaStreamTrack | undefined;
    let baselineFrames: number | undefined;
    try {
      requestedTrack = display.stream.getVideoTracks().find(track => track.readyState === "live");
    } catch {
      requestedTrack = undefined;
    }
    if (!video || !requestedTrack) {
      setKeyFrameRequestNotice("当前副屏轨道不可用，未发送刷新请求。");
      return;
    }
    const attempt=++keyFrameRecoveryAttemptRef.current;
    const accepted=onRequestKeyFrame?.(display.slotId)===true;
    if (!accepted) {
      if (attempt!==keyFrameRecoveryAttemptRef.current) return;
      setKeyFrameRequestNotice("请求未发送或暂不可用；副屏共享未改变，你可以稍后手动重试。");
      return;
    }
    if (attempt!==keyFrameRecoveryAttemptRef.current) return;
    if (typeof video.getVideoPlaybackQuality === "function") {
      baselineFrames = safeVideoFrameCount(() => video.getVideoPlaybackQuality().totalVideoFrames);
    }
    const finish=(recovered:boolean|null)=>{
      if (attempt!==keyFrameRecoveryAttemptRef.current) return;
      if (!isCurrentLiveDisplayTrack(display.stream, requestedTrack)) {
        clearKeyFrameRecoveryObservation(true);
        return;
      }
      clearKeyFrameRecoveryObservation(false);
      setKeyFrameRequestNotice(recovered===true
        ? "观察到副屏新帧；请确认画面是否恢复。"
        : recovered===false
          ? "请求已发送，但未检测到新帧；稍后可手动重试或检查连接。"
          : "请求已发送，但当前 WebView 无法确认新帧；可手动重试或检查连接。");
    };
    setKeyFrameRequestNotice("已请求刷新副屏，等待实际呈现的新帧…");
    let observingNewFrames=false;
    if (video && typeof video.requestVideoFrameCallback === "function") {
      try { keyFrameFrameCallbackRef.current=video.requestVideoFrameCallback(()=>{
        if (attempt!==keyFrameRecoveryAttemptRef.current) return;
        finish(true);
      }); observingNewFrames=true; }
      catch { keyFrameFrameCallbackRef.current=undefined; }
    }
    if (!observingNewFrames && video && baselineFrames !== undefined && typeof video.getVideoPlaybackQuality === "function") {
      keyFrameRecoveryPollRef.current=window.setInterval(()=>{
        if (attempt!==keyFrameRecoveryAttemptRef.current) return;
        try {
          if (video.getVideoPlaybackQuality().totalVideoFrames>baselineFrames!) finish(true);
        } catch { finish(null); }
      },250);
      observingNewFrames=true;
    }
    keyFrameRecoveryTimerRef.current=window.setTimeout(()=>{
      if (attempt!==keyFrameRecoveryAttemptRef.current) return;
      finish(observingNewFrames?false:null);
    },6_000);
  };

  const toggleLocalFullscreen = () => {
    const figure = figureRef.current;
    if (!figure || fullscreenPendingRef.current) return;
    const shouldEnter = document.fullscreenElement !== figure;
    if (shouldEnter && document.fullscreenElement) return;
    fullscreenPendingRef.current = true;
    setFullscreenPending(true);
    setFullscreenFailed(false);
    try {
      const operation = shouldEnter ? figure.requestFullscreen() : document.exitFullscreen();
      void operation.then(() => setFullscreenFailed(false)).catch(() => setFullscreenFailed(true)).finally(() => {
        fullscreenPendingRef.current = false;
        setFullscreenPending(false);
      });
    } catch {
      fullscreenPendingRef.current = false;
      setFullscreenPending(false);
      setFullscreenFailed(true);
    }
  };

  useEffect(() => {
    const stream = display.stream;
    const tracks = stream.getVideoTracks();
    const markEnded = () => onStreamEnded(stream);

    if (!stream.active || !tracks.some(track => track.readyState === "live")) {
      markEnded();
      return;
    }

    const liveTracks = tracks.filter(track => track.readyState === "live");
    for (const track of liveTracks) track.addEventListener("ended", markEnded);
    stream.addEventListener("inactive", markEnded);

    return () => {
      for (const track of liveTracks) track.removeEventListener("ended", markEnded);
      stream.removeEventListener("inactive", markEnded);
    };
  }, [display.stream, onStreamEnded]);

  useEffect(() => {
    const updateFullscreenState = () => setLocalFullscreenActive(document.fullscreenElement === figureRef.current);
    document.addEventListener("fullscreenchange", updateFullscreenState);
    updateFullscreenState();
    return () => document.removeEventListener("fullscreenchange", updateFullscreenState);
  }, []);

  return <figure ref={figureRef} className="remote-display-tile">
    <video ref={videoRef} autoPlay muted playsInline controls={false} tabIndex={-1} aria-label={`${display.label}，只读副屏`} onPlaying={() => setPlaybackBlocked(false)} />
    {playbackBlocked && <p role="status" aria-live="polite">副屏视频当前无法播放。</p>}
    {resumeFrameTimedOut && <p role="status" aria-live="polite">恢复等待超时，尚未观察到副屏新帧；可手动请求刷新或稍后重试。</p>}
    {viewportPlaybackDeferred && <p role="status" aria-live="polite">副屏当前位于视口外，本机播放已暂停；返回可见区域后可手动继续。</p>}
    {playbackBlocked && !manuallyPaused && <button type="button" className="secondary-action" disabled={playbackResuming} onClick={retryPlayback}>手动播放副屏画面</button>}
    <button type="button" className="secondary-action" disabled={playbackResuming} onClick={manuallyPaused ? retryPlayback : pauseLocalPlayback}>{manuallyPaused ? "继续本机副屏播放" : "暂停本机副屏播放"}</button>
    {resumeAwaitingFrame && <p role="status" aria-live="polite">播放请求已接受，等待副屏新帧；发送端仍维持低负载。</p>}
    {manuallyPaused && !resumeAwaitingFrame && <p role="status" aria-live="polite">本机已暂停此副屏；远端共享仍保持，主屏控制不变。</p>}
    {onRequestKeyFrame&&<button type="button" className="secondary-action" disabled={keyFrameRequestNotice?.startsWith("已请求刷新副屏")===true} onClick={requestDisplayKeyFrame}>画面卡住？手动请求刷新副屏</button>}
    {keyFrameRequestNotice&&<p role="status" aria-live="polite">{keyFrameRequestNotice}</p>}
    <p className="remote-display-host-limit" aria-live="off">{hostFrameRateStatus(display.hostMaxFramerate)} · {hostBitrateStatus(display.hostMaxBitrateKbps)}</p>
    <p className="remote-display-local-metrics" aria-live="off">{localMetrics}（仅本机 WebView 统计，不代表网络丢包）</p>
    <figcaption>{display.label}{display.state && <span> · {display.state}</span>} <button type="button" className="link-button" aria-pressed={localFullscreenActive} aria-busy={fullscreenPending} disabled={fullscreenPending || (Boolean(document.fullscreenElement) && !localFullscreenActive)} onClick={toggleLocalFullscreen}>{fullscreenPending ? "正在切换全屏…" : localFullscreenActive ? "退出本地全屏" : "本地全屏观看"}</button></figcaption>
    {fullscreenFailed && <p role="status" aria-live="polite">WebView 未能切换副屏本地全屏；当前共享和主屏控制未改变。</p>}
  </figure>;
}

export function RemoteDisplayWall({ displays, displayEnded = false, onRequestKeyFrame, onReportPresentationRate, onResetPresentationRate }: RemoteDisplayWallProps) {
  const labelRegistry = useMemo(() => new RemoteDisplayLabelRegistry(), [displayEnded]);
  const endedStreams = useRef(new WeakSet<MediaStream>());
  const [streamEnded, setStreamEnded] = useState(false);
  const markStreamEnded = useCallback((stream: MediaStream) => {
    if (endedStreams.current.has(stream)) return;
    endedStreams.current.add(stream);
    setStreamEnded(true);
  }, []);

  useEffect(() => {
    if (displays.some(display => isLiveDisplay(display) && !endedStreams.current.has(display.stream))) {
      setStreamEnded(false);
    }
  }, [displays]);

  const liveDisplays = displays.filter(isLiveDisplay).filter(display => !endedStreams.current.has(display.stream));
  const visibleDisplays = liveDisplays.slice(0, MAX_VISIBLE_DISPLAYS).map(display => {
    const displayDimensions = normalizeSharedDisplayDimensions(display.displayDimensions);
    const resolution = displayDimensions ? ` · ${displayDimensions.width} × ${displayDimensions.height}` : "";
    return {
      ...display,
      label: `${labelRegistry.labelFor(display.slotId)}${resolution}`,
    };
  });
  const hasOmittedDisplays = liveDisplays.length > MAX_VISIBLE_DISPLAYS;

  return <section className="remote-display-wall" aria-label="远程副屏">
    {visibleDisplays.map(display => <RemoteDisplayTile key={display.slotId} display={display} onStreamEnded={markStreamEnded} onRequestKeyFrame={onRequestKeyFrame} onReportPresentationRate={onReportPresentationRate} onResetPresentationRate={onResetPresentationRate} />)}
    {visibleDisplays.length === 0 && <p role="status" aria-live="polite">{displayEnded || streamEnded ? "副屏共享已结束。请主机重新选择副屏并手动重新共享后再观看。" : "暂无可观看的副屏。"}</p>}
    {hasOmittedDisplays && <p role="status" aria-live="polite">{OMITTED_DISPLAY_STATUS}</p>}
  </section>;
}
