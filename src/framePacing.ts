export const DEFAULT_CAPTURE_FPS = 60;
export const MAX_CAPTURE_FPS = 90;
export const STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS = 500;
export const STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS = 100;
export const STEADY_CAPTURE_RETRY_ATTEMPTS = 2;
export const STEADY_CAPTURE_RETRY_DELAY_MS = STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS;
export const STEADY_CAPTURE_EMPTY_RESPONSE_DELAY_MS = STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS;
const STARTUP_FAST_ATTEMPTS = 3;
const TRANSIENT_CAPTURE_ACQUIRE_ERRORS = new Set(["capture_timeout","capture_busy"]);

export function isTransientCaptureAcquireError(error:unknown):boolean {
  const code=typeof error==="string"?error:error instanceof Error?error.message:
    error&&typeof error==="object"&&"message" in error&&typeof error.message==="string"?error.message:"";
  return TRANSIENT_CAPTURE_ACQUIRE_ERRORS.has(code);
}

/** Initial acquisition follows sender pacing; steady capture waits for DXGI events between frames. */
export function captureAcquireTimeoutMs(fps: number, steadyState = false): number {
  if (steadyState) return STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS;
  if (!Number.isFinite(fps) || fps <= 0) return Math.ceil(1000 / DEFAULT_CAPTURE_FPS);
  return Math.ceil(1000 / Math.min(fps, MAX_CAPTURE_FPS));
}

export function captureFrameIntervalMs(fps: number): number {
  if (!Number.isFinite(fps) || fps <= 0) return 1000 / DEFAULT_CAPTURE_FPS;
  return 1000 / Math.min(fps, MAX_CAPTURE_FPS);
}

export function nextCapturePollAt(lastPullAt: number, completedAt: number, fps: number): number {
  const last = Number.isFinite(lastPullAt) && lastPullAt >= 0 ? lastPullAt : 0;
  const completed = Number.isFinite(completedAt) && completedAt >= 0 ? completedAt : last;
  const interval = captureFrameIntervalMs(fps);
  const scheduledNext = last + interval;
  return completed > scheduledNext ? completed + interval : scheduledNext;
}

export function nextCapturePollAtAfterEmpty(lastPullAt: number, completedAt: number, fps: number, emptyResponse: boolean): number {
  const next = nextCapturePollAt(lastPullAt, completedAt, fps);
  if (!emptyResponse) return next;
  const completed = Number.isFinite(completedAt) && completedAt >= 0 ? completedAt :
    Number.isFinite(lastPullAt) && lastPullAt >= 0 ? lastPullAt : 0;
  return Math.max(next, completed + STEADY_CAPTURE_EMPTY_RESPONSE_DELAY_MS);
}

export function startupCaptureAcquireTimeoutMs(fps: number, attempts: number): number {
  if (Number.isSafeInteger(attempts) && attempts >= STARTUP_FAST_ATTEMPTS) {
    return STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS;
  }
  return captureAcquireTimeoutMs(fps);
}

export function startupCaptureRetryWaitMs(requestDurationMs: number): number {
  if (!Number.isFinite(requestDurationMs) || requestDurationMs < 0) return STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS;
  return Math.max(0, STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS - requestDurationMs);
}
