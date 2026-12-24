import type { GpuImageTimingSummary } from "./captureTiming.ts";

export type CaptureFramePacingEvidence = GpuImageTimingSummary & { replyP95Ms?: number; failedRequestPercent?: number };

const MIN_EVIDENCE_SAMPLES = 20;
const MAX_EVIDENCE_GAP_MS = 5_000;
const PRESSURE_SAMPLES_REQUIRED = 2;
const RECOVERY_SAMPLES_REQUIRED = 6;
const RECOVERY_DURATION_MS = 10_000;
const PRESSURE_P95_MS = 8;
const RECOVERY_P95_MS = 4;
const SEVERE_PRESSURE_MULTIPLIER = 2.5;
const REPLY_PRESSURE_FRAME_BUDGET_RATIO = 1.25;
const REPLY_RECOVERY_FRAME_BUDGET_RATIO = 0.75;
const IPC_FAILURE_PRESSURE_PERCENT = 5;
const IPC_FAILURE_RECOVERY_PERCENT = 2;
const MIN_PRESSURED_FPS = 15;

type Candidate = { startedAtMs: number; samples: number };

function validEvidence(sample: CaptureFramePacingEvidence | undefined): sample is CaptureFramePacingEvidence {
  return !!sample && Number.isSafeInteger(sample.samples) && sample.samples >= MIN_EVIDENCE_SAMPLES &&
    Number.isFinite(sample.p95Ms) && sample.p95Ms >= 0 && sample.p95Ms <= 1_000 &&
    Number.isFinite(sample.p50Ms) && sample.p50Ms >= 0 && sample.p50Ms <= sample.p95Ms &&
    (sample.replyP95Ms === undefined || (Number.isFinite(sample.replyP95Ms) && sample.replyP95Ms >= 0 && sample.replyP95Ms <= 1_000)) &&
    (sample.failedRequestPercent === undefined || (Number.isFinite(sample.failedRequestPercent) && sample.failedRequestPercent >= 0 && sample.failedRequestPercent <= 100));
}

export class CaptureFramePacingPolicy {
  private pressureLevel: 0 | 1 | 2 = 0;
  private frameRateCeiling?: number;
  private lastObservedAtMs?: number;
  private lastValidEvidenceAtMs?: number;
  private lastRevision?: number;
  private pressureCandidate?: Candidate;
  private severeCandidate?: Candidate;
  private recoveryCandidate?: Candidate;

