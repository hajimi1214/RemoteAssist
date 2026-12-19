const REMOTE_PRESENTATION_RATE_MAX_AGE_MS = 5_000;
const MIN_REMOTE_PRESENTATION_FPS = 1;
const MAX_REMOTE_PRESENTATION_FPS = 120;
const PRESENTATION_RATE_BUCKET = 5;
const PRESENTATION_RATE_HEADROOM = 2;
const MIN_ADAPTIVE_CAPTURE_FPS = 15;

export class RemotePresentationRatePolicy {
  private observedFps?: number;
  private observedAtMs?: number;
  private lastRequestedFps?: number;

  observe(fps: unknown, observedAtMs: number): boolean {
    if (typeof fps !== "number" || !Number.isFinite(fps) || fps < MIN_REMOTE_PRESENTATION_FPS || fps > MAX_REMOTE_PRESENTATION_FPS ||
      !Number.isFinite(observedAtMs) || observedAtMs < 0) return false;
    this.observedFps = fps;
    this.observedAtMs = observedAtMs;
    return true;
  }

  limit(requestedFps: number, nowMs: number): number {
    if (!Number.isFinite(requestedFps) || requestedFps <= 0) return requestedFps;
    if (this.lastRequestedFps !== undefined && requestedFps > this.lastRequestedFps) {
      this.observedFps = undefined;
      this.observedAtMs = undefined;
    }
    this.lastRequestedFps = requestedFps;
    if (!Number.isFinite(nowMs) || nowMs < 0 || this.observedFps === undefined || this.observedAtMs === undefined ||
      nowMs < this.observedAtMs || nowMs - this.observedAtMs > REMOTE_PRESENTATION_RATE_MAX_AGE_MS) return requestedFps;
    const stableFps = Math.round(this.observedFps / PRESENTATION_RATE_BUCKET) * PRESENTATION_RATE_BUCKET;
    const ceiling = Math.max(MIN_ADAPTIVE_CAPTURE_FPS, stableFps + PRESENTATION_RATE_HEADROOM);
    return Math.min(requestedFps, ceiling);
  }

  reset(): void {
    this.observedFps = undefined;
    this.observedAtMs = undefined;
    this.lastRequestedFps = undefined;
  }
}
