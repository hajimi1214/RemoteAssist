export type ReceiveNetworkSample = {packetLossPercent?: number; jitterMs?: number; freezeDelta?: number; jitterBufferMs?: number};
export type ReceiveQualitySample = {packetLossPercent?: number; decodeMs?: number; droppedFramePercent?: number; freezeDelta?: number; jitterBufferMs?: number; remoteSendQueueMs?: number; presentationFps?: number; presentationTargetFps?: number; presentationIntervalP95Ms?: number; presentationIntervalP99Ms?: number; presentationIntervalMaxMs?: number; decoderPowerEfficient?: boolean; streamArrivedWithoutDecode?: boolean};

const DEGRADED_PACKET_LOSS_PERCENT = 3;
const DEGRADED_JITTER_MS = 20;
const SEVERE_PACKET_LOSS_PERCENT = 10;
const SEVERE_JITTER_MS = 50;
const HEALTHY_PACKET_LOSS_PERCENT = 1;
const HEALTHY_JITTER_MS = 10;
const DEGRADED_MIN_SAMPLES = 3;
const DEGRADED_MIN_DURATION_MS = 4_000;
const HEALTHY_MIN_SAMPLES = 6;
const HEALTHY_MIN_DURATION_MS = 10_000;
const MAX_SAMPLE_GAP_MS = 5_000;
const DEGRADED_JITTER_BUFFER_MS = 150;
const HEALTHY_JITTER_BUFFER_MS = 80;
const SEVERE_RECEIVE_FREEZE_DELTA = 2;
const SEVERE_RECEIVE_PACKET_LOSS_PERCENT = 25;
const SEVERE_RECEIVE_DECODE_MS = 120;
const SEVERE_RECEIVE_DROPPED_FRAME_PERCENT = 60;
const SEVERE_RECEIVE_JITTER_BUFFER_MS = 300;
const SEVERE_RECEIVE_PRESENTATION_STALL_MS = 1_000;
const REMOTE_SEND_QUEUE_PRESSURE_MS = 50;
const SEVERE_REMOTE_SEND_QUEUE_MS = 250;
const HEALTHY_REMOTE_SEND_QUEUE_MS = 25;
const MAX_RECEIVE_FREEZE_DELTA = 1_000;
const MAX_RECEIVE_DECODE_MS = 10_000;
const MAX_RECEIVE_JITTER_BUFFER_MS = 60_000;
const MAX_REMOTE_SEND_QUEUE_MS = 60_000;
const MAX_PRESENTATION_INTERVAL_MS = 60_000;
const INTERACTIVE_JITTER_BUFFER_MS = 5;

type PolicySignal = "pressure" | "severe-pressure" | "healthy" | "neutral";
type Candidate = {state: "degrade" | "severe-degrade" | "escalate" | "recover"; startedAtMs: number; samples: number};
type BufferCandidate = {startedAtMs: number; samples: number};

function isPressureSample(sample?: ReceiveNetworkSample): boolean {
  const packetLossPercent = sample?.packetLossPercent;
  const jitterMs = sample?.jitterMs;
  const freezeDelta = sample?.freezeDelta;
  const jitterBufferMs = sample?.jitterBufferMs;
  return (typeof packetLossPercent === "number" && Number.isFinite(packetLossPercent) &&
    packetLossPercent >= DEGRADED_PACKET_LOSS_PERCENT && packetLossPercent <= 100) ||
    (typeof jitterMs === "number" && Number.isFinite(jitterMs) && jitterMs >= DEGRADED_JITTER_MS) ||
    (typeof jitterBufferMs === "number" && Number.isFinite(jitterBufferMs) && jitterBufferMs >= DEGRADED_JITTER_BUFFER_MS) ||
    (typeof freezeDelta === "number" && Number.isSafeInteger(freezeDelta) && freezeDelta > 0);
}

