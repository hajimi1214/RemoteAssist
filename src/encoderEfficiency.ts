import type { VideoQuality } from "./connectionQuality.ts";

const qualityRank: Record<VideoQuality, number> = { Economy: 0, Constrained: 1, Balanced: 2, Sharp: 3 };
const CAP_MIN_SAMPLES = 2;
const CAP_MIN_DURATION_MS = 1_500;
const RECOVERY_MIN_SAMPLES = 6;
const RECOVERY_MIN_DURATION_MS = 10_000;
const MAX_EVIDENCE_GAP_MS = 5_000;
const TARGET_UNDERSHOOT_RATIO = 0.7;
const TARGET_RECOVERY_RATIO = 0.85;

export interface EncoderEfficiencySample {
  powerEfficient?: boolean;
  targetRatio?: number;
}

type Candidate = "cap" | "recover";

export class EncoderEfficiencyPolicy {
  private cap?: VideoQuality;
  private candidate?: { state: Candidate; startedAtMs: number; samples: number };
  private lastObservedAtMs?: number;
  private lastValidEvidenceAtMs?: number;

  get qualityCap(): VideoQuality | undefined {
    this.expireStaleCap(performance.now());
    return this.cap;
  }

  observe(sample?: EncoderEfficiencySample, observedAtMs = performance.now()): VideoQuality | undefined {
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.candidate = undefined;
      return this.cap;
    }
    this.expireStaleCap(observedAtMs);
    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.candidate = undefined;
        return this.cap;
      }
      if (gapMs > MAX_EVIDENCE_GAP_MS) this.candidate = undefined;
    }
    this.lastObservedAtMs = observedAtMs;

    const powerEfficient = sample?.powerEfficient;
    const targetRatio = sample?.targetRatio;
    const validTargetRatio = typeof targetRatio === "number" && Number.isFinite(targetRatio) && targetRatio >= 0;
    const hasValidEvidence = powerEfficient === true || powerEfficient === false || validTargetRatio;
    const targetUndershoot = validTargetRatio && targetRatio < TARGET_UNDERSHOOT_RATIO;
    const targetHealthy = validTargetRatio && targetRatio >= TARGET_RECOVERY_RATIO;
    if (!hasValidEvidence) {
      this.candidate = undefined;
      return this.cap;
    }
    this.lastValidEvidenceAtMs = observedAtMs;

    const state: Candidate | undefined = this.cap === undefined
      ? (powerEfficient === false || targetUndershoot) ? "cap" : undefined
      : (powerEfficient === true && !targetUndershoot) || (powerEfficient === undefined && targetHealthy) ? "recover" : undefined;
    if (!state) {
      this.candidate = undefined;
      return this.cap;
    }
    if (this.candidate?.state === state) this.candidate.samples += 1;
    else this.candidate = { state, startedAtMs: observedAtMs, samples: 1 };
    const minimumSamples = state === "cap" ? CAP_MIN_SAMPLES : RECOVERY_MIN_SAMPLES;
    const minimumDuration = state === "cap" ? CAP_MIN_DURATION_MS : RECOVERY_MIN_DURATION_MS;
    if (this.candidate.samples >= minimumSamples && observedAtMs - this.candidate.startedAtMs >= minimumDuration) {
      this.cap = state === "cap" ? "Balanced" : undefined;
      this.candidate = undefined;
    }
    return this.cap;
  }

  reset(): void {
    this.cap = undefined;
    this.candidate = undefined;
    this.lastObservedAtMs = undefined;
    this.lastValidEvidenceAtMs = undefined;
  }

  private expireStaleCap(observedAtMs: number): void {
    if (this.cap === undefined || this.lastValidEvidenceAtMs === undefined || !Number.isFinite(observedAtMs) ||
      observedAtMs < this.lastValidEvidenceAtMs || observedAtMs - this.lastValidEvidenceAtMs <= MAX_EVIDENCE_GAP_MS) return;
    this.cap = undefined;
    this.candidate = undefined;
    this.lastValidEvidenceAtMs = undefined;
  }
}

export function capVideoQuality(quality: VideoQuality, cap?: VideoQuality): VideoQuality {
  if (!cap || qualityRank[quality] <= qualityRank[cap]) return quality;
  return cap;
}
