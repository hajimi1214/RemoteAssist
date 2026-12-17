export const MAX_CAPTURE_FPS = 60;
export const STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS = 100;

/** Initial acquisition follows sender pacing; steady capture waits for DXGI events between frames. */
export function captureAcquireTimeoutMs(fps: number, steadyState = false): number {
  if (steadyState) return STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS;
  if (!Number.isFinite(fps) || fps <= 0) return Math.ceil(1000 / MAX_CAPTURE_FPS);
  return Math.ceil(1000 / Math.min(fps, MAX_CAPTURE_FPS));
}