function classifySample(sample?: ReceiveNetworkSample): PolicySignal {
  if (!sample || typeof sample !== "object") return "neutral";

  const packetLossPercent = sample.packetLossPercent;
  const jitterMs = sample.jitterMs;
  const freezeDelta = sample.freezeDelta;
  const jitterBufferMs = sample.jitterBufferMs;
  const validLoss = typeof packetLossPercent === "number" && Number.isFinite(packetLossPercent) &&
    packetLossPercent >= 0 && packetLossPercent <= 100;
  const validJitter = typeof jitterMs === "number" && Number.isFinite(jitterMs) && jitterMs >= 0;
  const validJitterBuffer = typeof jitterBufferMs === "number" && Number.isFinite(jitterBufferMs) && jitterBufferMs >= 0;
  const validFreezeDelta = typeof freezeDelta === "number" && Number.isSafeInteger(freezeDelta) && freezeDelta >= 0;

  const severeLoss = validLoss && packetLossPercent >= SEVERE_PACKET_LOSS_PERCENT;
  const severeJitter = validJitter && jitterMs >= SEVERE_JITTER_MS;
  if (severeLoss || severeJitter) return "severe-pressure";
  if (isPressureSample(sample)) return "pressure";
  if ((packetLossPercent !== undefined && !validLoss) || (jitterMs !== undefined && !validJitter) ||
    (jitterBufferMs !== undefined && !validJitterBuffer) || (freezeDelta !== undefined && !validFreezeDelta)) return "neutral";
  if (!validLoss && !validJitter && !validJitterBuffer) return validFreezeDelta ? "healthy" : "neutral";
  if ((validLoss && packetLossPercent > HEALTHY_PACKET_LOSS_PERCENT) ||
    (validJitter && jitterMs > HEALTHY_JITTER_MS) ||
    (validJitterBuffer && jitterBufferMs > HEALTHY_JITTER_BUFFER_MS)) return "neutral";
  return "healthy";
}

export class ReceiveBufferPolicy {
  private level: 0 | 1 | 2 = 0;
  private degradeCandidate?: BufferCandidate;
  private severeCandidate?: BufferCandidate;
  private recoveryCandidate?: BufferCandidate;
  private lastObservedAtMs?: number;
  private lastValidEvidenceAtMs?: number;

  observe(sample?: ReceiveNetworkSample, observedAtMs = performance.now()): void {
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.resetCandidates();
      return;
    }
    this.expireStaleLevel(observedAtMs);

    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.resetCandidates();
        return;
      }
      if (gapMs > MAX_SAMPLE_GAP_MS) this.resetCandidates();
    }
    this.lastObservedAtMs = observedAtMs;

    const freezeDelta = sample?.freezeDelta;
    if (typeof freezeDelta === "number" && Number.isSafeInteger(freezeDelta) && freezeDelta > 0) {
      this.lastValidEvidenceAtMs = observedAtMs;
      this.level = Math.min(2, this.level + Math.min(2, freezeDelta)) as 0 | 1 | 2;
      this.resetCandidates();
      return;
    }

    const signal = classifySample(sample);
    const hasValidEvidence = !!sample && (
      (typeof sample.packetLossPercent === "number" && Number.isFinite(sample.packetLossPercent) && sample.packetLossPercent >= 0 && sample.packetLossPercent <= 100) ||
      (typeof sample.jitterMs === "number" && Number.isFinite(sample.jitterMs) && sample.jitterMs >= 0) ||
      (typeof sample.jitterBufferMs === "number" && Number.isFinite(sample.jitterBufferMs) && sample.jitterBufferMs >= 0) ||
      (typeof sample.freezeDelta === "number" && Number.isSafeInteger(sample.freezeDelta) && sample.freezeDelta >= 0)
    );
    if (hasValidEvidence) this.lastValidEvidenceAtMs = observedAtMs;
    if (signal === "neutral") {
      this.resetCandidates();
      return;
    }

    if (signal === "pressure" || signal === "severe-pressure") {
      this.recoveryCandidate = undefined;
      if (this.level === 0) {
        this.degradeCandidate = nextCandidate(this.degradeCandidate, observedAtMs);
        if (candidateComplete(this.degradeCandidate, observedAtMs, DEGRADED_MIN_SAMPLES, DEGRADED_MIN_DURATION_MS)) {
          this.level = 1;
          this.degradeCandidate = undefined;
        }
      } else {
        this.degradeCandidate = undefined;
      }
      if (signal === "severe-pressure") {
        if (this.level < 2) this.severeCandidate = nextCandidate(this.severeCandidate, observedAtMs);
      } else {
        this.severeCandidate = undefined;
      }
      if (this.level < 2 && candidateComplete(this.severeCandidate, observedAtMs, DEGRADED_MIN_SAMPLES, DEGRADED_MIN_DURATION_MS)) {
        this.level = 2;
        this.resetCandidates();
      }
      return;
    }

    this.degradeCandidate = undefined;
    this.severeCandidate = undefined;
    if (this.level === 0) {
      this.recoveryCandidate = undefined;
      return;
    }
    this.recoveryCandidate = nextCandidate(this.recoveryCandidate, observedAtMs);
    if (candidateComplete(this.recoveryCandidate, observedAtMs, HEALTHY_MIN_SAMPLES, HEALTHY_MIN_DURATION_MS)) {
      this.level = Math.max(0, this.level - 1) as 0 | 1 | 2;
      this.recoveryCandidate = undefined;
    }
  }

  target(gameMode: boolean, interactive = false): number {
    if (this.level === 2) return gameMode ? 60 : 50;
    if (this.level === 1) return gameMode ? 40 : 30;
    if (interactive) return INTERACTIVE_JITTER_BUFFER_MS;
    return gameMode ? 10 : 15;
  }

  reset(): void {
    this.level = 0;
    this.resetCandidates();
    this.lastObservedAtMs = undefined;
    this.lastValidEvidenceAtMs = undefined;
  }

  private expireStaleLevel(observedAtMs: number): void {
    if (this.level === 0 || this.lastValidEvidenceAtMs === undefined || observedAtMs < this.lastValidEvidenceAtMs ||
      observedAtMs - this.lastValidEvidenceAtMs <= MAX_SAMPLE_GAP_MS) return;
    this.level = 0;
    this.resetCandidates();
    this.lastValidEvidenceAtMs = undefined;
  }

  private resetCandidates(): void {
    this.degradeCandidate = undefined;
    this.severeCandidate = undefined;
    this.recoveryCandidate = undefined;
  }
}

