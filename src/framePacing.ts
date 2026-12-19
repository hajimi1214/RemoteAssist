export const DEFAULT_CAPTURE_FPS = 60;
export const MAX_CAPTURE_FPS = 90;
export const STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS = 500;
export const STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS = 100;
const STARTUP_FAST_ATTEMPTS = 3;

/** Initial acquisition follows sender pacing; steady capture waits for DXGI events between frames. */
export function captureAcquireTimeoutMs(fps: number, steadyState = false): number {
  if (steadyState) return STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS;
  if (!Number.isFinite(fps) || fps <= 0) return Math.ceil(1000 / DEFAULT_CAPTURE_FPS);
  return Math.ceil(1000 / Math.min(fps, MAX_CAPTURE_FPS));
}

export function startupCaptureAcquireTimeoutMs(fps: number, attempts: number): number {
  if (Number.isSafeInteger(attempts) && attempts >= STARTUP_FAST_ATTEMPTS) {
    return STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS;
  }
  return captureAcquireTimeoutMs(fps);
}
