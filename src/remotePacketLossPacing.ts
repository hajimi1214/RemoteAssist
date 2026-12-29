const MAX_PACKET_LOSS_PERCENT = 100;
const MAX_SAMPLE_GAP_MS = 5_000;
const PRESSURE_LOSS_PERCENT = 5;
const SEVERE_LOSS_PERCENT = 12;
const RECOVERY_LOSS_PERCENT = 1;
const PRESSURE_SAMPLES_REQUIRED = 2;
const RECOVERY_SAMPLES_REQUIRED = 4;
const RECOVERY_DURATION_MS = 4_000;

type PressureLevel = 0 | 1 | 2;
type CandidateState = "pressure" | "recovery";
type Candidate = { state: CandidateState; startedAtMs: number; samples: number };

export class RemotePacketLossBitratePolicy {
  private level: PressureLevel = 0;
  private candidate?: Candidate;
  private consecutiveSevereSamples = 0;
  private lastObservedAtMs?: number;
  private lastValidAtMs?: number;

  observe(lossPercent: unknown, observedAtMs: number): boolean {
    const previousLevel = this.level;
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) return false;
    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.candidate = undefined;
        this.consecutiveSevereSamples = 0;
        return false;
      }
      if (gapMs > MAX_SAMPLE_GAP_MS) {
        this.candidate = undefined;
        this.consecutiveSevereSamples = 0;
      }
    }
    this.expireStalePressure(observedAtMs);
    this.lastObservedAtMs = observedAtMs;

    if (typeof lossPercent !== "number" || !Number.isFinite(lossPercent) ||
      lossPercent < 0 || lossPercent > MAX_PACKET_LOSS_PERCENT) {
      this.candidate = undefined;
      this.consecutiveSevereSamples = 0;
      return this.level !== previousLevel;
    }
    this.lastValidAtMs = observedAtMs;

    const state: CandidateState | undefined = lossPercent >= PRESSURE_LOSS_PERCENT
      ? "pressure"
      : this.level > 0 && lossPercent <= RECOVERY_LOSS_PERCENT
        ? "recovery"
        : undefined;
    if (!state) {
      this.candidate = undefined;
      this.consecutiveSevereSamples = 0;
      return this.level !== previousLevel;
    }
    this.consecutiveSevereSamples = state === "pressure" && lossPercent >= SEVERE_LOSS_PERCENT
      ? this.consecutiveSevereSamples + 1
      : 0;
    if (this.candidate?.state === state) this.candidate.samples += 1;
    else this.candidate = { state, startedAtMs: observedAtMs, samples: 1 };

    if (state === "pressure" && this.consecutiveSevereSamples >= PRESSURE_SAMPLES_REQUIRED) {
      this.level = 2;
      this.candidate = undefined;
      this.consecutiveSevereSamples = 0;
    } else if (state === "pressure" && this.candidate.samples >= PRESSURE_SAMPLES_REQUIRED) {
      this.level = Math.max(1, this.level) as PressureLevel;
      this.candidate = undefined;
    } else if (state === "recovery" && this.candidate.samples >= RECOVERY_SAMPLES_REQUIRED &&
      observedAtMs - this.candidate.startedAtMs >= RECOVERY_DURATION_MS) {
      this.level = Math.max(0, this.level - 1) as PressureLevel;
      this.candidate = undefined;
    }
    return this.level !== previousLevel;
  }

  limit(requestedBitrate: number, nowMs: number): number {
    this.expireStalePressure(nowMs);
    if (!Number.isFinite(requestedBitrate) || requestedBitrate <= 0) return requestedBitrate;
    const multiplier = this.level === 2 ? 0.5 : this.level === 1 ? 0.75 : 1;
    return Math.floor(requestedBitrate * multiplier);
  }

  reset(): void {
    this.level = 0;
    this.candidate = undefined;
    this.consecutiveSevereSamples = 0;
    this.lastObservedAtMs = undefined;
    this.lastValidAtMs = undefined;
  }

  private expireStalePressure(nowMs: number): void {
    if (this.level === 0 || this.lastValidAtMs === undefined || !Number.isFinite(nowMs) ||
      nowMs < this.lastValidAtMs || nowMs - this.lastValidAtMs <= MAX_SAMPLE_GAP_MS) return;
    this.level = 0;
    this.candidate = undefined;
    this.consecutiveSevereSamples = 0;
    this.lastValidAtMs = undefined;
  }
}
