const MAX_REMOTE_JITTER_MS = 10_000;
const MAX_SAMPLE_GAP_MS = 5_000;
const PRESSURE_JITTER_MS = 35;
const SEVERE_JITTER_MS = 120;
const RECOVERY_JITTER_MS = 15;
const PRESSURE_SAMPLES_REQUIRED = 2;
const RECOVERY_SAMPLES_REQUIRED = 4;
const RECOVERY_DURATION_MS = 4_000;

type PressureLevel = 0 | 1 | 2;
type RecoveryCandidate = { startedAtMs: number; samples: number };

export class RemoteJitterBitratePolicy {
  private level: PressureLevel = 0;
  private pressureSamples = 0;
  private severePressureSamples = 0;
  private recoveryCandidate?: RecoveryCandidate;
  private lastObservedAtMs?: number;
  private lastValidAtMs?: number;

  observe(jitterMs: unknown, observedAtMs: number): boolean {
    const previousLevel = this.level;
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.resetCandidates();
      return false;
    }
    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.resetCandidates();
        return false;
      }
      if (gapMs > MAX_SAMPLE_GAP_MS) this.resetCandidates();
    }
    this.expireStalePressure(observedAtMs);
    this.lastObservedAtMs = observedAtMs;

    if (typeof jitterMs !== "number" || !Number.isFinite(jitterMs) || jitterMs < 0 || jitterMs > MAX_REMOTE_JITTER_MS) {
      this.resetCandidates();
      return this.level !== previousLevel;
    }
    this.lastValidAtMs = observedAtMs;

    if (jitterMs >= PRESSURE_JITTER_MS) {
      this.recoveryCandidate = undefined;
      this.pressureSamples += 1;
      this.severePressureSamples = jitterMs >= SEVERE_JITTER_MS ? this.severePressureSamples + 1 : 0;
      if (this.pressureSamples >= PRESSURE_SAMPLES_REQUIRED) {
        this.level = Math.max(1, this.level) as PressureLevel;
        this.pressureSamples = 0;
      }
      if (this.severePressureSamples >= PRESSURE_SAMPLES_REQUIRED) {
        this.level = 2;
        this.resetCandidates();
      }
    } else if (this.level > 0 && jitterMs <= RECOVERY_JITTER_MS) {
      this.pressureSamples = 0;
      this.severePressureSamples = 0;
      if (this.recoveryCandidate) this.recoveryCandidate.samples += 1;
      else this.recoveryCandidate = { startedAtMs: observedAtMs, samples: 1 };
      if (this.recoveryCandidate.samples >= RECOVERY_SAMPLES_REQUIRED &&
        observedAtMs - this.recoveryCandidate.startedAtMs >= RECOVERY_DURATION_MS) {
        this.level = Math.max(0, this.level - 1) as PressureLevel;
        this.resetCandidates();
      }
    } else {
      this.resetCandidates();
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
    this.resetCandidates();
    this.lastObservedAtMs = undefined;
    this.lastValidAtMs = undefined;
  }

  private expireStalePressure(nowMs: number): void {
    if (this.level === 0 || this.lastValidAtMs === undefined || !Number.isFinite(nowMs) ||
      nowMs < this.lastValidAtMs || nowMs - this.lastValidAtMs <= MAX_SAMPLE_GAP_MS) return;
    this.level = 0;
    this.resetCandidates();
    this.lastValidAtMs = undefined;
  }

  private resetCandidates(): void {
    this.pressureSamples = 0;
    this.severePressureSamples = 0;
    this.recoveryCandidate = undefined;
  }
}
