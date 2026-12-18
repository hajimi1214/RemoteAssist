export const VIDEO_STALL_RECOVERY_DELAY_MS = 1_500;

export type VideoStallRecoveryState = "clear" | "pending" | "recoverable";
export type VideoStallRecoveryEvent = "waiting" | "stalled" | "playing";

export interface VideoStallRecoveryVideo {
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
  stop(): void;
}

const browserScheduler: VideoStallRecoveryScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

// Start after the first frame; this watcher reports state but never retries playback or reconnects.
export function watchPostFirstFrameVideoStall(
  video: VideoStallRecoveryVideo,
  onStateChange: (state: VideoStallRecoveryState) => void,
  scheduler: VideoStallRecoveryScheduler = browserScheduler,
): VideoStallRecoveryWatcher {
  let state: VideoStallRecoveryState = "clear";
  let stopped = false;
  let timerGeneration = 0;
  let timerHandle: unknown;
  let hasTimer = false;
  let frameCallbackHandle: number | undefined;

  const setState = (next: VideoStallRecoveryState) => {
    if (state === next) return;
    state = next;
    if (!stopped) onStateChange(next);
  };

  const clearStall = () => {
    if (!hasTimer && state === "clear") return;
    if (hasTimer) {
      scheduler.clearTimeout(timerHandle);
      timerHandle = undefined;
      hasTimer = false;
    }
    timerGeneration++;
    setState("clear");
  };

  const onStall: EventListener = () => {
    if (stopped || state !== "clear") return;
    const generation = ++timerGeneration;
    state = "pending";
    timerHandle = scheduler.setTimeout(() => {
      if (stopped || generation !== timerGeneration || state !== "pending") return;
      timerHandle = undefined;
      hasTimer = false;
      setState("recoverable");
    }, VIDEO_STALL_RECOVERY_DELAY_MS);
    hasTimer = true;
    onStateChange("pending");
  };

  const onPlaying: EventListener = () => clearStall();

  const requestNextFrame = () => {
    if (stopped || !video.requestVideoFrameCallback) return;
    frameCallbackHandle = video.requestVideoFrameCallback(onPresentedFrame);
  };

  const onPresentedFrame = () => {
    frameCallbackHandle = undefined;
    if (stopped) return;
    clearStall();
    requestNextFrame();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (hasTimer) scheduler.clearTimeout(timerHandle);
    hasTimer = false;
    timerHandle = undefined;
    timerGeneration++;
    video.removeEventListener("waiting", onStall);
    video.removeEventListener("stalled", onStall);
    video.removeEventListener("playing", onPlaying);
    if (frameCallbackHandle !== undefined) video.cancelVideoFrameCallback?.(frameCallbackHandle);
    frameCallbackHandle = undefined;
    state = "clear";
  };

  video.addEventListener("waiting", onStall);
  video.addEventListener("stalled", onStall);
  video.addEventListener("playing", onPlaying);
  requestNextFrame();

  return {
    getState: () => state,
    stop,
  };
}
