import type { VideoQuality } from "./connectionQuality.ts";

const qualityRank: Record<VideoQuality, number> = { Economy: 0, Constrained: 1, Balanced: 2, Sharp: 3 };
const CAP_MIN_SAMPLES = 2;
const CAP_MIN_DURATION_MS = 1_500;
const RECOVERY_MIN_SAMPLES = 6;
const RECOVERY_MIN_DURATION_MS = 10_000;

export interface EncoderEfficiencySample {
  powerEfficient?: boolean;
}

type Candidate = "cap" | "recover";

export class EncoderEfficiencyPolicy {
  private cap?: VideoQuality;
  private candidate?: { state: Candidate; startedAtMs: number; samples: number };

  get qualityCap(): VideoQuality | undefined { return this.cap; }

  observe(sample?: EncoderEfficiencySample, observedAtMs = performance.now()): VideoQuality | undefined {
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.candidate = undefined;
      return this.cap;
    }
    const powerEfficient = sample?.powerEfficient;
    const state: Candidate | undefined = this.cap === undefined
      ? powerEfficient === false ? "cap" : undefined
      : powerEfficient === true ? "recover" : undefined;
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
  }
}

export function capVideoQuality(quality: VideoQuality, cap?: VideoQuality): VideoQuality {
  if (!cap || qualityRank[quality] <= qualityRank[cap]) return quality;
  return cap;
}