  observe(sample: CaptureFramePacingEvidence | undefined, requestedFps: number, observedAtMs: number, sampleRevision: number): number {
    if (!Number.isFinite(requestedFps) || requestedFps <= 0 || !Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.resetCandidates();
      return this.limit(requestedFps, observedAtMs);
    }
    this.expireStalePressure(observedAtMs);
    if (!Number.isSafeInteger(sampleRevision) || sampleRevision < 0 ||
      (this.lastRevision !== undefined && sampleRevision <= this.lastRevision)) return this.limit(requestedFps, observedAtMs);
    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.resetCandidates();
        return this.limit(requestedFps, observedAtMs);
      }
      if (gapMs > MAX_EVIDENCE_GAP_MS) this.resetCandidates();
    }
    this.lastRevision = sampleRevision;
    this.lastObservedAtMs = observedAtMs;
    if (!validEvidence(sample)) {
      this.resetCandidates();
      return this.limit(requestedFps, observedAtMs);
    }
    this.lastValidEvidenceAtMs = observedAtMs;

    const frameBudgetMs = 1_000 / requestedFps;
    const pressureThresholdMs = Math.max(PRESSURE_P95_MS, frameBudgetMs * 0.75);
    const recoveryThresholdMs = Math.max(RECOVERY_P95_MS, frameBudgetMs * 0.35);
    const replyPressureThresholdMs = frameBudgetMs * REPLY_PRESSURE_FRAME_BUDGET_RATIO;
    const replyRecoveryThresholdMs = frameBudgetMs * REPLY_RECOVERY_FRAME_BUDGET_RATIO;
    const replyPressure = sample.replyP95Ms !== undefined && sample.replyP95Ms >= replyPressureThresholdMs;
    const replyHealthy = sample.replyP95Ms === undefined || sample.replyP95Ms <= replyRecoveryThresholdMs;
    const failuresPressured = sample.failedRequestPercent !== undefined && sample.failedRequestPercent >= IPC_FAILURE_PRESSURE_PERCENT;
    const failuresHealthy = sample.failedRequestPercent === undefined || sample.failedRequestPercent <= IPC_FAILURE_RECOVERY_PERCENT;
    const severePressure = sample.p95Ms >= pressureThresholdMs * SEVERE_PRESSURE_MULTIPLIER ||
      (sample.replyP95Ms !== undefined && sample.replyP95Ms >= replyPressureThresholdMs * SEVERE_PRESSURE_MULTIPLIER) ||
      (sample.failedRequestPercent !== undefined && sample.failedRequestPercent >= IPC_FAILURE_PRESSURE_PERCENT * SEVERE_PRESSURE_MULTIPLIER);
    const recovery = sample.p95Ms <= recoveryThresholdMs && replyHealthy && failuresHealthy;
    const pressure = sample.p95Ms >= pressureThresholdMs || replyPressure || failuresPressured;
    if (pressure && this.pressureLevel < 2) {
      this.recoveryCandidate = undefined;
      if (this.pressureLevel === 0) {
        this.pressureCandidate = nextCandidate(this.pressureCandidate, observedAtMs);
        if (candidateComplete(this.pressureCandidate, observedAtMs, PRESSURE_SAMPLES_REQUIRED)) {
          this.pressureLevel = 1;
          this.pressureCandidate = undefined;
        }
      } else {
        this.pressureCandidate = undefined;
      }
      if (severePressure) {
        this.severeCandidate = nextCandidate(this.severeCandidate, observedAtMs);
      } else {
        this.severeCandidate = undefined;
      }
      if (this.pressureLevel < 2 && candidateComplete(this.severeCandidate, observedAtMs, PRESSURE_SAMPLES_REQUIRED)) {
        this.pressureLevel = 2;
        this.resetCandidates();
      }
    } else if (this.pressureLevel > 0 && recovery) {
      this.pressureCandidate = undefined;
      this.severeCandidate = undefined;
      this.recoveryCandidate = nextCandidate(this.recoveryCandidate, observedAtMs);
      if (candidateComplete(this.recoveryCandidate, observedAtMs, RECOVERY_SAMPLES_REQUIRED, RECOVERY_DURATION_MS)) {
        this.pressureLevel = this.pressureLevel === 2 ? 1 : 0;
        this.frameRateCeiling = this.pressureLevel === 0
          ? undefined
          : Math.max(MIN_PRESSURED_FPS, Math.round(requestedFps / 2));
        this.recoveryCandidate = undefined;
      }
    } else {
      this.resetCandidates();
    }
    return this.limit(requestedFps, observedAtMs);
  }

  limit(requestedFps: number, observedAtMs = performance.now()): number {
    this.expireStalePressure(observedAtMs);
    if (!Number.isFinite(requestedFps) || requestedFps <= 0 || this.pressureLevel === 0) return requestedFps;
    const pressureDivisor = this.pressureLevel === 2 ? 4 : 2;
    const calculatedCeiling = Math.max(MIN_PRESSURED_FPS, requestedFps / pressureDivisor);
    this.frameRateCeiling = this.frameRateCeiling === undefined
      ? calculatedCeiling
      : Math.min(this.frameRateCeiling, calculatedCeiling);
    return Math.min(requestedFps, this.frameRateCeiling);
  }

  reset(): void {
    this.pressureLevel = 0;
    this.frameRateCeiling = undefined;
    this.lastObservedAtMs = undefined;
    this.lastValidEvidenceAtMs = undefined;
    this.lastRevision = undefined;
    this.resetCandidates();
  }

  private expireStalePressure(observedAtMs: number): void {
    if (this.pressureLevel === 0 || this.lastValidEvidenceAtMs === undefined || !Number.isFinite(observedAtMs) ||
      observedAtMs < this.lastValidEvidenceAtMs || observedAtMs - this.lastValidEvidenceAtMs <= MAX_EVIDENCE_GAP_MS) return;
    this.pressureLevel = 0;
    this.frameRateCeiling = undefined;
    this.resetCandidates();
    this.lastValidEvidenceAtMs = undefined;
  }

  private resetCandidates(): void {
    this.pressureCandidate = undefined;
    this.severeCandidate = undefined;
    this.recoveryCandidate = undefined;
  }
}

function nextCandidate(candidate: Candidate | undefined, startedAtMs: number): Candidate {
  return candidate ? { startedAtMs: candidate.startedAtMs, samples: candidate.samples + 1 } : { startedAtMs, samples: 1 };
}

function candidateComplete(candidate: Candidate | undefined, observedAtMs: number, minSamples: number, minDurationMs = 0): boolean {
  return candidate != null && candidate.samples >= minSamples && observedAtMs - candidate.startedAtMs >= minDurationMs;
}