function nextCandidate(candidate: BufferCandidate | undefined, observedAtMs: number): BufferCandidate {
  return candidate ? {startedAtMs: candidate.startedAtMs, samples: candidate.samples + 1} : {startedAtMs: observedAtMs, samples: 1};
}

function candidateComplete(candidate: BufferCandidate | undefined, observedAtMs: number, minSamples: number, minDurationMs: number): boolean {
  return candidate != null && candidate.samples >= minSamples && observedAtMs - candidate.startedAtMs >= minDurationMs;
}

export class ReceiveQualityPolicy {
  private reduced = false;
  private candidate?: Candidate;
  private lastObservedAtMs?: number;
  private lastValidEvidenceAtMs?: number;

  observe(sample?: ReceiveQualitySample, observedAtMs = performance.now()): "economy" | "auto" | undefined {
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.candidate = undefined;
      return;
    }
    const expiredReduction = this.expireStaleReduction(observedAtMs);
    if (this.lastObservedAtMs !== undefined) {
      const gapMs = observedAtMs - this.lastObservedAtMs;
      if (gapMs <= 0) {
        this.candidate = undefined;
        return;
      }
      if (gapMs > MAX_SAMPLE_GAP_MS) this.candidate = undefined;
    }
    this.lastObservedAtMs = observedAtMs;

