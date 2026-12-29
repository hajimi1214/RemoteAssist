type EncoderFramePacingSample = {
  targetFps: number;
  encodeMs?: number;
  droppedFramePercent?: number;
  sendQueueMs?: number;
};

type CandidateState = "pressure" | "recovery";
type Candidate = { state: CandidateState; startedAtMs: number; samples: number; severe?: boolean; queuePressure?: boolean };

const MAX_SAMPLE_GAP_MS = 5_000;
const PRESSURE_SAMPLES_REQUIRED = 2;
const RECOVERY_SAMPLES_REQUIRED = 6;
const RECOVERY_DURATION_MS = 10_000;
const ENCODE_PRESSURE_RATIO = 1.15;
const SEVERE_ENCODE_PRESSURE_RATIO = 2;
const ENCODE_RECOVERY_RATIO = 0.65;
const SEND_QUEUE_PRESSURE_RATIO = 1.5;
const SEVERE_SEND_QUEUE_PRESSURE_RATIO = 8;
const MAX_SEND_QUEUE_PRESSURE_MS = 50;
const MAX_SEVERE_SEND_QUEUE_PRESSURE_MS = 250;
const MAX_SEND_QUEUE_SAMPLE_MS = 60_000;
const SEND_QUEUE_RECOVERY_RATIO = 0.65;
const DROPPED_FRAME_PRESSURE_PERCENT = 15;
const SEVERE_DROPPED_FRAME_PRESSURE_PERCENT = 30;
const DROPPED_FRAME_RECOVERY_PERCENT = 2;
const MIN_CAPTURE_FPS = 15;
const MAX_CAPTURE_FPS = 120;
const MAX_ENCODE_MS = 1_000;

export class EncoderFramePacingPolicy {
  private ceiling?: number;
  private severeCeiling = false;
  private queueRecoveryRequired = false;
  private candidate?: Candidate;
  private lastObservedAtMs?: number;
  private lastValidAtMs?: number;

