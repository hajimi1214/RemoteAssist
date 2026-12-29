export const VIDEO_STALL_RECOVERY_DELAY_MS = 1_500;
export const VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS = 5_000;

export type VideoStallRecoveryState = "clear" | "pending" | "recoverable" | "resuming";
export type VideoStallRecoveryEvent = "waiting" | "stalled" | "playing" | "timeupdate";
export type VideoStallFailureKind = "frozen" | "track-ended" | "track-resuming" | "playback-failed" | "retry-timeout" | "recovered" | null;
export type RemoteVideoTrackLifecycleState = "muted" | "unmuted" | "ended";

export interface RemoteVideoTrackLifecycleWatcher {
  stop(): void;
}

export function watchRemoteVideoTrackLifecycle(
  track: Pick<MediaStreamTrack, "muted" | "readyState" | "addEventListener" | "removeEventListener">,
  onStateChange: (state: RemoteVideoTrackLifecycleState) => void,
): RemoteVideoTrackLifecycleWatcher {
  let stopped = false;
  let ended = false;
  const notify = (state: RemoteVideoTrackLifecycleState) => { try { onStateChange(state); } catch {} };
  const onMute: EventListener = () => {
    if (!stopped && !ended) notify("muted");
  };
  const onUnmute: EventListener = () => {
    if (!stopped && !ended) notify("unmuted");
  };
  const onEnded: EventListener = () => {
    if (stopped || ended) return;
    ended = true;
    notify("ended");
  };

  track.addEventListener("mute", onMute);
  track.addEventListener("unmute", onUnmute);
  track.addEventListener("ended", onEnded);
  if (track.readyState === "ended") onEnded(new Event("ended"));
  else if (track.muted) onMute(new Event("mute"));

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      track.removeEventListener("mute", onMute);
      track.removeEventListener("unmute", onUnmute);
      track.removeEventListener("ended", onEnded);
    },
  };
}

export function restartVideoPlayback(video: Pick<HTMLMediaElement, "pause" | "play">): Promise<void> {
  video.pause();
  return video.play();
}

export class VideoPlaybackRetryGate {
  private generation = 0;
  private activeAttempt: number | undefined;

  get pending(): boolean {
    return this.activeAttempt !== undefined;
  }

  isCurrentAttempt(attempt: number): boolean {
    return this.activeAttempt === attempt;
  }

  begin(): number | undefined {
    if (this.pending) return undefined;
    const attempt = ++this.generation;
    this.activeAttempt = attempt;
    return attempt;
  }

  complete(attempt: number): boolean {
    if (this.activeAttempt !== attempt) return false;
    this.activeAttempt = undefined;
    return true;
  }

  cancel(): boolean {
    if (!this.pending) return false;
    this.activeAttempt = undefined;
    return true;
  }
}

export function cancelPendingVideoPlaybackRetry(
  gate: VideoPlaybackRetryGate | null,
  clearFrameTimeout: () => void,
  clearPending: () => void,
): boolean {
  clearFrameTimeout();
  if (!gate?.cancel()) return false;
  clearPending();
  return true;
}

export function videoStallFrameOutcome(state: VideoStallFailureKind): VideoStallFailureKind {
  return state === "frozen" || state === "track-ended" || state === "track-resuming" || state === "playback-failed" || state === "retry-timeout" ? "recovered" : state;
}

export function canRecoverFromPresentedVideoFrame(state: VideoStallFailureKind): boolean {
  return state !== "track-ended";
}

export function videoStallFailureNotice(state: VideoStallFailureKind): string {
  if (state === "frozen") return "远程视频长时间未前进；当前连接仍保持。你可以手动重试播放，或断开后重新连接。";
  if (state === "track-ended") return "远程视频轨道已结束；请断开后返回设备列表并手动重新连接。";
  if (state === "playback-failed") return "浏览器未能恢复远程视频播放；当前连接仍保持。请手动重试，或断开后重新连接。";
  if (state === "retry-timeout") return "手动重试播放后仍未收到新画面；当前连接仍保持。你可以再次重试，或断开后重新连接。";
  return "";
}

export function canDismissVideoStallRecovery(state: VideoStallFailureKind): boolean {
  return state === "recovered";
}