    const freezeDelta = sample?.freezeDelta;
    const packetLossPercent = sample?.packetLossPercent;
    const decodeMs = sample?.decodeMs;
    const droppedFramePercent = sample?.droppedFramePercent;
    const jitterBufferMs = sample?.jitterBufferMs;
    const remoteSendQueueMs = sample?.remoteSendQueueMs;
    const presentationFps = sample?.presentationFps;
    const presentationTargetFps = sample?.presentationTargetFps;
    const presentationIntervalP95Ms = sample?.presentationIntervalP95Ms;
    const presentationIntervalP99Ms = sample?.presentationIntervalP99Ms;
    const presentationIntervalMaxMs = sample?.presentationIntervalMaxMs;
    const decoderInefficient = sample?.decoderPowerEfficient === false;
    const streamArrivedWithoutDecode = sample?.streamArrivedWithoutDecode === true;
    const validFreeze = typeof freezeDelta === "number" && Number.isSafeInteger(freezeDelta) && freezeDelta >= 0 && freezeDelta <= MAX_RECEIVE_FREEZE_DELTA;
    const validLoss = typeof packetLossPercent === "number" && Number.isFinite(packetLossPercent) && packetLossPercent >= 0 && packetLossPercent <= 100;
    const validDecode = typeof decodeMs === "number" && Number.isFinite(decodeMs) && decodeMs >= 0 && decodeMs <= MAX_RECEIVE_DECODE_MS;
    const validDropped = typeof droppedFramePercent === "number" && Number.isFinite(droppedFramePercent) && droppedFramePercent >= 0 && droppedFramePercent <= 100;
    const validJitterBuffer = typeof jitterBufferMs === "number" && Number.isFinite(jitterBufferMs) && jitterBufferMs >= 0 && jitterBufferMs <= MAX_RECEIVE_JITTER_BUFFER_MS;
    const validRemoteSendQueue = typeof remoteSendQueueMs === "number" && Number.isFinite(remoteSendQueueMs) && remoteSendQueueMs >= 0 && remoteSendQueueMs <= MAX_REMOTE_SEND_QUEUE_MS;
    const validPresentationFps = typeof presentationFps === "number" && Number.isFinite(presentationFps) && presentationFps >= 0;
    const validPresentationTargetFps = typeof presentationTargetFps === "number" && Number.isFinite(presentationTargetFps) && presentationTargetFps >= 5 && presentationTargetFps <= 120;
    const validPresentationInterval = typeof presentationIntervalP95Ms === "number" && Number.isFinite(presentationIntervalP95Ms) && presentationIntervalP95Ms >= 0 && presentationIntervalP95Ms <= MAX_PRESENTATION_INTERVAL_MS;
    const validPresentationP99 = typeof presentationIntervalP99Ms === "number" && Number.isFinite(presentationIntervalP99Ms) && presentationIntervalP99Ms >= 0 && presentationIntervalP99Ms <= MAX_PRESENTATION_INTERVAL_MS;
    const validPresentationMax = typeof presentationIntervalMaxMs === "number" && Number.isFinite(presentationIntervalMaxMs) && presentationIntervalMaxMs >= 0 && presentationIntervalMaxMs <= MAX_PRESENTATION_INTERVAL_MS;
    const validDecoderEfficiency = sample?.decoderPowerEfficient === true || sample?.decoderPowerEfficient === false;
    const targetFrameIntervalMs = validPresentationTargetFps ? 1000 / presentationTargetFps : 0;
    const presentationFpsPressureThreshold = validPresentationTargetFps
      ? presentationTargetFps * .75
      : 20;
    const presentationFpsHealthyThreshold = validPresentationTargetFps
      ? presentationTargetFps * .8
      : 25;
    const presentationP95PressureThresholdMs = Math.max(100, targetFrameIntervalMs * 2);
    const presentationP99PressureThresholdMs = Math.max(200, targetFrameIntervalMs * 3);
    const presentationMaxPressureThresholdMs = Math.max(500, targetFrameIntervalMs * 5);
    const presentationP95HealthyThresholdMs = Math.max(50, targetFrameIntervalMs * 1.5);
    const presentationP99HealthyThresholdMs = Math.max(100, targetFrameIntervalMs * 2);
    const presentationMaxHealthyThresholdMs = Math.max(250, targetFrameIntervalMs * 3);
    const pressure = (validFreeze && freezeDelta > 0) || (validLoss && packetLossPercent >= 5) ||
      (validDecode && decodeMs >= 50) || (validDropped && droppedFramePercent >= 15) ||
      (validJitterBuffer && jitterBufferMs >= DEGRADED_JITTER_BUFFER_MS) ||
      (validRemoteSendQueue && remoteSendQueueMs >= REMOTE_SEND_QUEUE_PRESSURE_MS) ||
      (validPresentationFps && presentationFps < presentationFpsPressureThreshold) || (validPresentationInterval && presentationIntervalP95Ms >= presentationP95PressureThresholdMs) ||
      (validPresentationP99 && presentationIntervalP99Ms >= presentationP99PressureThresholdMs) || (validPresentationMax && presentationIntervalMaxMs >= presentationMaxPressureThresholdMs) || decoderInefficient;
    const severePressure = streamArrivedWithoutDecode || (validFreeze && freezeDelta >= SEVERE_RECEIVE_FREEZE_DELTA) ||
      (validLoss && packetLossPercent >= SEVERE_RECEIVE_PACKET_LOSS_PERCENT) ||
      (validDecode && decodeMs >= SEVERE_RECEIVE_DECODE_MS) ||
      (validDropped && droppedFramePercent >= SEVERE_RECEIVE_DROPPED_FRAME_PERCENT) ||
      (validJitterBuffer && jitterBufferMs >= SEVERE_RECEIVE_JITTER_BUFFER_MS) ||
      (validRemoteSendQueue && remoteSendQueueMs >= SEVERE_REMOTE_SEND_QUEUE_MS) ||
      (validPresentationP99 && presentationIntervalP99Ms >= SEVERE_RECEIVE_PRESENTATION_STALL_MS) ||
      (validPresentationMax && presentationIntervalMaxMs >= SEVERE_RECEIVE_PRESENTATION_STALL_MS);
    const freezeCounterHealthy = freezeDelta === undefined || (validFreeze && freezeDelta === 0);
    const presentationHealthy = (presentationFps === undefined || (validPresentationFps && presentationFps >= presentationFpsHealthyThreshold)) &&
      (presentationIntervalP95Ms === undefined || (validPresentationInterval && presentationIntervalP95Ms < presentationP95HealthyThresholdMs)) &&
      (presentationIntervalP99Ms === undefined || (validPresentationP99 && presentationIntervalP99Ms < presentationP99HealthyThresholdMs)) &&
      (presentationIntervalMaxMs === undefined || (validPresentationMax && presentationIntervalMaxMs < presentationMaxHealthyThresholdMs));
    const hasPresentationMetric = validPresentationFps || validPresentationInterval || validPresentationP99 || validPresentationMax;
    const healthyWithPresentation = freezeCounterHealthy && (validLoss || validDecode || validDropped || validJitterBuffer || hasPresentationMetric || sample?.decoderPowerEfficient === true) &&
      (!validLoss || packetLossPercent < 1) && (!validDecode || decodeMs < 40) && (!validDropped || droppedFramePercent < 5) &&
      (!validJitterBuffer || jitterBufferMs < HEALTHY_JITTER_BUFFER_MS) &&
      (!validRemoteSendQueue || remoteSendQueueMs < HEALTHY_REMOTE_SEND_QUEUE_MS) &&
      presentationHealthy;
    const hasValidEvidence = validFreeze || validLoss || validDecode || validDropped || validJitterBuffer || validRemoteSendQueue || hasPresentationMetric || validDecoderEfficiency || streamArrivedWithoutDecode;
    if (!hasValidEvidence) {
      this.candidate = undefined;
      return expiredReduction ? "auto" : undefined;
    }
    this.lastValidEvidenceAtMs = observedAtMs;
    if(!this.reduced&&severePressure){
      this.reduced=true;
      this.candidate=undefined;
      return "economy";
    }
    if (expiredReduction && pressure) {
      this.reduced = true;
      this.candidate = undefined;
      return;
    }
    if (!pressure && !healthyWithPresentation) {
      this.candidate = undefined;
      return expiredReduction ? "auto" : undefined;
    }

