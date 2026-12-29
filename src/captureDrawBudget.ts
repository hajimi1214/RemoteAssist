import { CAPTURE_TIMING_WINDOW } from "./captureTiming.ts";
import type { CaptureTimingSummary, GpuImageTimingSummary } from "./captureTiming.ts";
import type { CaptureFramePacingEvidence } from "./captureFramePacing.ts";

export const DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET = 16;
export const PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET = 8;

const pressureThresholdMs = 8;
const recoveryThresholdMs = 4;
const maximumSampleGapMs = 5_000;
const pressureSamplesRequired = 2;
const recoverySamplesRequired = 6;
const recoveryDurationMs = 10_000;
const minimumPressureEvidenceSamples = 20;
const maximumPressureEvidenceMs = 1_000;

function validatedDrawPressureEvidence(samples: unknown, p50Ms: unknown, p95Ms: unknown): GpuImageTimingSummary | undefined {
  if (!Number.isSafeInteger(samples) || (samples as number) < minimumPressureEvidenceSamples ||
    (samples as number) > CAPTURE_TIMING_WINDOW || typeof p50Ms !== "number" || !Number.isFinite(p50Ms) ||
    p50Ms < 0 || p50Ms > maximumPressureEvidenceMs || typeof p95Ms !== "number" || !Number.isFinite(p95Ms) ||
    p95Ms < p50Ms || p95Ms > maximumPressureEvidenceMs) return undefined;
  return { samples: samples as number, p50Ms, p95Ms };
}

export function captureDrawPressureEvidence(summary: CaptureTimingSummary | undefined): CaptureFramePacingEvidence | undefined {
  if (!summary) return undefined;
  const replyP95Ms = Number.isFinite(summary.replyP95Ms) && summary.replyP95Ms! >= 0 && summary.replyP95Ms! <= maximumPressureEvidenceMs
    ? summary.replyP95Ms
    : undefined;
  const capture = summary.capture;
  const failedRequestPercent = capture && Number.isSafeInteger(capture.requests) && capture.requests >= minimumPressureEvidenceSamples &&
    Number.isSafeInteger(capture.failedRequests) && capture.failedRequests >= 0 && capture.failedRequests <= capture.requests
    ? capture.failedRequests * 100 / capture.requests
    : undefined;
  const withRuntimePressure = (evidence: GpuImageTimingSummary): CaptureFramePacingEvidence => ({
    ...evidence,
    ...(replyP95Ms !== undefined ? { replyP95Ms } : {}),
    ...(failedRequestPercent !== undefined ? { failedRequestPercent } : {}),
  });
  const cpu = validatedDrawPressureEvidence(summary.samples, summary.renderSubmitP50Ms, summary.renderSubmitP95Ms);
  const gpu = summary.gpuImageTiming &&
    validatedDrawPressureEvidence(summary.gpuImageTiming.samples, summary.gpuImageTiming.p50Ms, summary.gpuImageTiming.p95Ms);
  if (!cpu && !gpu && failedRequestPercent === undefined) return undefined;
  if (!cpu && !gpu) return withRuntimePressure({ samples: Math.min(capture!.requests, CAPTURE_TIMING_WINDOW), p50Ms: 0, p95Ms: 0 });
  if (!cpu) return withRuntimePressure(gpu!);
  if (!gpu) return withRuntimePressure(cpu);
  return withRuntimePressure({
    samples: Math.min(cpu.samples, gpu.samples),
    p50Ms: Math.max(cpu.p50Ms, gpu.p50Ms),
    p95Ms: Math.max(cpu.p95Ms, gpu.p95Ms),
  });
}

type Candidate = { state: "pressure" | "recovery"; startedAtMs: number; samples: number };

export class CaptureDrawBudgetPolicy {
  private budget = DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET;
  private candidate?: Candidate;
  private lastObservedAtMs?: number;
  private lastValidEvidenceAtMs?: number;

  get target(): number {
    this.expireStalePressure(performance.now());
    return this.budget;
  }

  observe(sample?: GpuImageTimingSummary, observedAtMs = performance.now()): number {
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.candidate = undefined;
      return this.budget;
    }
    this.expireStalePressure(observedAtMs);

    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.candidate = undefined;
        return this.budget;
      }
      if (gapMs > maximumSampleGapMs) this.candidate = undefined;
    }
    this.lastObservedAtMs = observedAtMs;

    if (!sample || !Number.isSafeInteger(sample.samples) || sample.samples < 20 ||
      !Number.isFinite(sample.p95Ms) || sample.p95Ms < 0 || sample.p95Ms > 1_000 ||
      !Number.isFinite(sample.p50Ms) || sample.p50Ms < 0 || sample.p50Ms > sample.p95Ms) {
      this.candidate = undefined;
      return this.budget;
    }
    this.lastValidEvidenceAtMs = observedAtMs;

    const state = this.budget === DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET
      ? sample.p95Ms >= pressureThresholdMs ? "pressure" : undefined
      : sample.p95Ms <= recoveryThresholdMs ? "recovery" : undefined;
    if (!state) {
      this.candidate = undefined;
      return this.budget;
    }

    if (this.candidate?.state === state) this.candidate.samples += 1;
    else this.candidate = { state, startedAtMs: observedAtMs, samples: 1 };

    if (state === "pressure" && this.candidate.samples >= pressureSamplesRequired) {
      this.budget = PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET;
      this.candidate = undefined;
    } else if (state === "recovery" && this.candidate.samples >= recoverySamplesRequired &&
      observedAtMs - this.candidate.startedAtMs >= recoveryDurationMs) {
      this.budget = DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET;
      this.candidate = undefined;
    }
    return this.budget;
  }

  reset(): void {
    this.budget = DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET;
    this.candidate = undefined;
    this.lastObservedAtMs = undefined;
    this.lastValidEvidenceAtMs = undefined;
  }

  private expireStalePressure(observedAtMs: number): void {
    if (this.budget !== PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET || this.lastValidEvidenceAtMs === undefined ||
      !Number.isFinite(observedAtMs) || observedAtMs < this.lastValidEvidenceAtMs ||
      observedAtMs - this.lastValidEvidenceAtMs <= maximumSampleGapMs) return;
    this.budget = DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET;
    this.candidate = undefined;
    this.lastValidEvidenceAtMs = undefined;
  }
}
