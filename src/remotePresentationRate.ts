export const REMOTE_PRESENTATION_RATE_MAX_AGE_MS = 5_000;
const MIN_REMOTE_PRESENTATION_FPS = 1;
const MAX_REMOTE_PRESENTATION_FPS = 120;
const PRESENTATION_RATE_HEADROOM = 2;
const MIN_ADAPTIVE_CAPTURE_FPS = 5;
const FOREGROUND_PROBE_CAPTURE_FPS = 30;
const PRESENTATION_RATE_RECOVERY_SAMPLES = 3;
const MAX_PRESENTATION_INTERVAL_MS = 60_000;

export class RemotePresentationRatePolicy {
  private presentationVisible = true;
  private presentationCeiling?: number;
  private observedAtMs?: number;
  private lastRequestedFps?: number;
  private recoveryCandidate?: number;
  private recoverySamples = 0;

  observe(fps: unknown, observedAtMs: number, presentationIntervalP95Ms?: unknown,
    presentationIntervalP99Ms?: unknown, presentationIntervalMaxMs?: unknown): boolean {
    if (!this.presentationVisible || typeof fps !== "number" || !Number.isFinite(fps) || fps < MIN_REMOTE_PRESENTATION_FPS || fps > MAX_REMOTE_PRESENTATION_FPS ||
      !Number.isFinite(observedAtMs) || observedAtMs < 0 ||
      (this.observedAtMs !== undefined && observedAtMs <= this.observedAtMs)) {
      this.clearRecoveryCandidate();
      return false;
    }
    if (this.observedAtMs !== undefined && observedAtMs - this.observedAtMs > REMOTE_PRESENTATION_RATE_MAX_AGE_MS) {
      this.presentationCeiling = FOREGROUND_PROBE_CAPTURE_FPS;
      this.clearRecoveryCandidate();
    }
    this.observedAtMs = observedAtMs;
    const validPresentationInterval = typeof presentationIntervalP95Ms === "number" && Number.isFinite(presentationIntervalP95Ms) &&
      presentationIntervalP95Ms >= 0 && presentationIntervalP95Ms <= MAX_PRESENTATION_INTERVAL_MS;
    const validPresentationP99 = typeof presentationIntervalP99Ms === "number" && Number.isFinite(presentationIntervalP99Ms) &&
      presentationIntervalP99Ms >= 0 && presentationIntervalP99Ms <= MAX_PRESENTATION_INTERVAL_MS;
    const validPresentationMax = typeof presentationIntervalMaxMs === "number" && Number.isFinite(presentationIntervalMaxMs) &&
      presentationIntervalMaxMs >= 0 && presentationIntervalMaxMs <= MAX_PRESENTATION_INTERVAL_MS;
    const intervalPressure =
      (validPresentationInterval && presentationIntervalP95Ms >= Math.max(100, 2_000 / fps)) ||
      (validPresentationP99 && presentationIntervalP99Ms >= Math.max(200, 3_000 / fps)) ||
      (validPresentationMax && presentationIntervalMaxMs >= Math.max(500, 5_000 / fps));
    const effectiveFps = intervalPressure ? Math.max(MIN_REMOTE_PRESENTATION_FPS, Math.floor(fps / 2)) : fps;
    const measuredCeiling = Math.max(MIN_ADAPTIVE_CAPTURE_FPS, Math.floor(effectiveFps + PRESENTATION_RATE_HEADROOM));
    if (this.presentationCeiling === undefined || measuredCeiling < this.presentationCeiling) {
      this.presentationCeiling = measuredCeiling;
      this.clearRecoveryCandidate();
      return true;
    }
    if (measuredCeiling > this.presentationCeiling) {
      this.recoveryCandidate = this.recoveryCandidate === undefined
        ? measuredCeiling
        : Math.min(this.recoveryCandidate, measuredCeiling);
      this.recoverySamples++;
      if (this.recoverySamples >= PRESENTATION_RATE_RECOVERY_SAMPLES) {
        this.presentationCeiling = this.recoveryCandidate;
        this.clearRecoveryCandidate();
      }
    } else {
      this.clearRecoveryCandidate();
    }
    return true;
  }

  setPresentationVisible(visible: boolean, observedAtMs: number): boolean {
    if (typeof visible !== "boolean" || !Number.isFinite(observedAtMs) || observedAtMs < 0) return false;
    if (this.presentationVisible === visible) {
      if (!visible) this.observedAtMs = observedAtMs;
      return false;
    }
    this.presentationVisible = visible;
    this.clearRecoveryCandidate();
    if (visible) {
      this.presentationCeiling = FOREGROUND_PROBE_CAPTURE_FPS;
      this.observedAtMs = observedAtMs;
    } else {
      this.presentationCeiling = MIN_ADAPTIVE_CAPTURE_FPS;
      this.observedAtMs = observedAtMs;
    }
    return true;
  }

  limit(requestedFps: number, nowMs: number): number {
    if (!Number.isFinite(requestedFps) || requestedFps <= 0) return requestedFps;
    if (this.lastRequestedFps !== undefined && requestedFps > this.lastRequestedFps) {
      this.presentationCeiling = this.presentationVisible
        ? Math.min(requestedFps, FOREGROUND_PROBE_CAPTURE_FPS)
        : MIN_ADAPTIVE_CAPTURE_FPS;
      this.observedAtMs = nowMs;
      this.clearRecoveryCandidate();
    }
    this.lastRequestedFps = requestedFps;
    if (!this.presentationVisible) return Math.min(requestedFps, this.presentationCeiling ?? MIN_ADAPTIVE_CAPTURE_FPS);
    if (!Number.isFinite(nowMs) || nowMs < 0 || this.presentationCeiling === undefined || this.observedAtMs === undefined ||
      nowMs < this.observedAtMs) return requestedFps;
    if(nowMs-this.observedAtMs>REMOTE_PRESENTATION_RATE_MAX_AGE_MS){
      this.presentationCeiling=Math.min(requestedFps,FOREGROUND_PROBE_CAPTURE_FPS);
      this.observedAtMs=nowMs;
      this.clearRecoveryCandidate();
    }
    return Math.min(requestedFps, this.presentationCeiling);
  }

  reset(): void {
    this.presentationCeiling = this.presentationVisible ? undefined : MIN_ADAPTIVE_CAPTURE_FPS;
    this.observedAtMs = this.presentationVisible ? undefined : performance.now();
    this.lastRequestedFps = undefined;
    this.clearRecoveryCandidate();
  }

  private clearRecoveryCandidate(): void {
    this.recoveryCandidate = undefined;
    this.recoverySamples = 0;
  }
}