  observe(sample: EncoderFramePacingSample | undefined, observedAtMs: number): number | undefined {
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.candidate = undefined;
      return this.ceiling;
    }
    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.candidate = undefined;
        return this.ceiling;
      }
      if (gapMs > MAX_SAMPLE_GAP_MS) this.candidate = undefined;
    }
    this.expireStalePressure(observedAtMs);
    this.lastObservedAtMs = observedAtMs;
    if (!validSample(sample)) {
      this.candidate = undefined;
      this.expireStalePressure(observedAtMs);
      return this.ceiling;
    }
    this.lastValidAtMs = observedAtMs;

    const frameBudgetMs = 1_000 / sample.targetFps;
    const sendQueuePressureThresholdMs = Math.min(MAX_SEND_QUEUE_PRESSURE_MS, frameBudgetMs * SEND_QUEUE_PRESSURE_RATIO);
    const severeSendQueuePressureThresholdMs = Math.min(MAX_SEVERE_SEND_QUEUE_PRESSURE_MS, frameBudgetMs * SEVERE_SEND_QUEUE_PRESSURE_RATIO);
    const sendQueuePressure = sample.sendQueueMs !== undefined && sample.sendQueueMs > sendQueuePressureThresholdMs;
    const pressured = (sample.encodeMs !== undefined && sample.encodeMs >= frameBudgetMs * ENCODE_PRESSURE_RATIO) ||
      (sample.droppedFramePercent !== undefined && sample.droppedFramePercent >= DROPPED_FRAME_PRESSURE_PERCENT) ||
      sendQueuePressure;
    const severePressure = (sample.encodeMs !== undefined && sample.encodeMs >= frameBudgetMs * SEVERE_ENCODE_PRESSURE_RATIO) ||
      (sample.droppedFramePercent !== undefined && sample.droppedFramePercent >= SEVERE_DROPPED_FRAME_PRESSURE_PERCENT) ||
      (sample.sendQueueMs !== undefined && sample.sendQueueMs >= severeSendQueuePressureThresholdMs);
    const queueRecovered = sample.sendQueueMs === undefined
      ? !this.queueRecoveryRequired
      : sample.sendQueueMs <= frameBudgetMs * SEND_QUEUE_RECOVERY_RATIO;
    const recovered = (sample.encodeMs === undefined || sample.encodeMs <= frameBudgetMs * ENCODE_RECOVERY_RATIO) &&
      (sample.droppedFramePercent === undefined || sample.droppedFramePercent <= DROPPED_FRAME_RECOVERY_PERCENT) &&
      queueRecovered;
    if (this.ceiling !== undefined && pressured) {
      this.queueRecoveryRequired ||= sendQueuePressure;
      this.severeCeiling ||= severePressure;
      this.ceiling = Math.max(MIN_CAPTURE_FPS, Math.min(this.ceiling, Math.round(sample.targetFps * (this.severeCeiling ? 0.5 : 0.8))));
      this.candidate = undefined;
      return this.ceiling;
    }
    const state: CandidateState | undefined = this.ceiling === undefined
      ? pressured ? "pressure" : undefined
      : recovered ? "recovery" : undefined;
    if (!state) {
      this.candidate = undefined;
      return this.ceiling;
    }
    if (this.candidate?.state === state) this.candidate.samples += 1;
    else this.candidate = { state, startedAtMs: observedAtMs, samples: 1, ...(state === "pressure" && severePressure ? { severe: true } : {}), ...(state === "pressure" && sendQueuePressure ? { queuePressure: true } : {}) };
    if (state === "pressure" && severePressure) this.candidate.severe = true;
    if (state === "pressure" && sendQueuePressure) this.candidate.queuePressure = true;

    if (state === "pressure" && this.candidate.samples >= PRESSURE_SAMPLES_REQUIRED) {
      this.severeCeiling = this.candidate.severe === true;
      this.queueRecoveryRequired = this.candidate.queuePressure === true;
      this.ceiling = Math.max(MIN_CAPTURE_FPS, Math.round(sample.targetFps * (this.severeCeiling ? 0.5 : 0.8)));
      this.candidate = undefined;
    } else if (state === "recovery" && this.candidate.samples >= RECOVERY_SAMPLES_REQUIRED &&
      observedAtMs - this.candidate.startedAtMs >= RECOVERY_DURATION_MS) {
      const recoveryCeiling = Math.min(sample.targetFps, Math.round((this.ceiling ?? sample.targetFps) * 1.2));
      this.ceiling = recoveryCeiling >= sample.targetFps ? undefined : recoveryCeiling;
      if (this.ceiling === undefined) { this.severeCeiling = false; this.queueRecoveryRequired = false; }
      this.candidate = undefined;
    }
    return this.ceiling;
  }

  limit(requestedFps: number, nowMs = performance.now()): number {
    this.expireStalePressure(nowMs);
    if (!Number.isFinite(requestedFps) || requestedFps <= 0 || this.ceiling === undefined) return requestedFps;
    return Math.min(requestedFps, this.ceiling);
  }

  reset(): void {
    this.ceiling = undefined;
    this.severeCeiling = false;
    this.queueRecoveryRequired = false;
    this.candidate = undefined;
    this.lastObservedAtMs = undefined;
    this.lastValidAtMs = undefined;
  }

  private expireStalePressure(nowMs: number): void {
    if (this.lastValidAtMs === undefined || !Number.isFinite(nowMs) || nowMs < this.lastValidAtMs ||
      nowMs - this.lastValidAtMs <= MAX_SAMPLE_GAP_MS) return;
    this.ceiling = undefined;
    this.severeCeiling = false;
    this.queueRecoveryRequired = false;
    this.candidate = undefined;
    this.lastValidAtMs = undefined;
  }
}

function validSample(sample: EncoderFramePacingSample | undefined): sample is EncoderFramePacingSample {
  if (!sample || !Number.isFinite(sample.targetFps) || sample.targetFps < 1 || sample.targetFps > MAX_CAPTURE_FPS) return false;
  const hasEncode = sample.encodeMs !== undefined;
  const hasDrop = sample.droppedFramePercent !== undefined;
  const hasSendQueue = sample.sendQueueMs !== undefined;
  if (!hasEncode && !hasDrop && !hasSendQueue) return false;
  if (hasEncode && (!Number.isFinite(sample.encodeMs) || sample.encodeMs! < 0 || sample.encodeMs! > MAX_ENCODE_MS)) return false;
  if (hasDrop && (!Number.isFinite(sample.droppedFramePercent) || sample.droppedFramePercent! < 0 || sample.droppedFramePercent! > 100)) return false;
  return !hasSendQueue || (Number.isFinite(sample.sendQueueMs) && sample.sendQueueMs! >= 0 && sample.sendQueueMs! <= MAX_SEND_QUEUE_SAMPLE_MS);
}
