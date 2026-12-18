export const VIDEO_STALL_RECOVERY_DELAY_MS = 1_500;
export const VIDEO_FRAME_PROGRESS_TIMEOUT_MS = 5_000;
export const VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS = VIDEO_FRAME_PROGRESS_TIMEOUT_MS;

export type VideoStallRecoveryState = "clear" | "pending" | "recoverable";
export type VideoStallRecoveryEvent = "waiting" | "stalled" | "playing" | "timeupdate";
export type VideoStallFailureKind = "frozen" | "playback-failed" | "retry-timeout" | "recovered" | null;

export class VideoPlaybackRetryGate {
  private generation = 0;
  private activeAttempt: number | undefined;

  get pending(): boolean {
    return this.activeAttempt !== undefined;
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

export function videoStallFrameOutcome(state: VideoStallFailureKind): VideoStallFailureKind {
  return state === "frozen" || state === "playback-failed" || state === "retry-timeout" ? "recovered" : state;
}

export function videoStallFailureNotice(state: VideoStallFailureKind): string {
  if (state === "frozen") return "远程视频长时间未前进；你已手动结束本次连接。";
  if (state === "playback-failed") return "浏览器未能恢复远程视频播放；你已手动结束本次连接。";
  if (state === "retry-timeout") return "手动重试播放后仍未收到新画面；你已手动结束本次连接。";
  return "";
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
  let stallGeneration = 0;
  let stallTimerHandle: unknown;
  let hasStallTimer = false;
  let frameTimerGeneration = 0;
  let frameTimerHandle: unknown;
  let hasFrameTimer = false;
  let frameCallbackHandle: number | undefined;
  let lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : undefined;

  const setState = (next: VideoStallRecoveryState) => {
    if (state === next) return;
    state = next;
    if (!stopped) onStateChange(next);
  };

  const clearStall = () => {
    if (!hasStallTimer && state === "clear") return;
    if (hasStallTimer) {
      scheduler.clearTimeout(stallTimerHandle);
      stallTimerHandle = undefined;
      hasStallTimer = false;
    }
    stallGeneration++;
    setState("clear");
  };

  const reportStall = () => {
    if (stopped || state !== "clear") return;
    const generation = ++stallGeneration;
    state = "pending";
    stallTimerHandle = scheduler.setTimeout(() => {
      if (stopped || generation !== stallGeneration || state !== "pending") return;
      stallTimerHandle = undefined;
      hasStallTimer = false;
      setState("recoverable");
    }, VIDEO_STALL_RECOVERY_DELAY_MS);
    hasStallTimer = true;
    onStateChange("pending");
  };

  const clearFrameTimer = () => {
    if (hasFrameTimer) scheduler.clearTimeout(frameTimerHandle);
    frameTimerHandle = undefined;
    hasFrameTimer = false;
    frameTimerGeneration++;
  };

  const scheduleFrameTimer = () => {
    if (stopped || !video.requestVideoFrameCallback) return;
    clearFrameTimer();
    const generation = frameTimerGeneration;
    frameTimerHandle = scheduler.setTimeout(() => {
      if (stopped || generation !== frameTimerGeneration) return;
      frameTimerHandle = undefined;
      hasFrameTimer = false;
      reportStall();
    }, VIDEO_FRAME_PROGRESS_TIMEOUT_MS);
    hasFrameTimer = true;
  };

  const onTimeUpdate: EventListener = () => {
    if (video.requestVideoFrameCallback) return;
    const currentTime = video.currentTime;
    if (typeof currentTime !== "number" || !Number.isFinite(currentTime)) return;
    const progressed = lastCurrentTime !== undefined && currentTime > lastCurrentTime;
    lastCurrentTime = currentTime;
    if (progressed) clearStall();
  };

  const onStall: EventListener = () => reportStall();
  const requestNextFrame = () => {
    if (stopped || !video.requestVideoFrameCallback) return;
    frameCallbackHandle = video.requestVideoFrameCallback(onPresentedFrame);
  };
  const onPresentedFrame = () => {
    frameCallbackHandle = undefined;
    if (stopped) return;
    clearStall();
    scheduleFrameTimer();
    requestNextFrame();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (hasStallTimer) scheduler.clearTimeout(stallTimerHandle);
    hasStallTimer = false;
    stallTimerHandle = undefined;
    stallGeneration++;
    clearFrameTimer();
    video.removeEventListener("waiting", onStall);
    video.removeEventListener("stalled", onStall);
    video.removeEventListener("timeupdate", onTimeUpdate);
    if (frameCallbackHandle !== undefined) video.cancelVideoFrameCallback?.(frameCallbackHandle);
    frameCallbackHandle = undefined;
    state = "clear";
  };

  video.addEventListener("waiting", onStall);
  video.addEventListener("stalled", onStall);
  video.addEventListener("timeupdate", onTimeUpdate);
  scheduleFrameTimer();
  requestNextFrame();

  return {
    getState: () => state,
    reportStall,
    stop,
  };
}