export interface VideoStallRecoveryVideo {
  currentTime?: number;
  addEventListener(type: VideoStallRecoveryEvent, listener: EventListener): void;
  removeEventListener(type: VideoStallRecoveryEvent, listener: EventListener): void;
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

export interface VideoStallRecoveryScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VideoStallRecoveryWatcher {
  getState(): VideoStallRecoveryState;
  reportStall(): void;
  reportProgress(): void;
  reportResume(): void;
  stop(): void;
}

const browserScheduler: VideoStallRecoveryScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export function watchPostFirstFrameVideoStall(
  video: VideoStallRecoveryVideo,
  onStateChange: (state: VideoStallRecoveryState) => void,
  scheduler: VideoStallRecoveryScheduler = browserScheduler,
): VideoStallRecoveryWatcher {
  let state: VideoStallRecoveryState = "clear";
  let stopped = false;
  const notify = (next: VideoStallRecoveryState) => { try { onStateChange(next); } catch {} };
  let stallGeneration = 0;
  let stallTimerHandle: unknown;
  let hasStallTimer = false;
  let frameCallbackHandle: number | undefined;
  let frameCallbackGeneration = 0;
  let useFrameCallbacks = typeof video.requestVideoFrameCallback === "function";
  let lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;

  const setState = (next: VideoStallRecoveryState) => {
    if (state === next) return;
    state = next;
    if (!stopped) notify(next);
  };

  const clearStall = () => {
    if (!hasStallTimer && state === "clear") return;
    clearStallTimer();
    stallGeneration++;
    setState("clear");
  };

  const reportStall = () => {
    if (stopped || (state !== "clear" && state !== "resuming")) return;
    const generation = ++stallGeneration;
    state = "pending";
    let timerFailed = false;
    try {
      stallTimerHandle = scheduler.setTimeout(() => {
        if (stopped || generation !== stallGeneration || state !== "pending") return;
        stallTimerHandle = undefined;
        hasStallTimer = false;
        setState("recoverable");
      }, VIDEO_STALL_RECOVERY_DELAY_MS);
      hasStallTimer = true;
    } catch {
      stallTimerHandle = undefined;
      hasStallTimer = false;
      timerFailed = true;
    }
    notify("pending");
    if (timerFailed) setState("recoverable");
  };

  const onTimeUpdate: EventListener = () => {
    if (useFrameCallbacks) return;
    const currentTime = video.currentTime;
    if (typeof currentTime !== "number" || !Number.isFinite(currentTime)) return;
    const progressed = lastCurrentTime !== undefined && currentTime > lastCurrentTime;
    lastCurrentTime = currentTime;
    if (progressed) clearStall();
  };

  const onStall: EventListener = () => reportStall();
  const cancelFrameCallback = (handle: number) => {
    try {
      video.cancelVideoFrameCallback?.(handle);
    } catch {
      return;
    }
  };
  const requestNextFrame = () => {
    if (stopped || !useFrameCallbacks || !video.requestVideoFrameCallback) return;
    const generation = ++frameCallbackGeneration;
    try {
      const handle = video.requestVideoFrameCallback(() => {
        if (stopped || generation !== frameCallbackGeneration) return;
        frameCallbackHandle = undefined;
        clearStall();
        requestNextFrame();
      });
      if (!Number.isSafeInteger(handle) || handle < 0) {
        useFrameCallbacks = false;
        frameCallbackHandle = undefined;
        lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;
        return;
      }
      frameCallbackHandle = handle;
    } catch {
      useFrameCallbacks = false;
      frameCallbackHandle = undefined;
      lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;
    }
  };
  const reportResume = () => {
    if (stopped || state === "clear") return;
    clearStallTimer();
    stallGeneration++;
    frameCallbackGeneration++;
    if (frameCallbackHandle !== undefined) cancelFrameCallback(frameCallbackHandle);
    frameCallbackHandle = undefined;
    if (!useFrameCallbacks) lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;
    setState("resuming");
    requestNextFrame();
  };

  const reportProgress = () => {
    if (stopped || state === "clear") return;
    clearStallTimer();
    stallGeneration++;
    frameCallbackGeneration++;
    if (frameCallbackHandle !== undefined) cancelFrameCallback(frameCallbackHandle);
    frameCallbackHandle = undefined;
    if (!useFrameCallbacks) lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;
    setState("clear");
    requestNextFrame();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearStallTimer();
    stallGeneration++;
    video.removeEventListener("waiting", onStall);
    video.removeEventListener("stalled", onStall);
    video.removeEventListener("timeupdate", onTimeUpdate);
    if (frameCallbackHandle !== undefined) cancelFrameCallback(frameCallbackHandle);
    frameCallbackHandle = undefined;
    state = "clear";
  };

  function clearStallTimer() {
    if (!hasStallTimer) return;
    try { scheduler.clearTimeout(stallTimerHandle); } catch { }
    hasStallTimer = false;
    stallTimerHandle = undefined;
  }

  video.addEventListener("waiting", onStall);
  video.addEventListener("stalled", onStall);
  video.addEventListener("timeupdate", onTimeUpdate);
  requestNextFrame();

  return {
    getState: () => state,
    reportStall,
    reportProgress,
    reportResume,
    stop,
  };
}