    const state = this.reduced ? "recover" : "degrade";
    if (!(this.reduced ? healthyWithPresentation : pressure)) {
      this.candidate = undefined;
      return expiredReduction ? "auto" : undefined;
    }
    if (this.candidate?.state === state) this.candidate.samples += 1;
    else this.candidate = { state, startedAtMs: observedAtMs, samples: 1 };

    const minSamples = state === "degrade" ? 2 : 6;
    const minDurationMs = state === "degrade" ? 2_000 : 10_000;
    if (this.candidate.samples >= minSamples && observedAtMs - this.candidate.startedAtMs >= minDurationMs) {
      this.reduced = state === "degrade";
      this.candidate = undefined;
      return this.reduced ? "economy" : "auto";
    }
    return expiredReduction ? "auto" : undefined;
  }

  reset(): boolean {
    const wasReduced = this.reduced;
    this.reduced = false;
    this.candidate = undefined;
    this.lastObservedAtMs = undefined;
    this.lastValidEvidenceAtMs = undefined;
    return wasReduced;
  }

  private expireStaleReduction(observedAtMs: number): boolean {
    if (!this.reduced || this.lastValidEvidenceAtMs === undefined || observedAtMs < this.lastValidEvidenceAtMs ||
      observedAtMs - this.lastValidEvidenceAtMs <= MAX_SAMPLE_GAP_MS) return false;
    this.reduced = false;
    this.candidate = undefined;
    this.lastValidEvidenceAtMs = undefined;
    return true;
  }
}

/** Browser hint only; the implementation may clamp or ignore this target. */
export function receiveJitterBufferTarget(gameMode: boolean, sample?: ReceiveNetworkSample, interactive = false): number {
  if (isPressureSample(sample)) return gameMode ? 40 : 30;
  if (interactive) return INTERACTIVE_JITTER_BUFFER_MS;
  return gameMode ? 10 : 15;
}
