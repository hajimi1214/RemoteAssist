export type VideoQuality = "Economy" | "Constrained" | "Balanced" | "Sharp";
export type VideoPreference = "auto" | "text" | "motion";
export type IceCandidateType = "host" | "srflx" | "prflx" | "relay";
export interface VideoSourceSize { width?: number; height?: number }
export const videoTarget = { width: 3840, height: 2160, maxFramerate: 60 } as const;
const directCandidateTypes = new Set(["host", "srflx", "prflx"]);

export interface ConnectionSample {
  rttMs?: number;
  availableOutgoingBitrate?: number;
  remotePacketLossPercent?: number;
  /** Remote inbound-RTCP video jitter in milliseconds. */
  remoteJitterMs?: number;
  remoteReceiveJitterBufferMs?: number;
  remoteReceiveFreezeDelta?: number;
  remoteReceiveDroppedFramePercent?: number;
  // Mean RTP packetizer-to-socket delay from consecutive sender samples.
  sendQueueMs?: number;
  encodeMs?: number;
  targetFramerate?: number;
  captureTimingRevision?: number;
  captureReplyP95Ms?: number;
  renderSubmitP95Ms?: number;
  captureGpuP95Ms?: number;
  qualityLimitationReason?: "none" | "cpu" | "bandwidth" | "other";
  droppedFramePercent?: number;
}

export const videoProfiles = {
  Economy: { maxBitrate: 1_000_000, maxFramerate: 15, scaleResolutionDownBy: 2 },
  Constrained: { maxBitrate: 3_000_000, maxFramerate: 30, scaleResolutionDownBy: 1 },
  Balanced: { maxBitrate: 8_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 },
  Sharp: { maxBitrate: 16_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 }
} satisfies Record<VideoQuality, Pick<RTCRtpEncodingParameters, "maxBitrate" | "maxFramerate" | "scaleResolutionDownBy">>;

export function capVideoBitrate(profileMaxBitrate: number, availableOutgoingBitrate?: number): number {
  const ceiling=availableBitrateCeiling(availableOutgoingBitrate);
  if(!Number.isFinite(profileMaxBitrate)||profileMaxBitrate<=0||ceiling===undefined)return profileMaxBitrate;
  return Math.min(profileMaxBitrate,ceiling);
}

const qualityLevels: VideoQuality[] = ["Economy", "Constrained", "Balanced", "Sharp"];
const qualityRank: Record<VideoQuality, number> = { Economy: 0, Constrained: 1, Balanced: 2, Sharp: 3 };
const captureReplyPressureThresholdMs = 25;
const captureReplySevereThresholdMs = 75;
const renderSubmitPressureThresholdMs = 16;
const renderSubmitSevereThresholdMs = 50;
const captureGpuPressureThresholdMs = 8;
const captureGpuSevereThresholdMs = 32;

export function videoEncoding(quality: VideoQuality, preference: VideoPreference, source: VideoSourceSize = {}) {
  const profile = { ...videoProfiles[quality] };
  const width = finiteNonnegative(source.width), height = finiteNonnegative(source.height);
  if (preference === "text") profile.maxFramerate = Math.min(profile.maxFramerate, 15);
  if (preference === "motion" && quality === "Constrained") {
    profile.maxFramerate = 45;
    profile.scaleResolutionDownBy = Math.max(profile.scaleResolutionDownBy, 1.5);
  }
  if (width && height) {
    // Budget the actual encoded pixels. Never upscale a smaller host screen.
    const targetScale = Math.max(1, width / videoTarget.width, height / videoTarget.height);
    profile.scaleResolutionDownBy = Math.max(profile.scaleResolutionDownBy, targetScale);
    const encodedPixels = width * height / (profile.scaleResolutionDownBy ** 2);
    const factor = Math.min(2.5, Math.max(.5, encodedPixels / (1920 * 1080)));
    profile.maxBitrate = Math.round(profile.maxBitrate * factor);
  }
  return profile;
}

// Hysteresis avoids resolution flicker when bandwidth oscillates near a threshold.
export class AdaptiveVideoPolicy {
  current: VideoQuality;
  private candidate?: VideoQuality;
  private samples = 0;
  private lastCaptureTimingRevision?: number;

  constructor(initial: VideoQuality = "Balanced") { this.current = initial; }

  observe(sample: ConnectionSample): VideoQuality {
    const bandwidth = finiteNonnegative(sample.availableOutgoingBitrate);
    const rtt = typeof sample.rttMs === "number" && Number.isFinite(sample.rttMs) && sample.rttMs >= 0 ? sample.rttMs : undefined;
    const sendQueue = finiteNonnegative(sample.sendQueueMs);
    const observedRemotePacketLoss = finiteNonnegative(sample.remotePacketLossPercent);
    const remotePacketLossPercent = observedRemotePacketLoss != null && observedRemotePacketLoss <= 100 ? observedRemotePacketLoss : undefined;
    const observedRemoteJitter = finiteNonnegative(sample.remoteJitterMs);
    const remoteJitterMs = observedRemoteJitter != null && observedRemoteJitter <= 10_000 ? observedRemoteJitter : undefined;
    const observedRemoteReceiveJitterBuffer = finiteNonnegative(sample.remoteReceiveJitterBufferMs);
    const remoteReceiveJitterBufferMs = observedRemoteReceiveJitterBuffer != null && observedRemoteReceiveJitterBuffer <= 60_000 ? observedRemoteReceiveJitterBuffer : undefined;
    const observedRemoteReceiveFreeze = finiteNonnegative(sample.remoteReceiveFreezeDelta);
    const remoteReceiveFreezeDelta = observedRemoteReceiveFreeze != null && Number.isSafeInteger(observedRemoteReceiveFreeze) && observedRemoteReceiveFreeze <= 1_000 ? observedRemoteReceiveFreeze : undefined;
    const observedRemoteReceiveDropped = finiteNonnegative(sample.remoteReceiveDroppedFramePercent);
    const remoteReceiveDroppedFramePercent = observedRemoteReceiveDropped != null && observedRemoteReceiveDropped <= 100 ? observedRemoteReceiveDropped : undefined;
    const constrained = sample.qualityLimitationReason === "cpu" || sample.qualityLimitationReason === "bandwidth";
    const encodeMs = finiteNonnegative(sample.encodeMs);
    const targetFramerate = finiteNonnegative(sample.targetFramerate);
    const frameBudgetMs = targetFramerate != null && targetFramerate > 0 ? 1000 / targetFramerate : undefined;
    const frameBudgetPressureThresholdMs = frameBudgetMs != null ? Math.min(50, frameBudgetMs * 0.8) : 50;
    const captureReplyPressureThreshold = Math.min(captureReplyPressureThresholdMs, frameBudgetPressureThresholdMs);
    const renderSubmitPressureThreshold = Math.min(renderSubmitPressureThresholdMs, frameBudgetPressureThresholdMs);
    const sendQueuePressureThreshold = frameBudgetMs != null ? Math.min(50, frameBudgetMs * 1.5) : 50;
    const sendQueueEconomyThreshold = frameBudgetMs != null ? Math.min(120, frameBudgetMs * 4) : 120;
    const sendQueueSevereThreshold = frameBudgetMs != null ? Math.min(250, frameBudgetMs * 8) : 250;
    const observedDropPercent = finiteNonnegative(sample.droppedFramePercent);
    const droppedFramePercent = observedDropPercent != null && observedDropPercent <= 100 ? observedDropPercent : undefined;
    const encoderPressure = (encodeMs != null && encodeMs > frameBudgetPressureThresholdMs) || (droppedFramePercent != null && droppedFramePercent >= 10 && droppedFramePercent <= 100);
    const hasCaptureTimingRevision = sample.captureTimingRevision !== undefined;
    const captureTimingRevision = sample.captureTimingRevision;
    const validCaptureTimingRevision = typeof captureTimingRevision === "number" && Number.isSafeInteger(captureTimingRevision) && captureTimingRevision >= 0;
    const newCaptureTiming = !hasCaptureTimingRevision || (validCaptureTimingRevision &&
      (this.lastCaptureTimingRevision === undefined || captureTimingRevision > this.lastCaptureTimingRevision));
    if (hasCaptureTimingRevision && validCaptureTimingRevision && newCaptureTiming) {
      this.lastCaptureTimingRevision = captureTimingRevision;
    }
    const captureReplyP95 = newCaptureTiming ? finiteNonnegative(sample.captureReplyP95Ms) : undefined;
    const renderSubmitP95 = newCaptureTiming ? finiteNonnegative(sample.renderSubmitP95Ms) : undefined;
    const captureGpuP95 = newCaptureTiming ? finiteNonnegative(sample.captureGpuP95Ms) : undefined;
    const hasNetworkSignal = bandwidth != null || rtt != null || sendQueue != null || remotePacketLossPercent != null || remoteJitterMs != null ||
      remoteReceiveJitterBufferMs != null || remoteReceiveFreezeDelta != null || remoteReceiveDroppedFramePercent != null || encodeMs != null || droppedFramePercent != null || constrained;
    if (hasCaptureTimingRevision && validCaptureTimingRevision && !newCaptureTiming && !hasNetworkSignal) return this.current;
    // Severe sender-side pressure is a latency event, not a cosmetic quality
    // preference: lower the ceiling immediately instead of waiting for the
    // normal hysteresis window. Recovery still uses the regular good-sample gate.
    const severeBandwidth = bandwidth != null && bandwidth < 300_000;
    const severeRemoteLoss = remotePacketLossPercent != null && remotePacketLossPercent >= 25;
    const severeRemoteJitter = remoteJitterMs != null && remoteJitterMs >= 250;
    const severeRemoteReceive = (remoteReceiveFreezeDelta != null && remoteReceiveFreezeDelta >= 2) ||
      (remoteReceiveJitterBufferMs != null && remoteReceiveJitterBufferMs >= 300) ||
      (remoteReceiveDroppedFramePercent != null && remoteReceiveDroppedFramePercent >= 60);
    const severeQueue = sendQueue != null && sendQueue >= sendQueueSevereThreshold;
    const severeEncoder = encodeMs != null && encodeMs >= 120;
    const severeCapture = (captureReplyP95 != null && captureReplyP95 >= captureReplySevereThresholdMs) ||
      (renderSubmitP95 != null && renderSubmitP95 >= renderSubmitSevereThresholdMs) ||
      (captureGpuP95 != null && captureGpuP95 >= captureGpuSevereThresholdMs);
    if (severeBandwidth || severeRemoteLoss || severeRemoteJitter || severeRemoteReceive || severeQueue || severeEncoder || severeCapture) {
      const currentRank = qualityRank[this.current];
      const steps = severeBandwidth || severeRemoteLoss || severeRemoteJitter || severeRemoteReceive || (sendQueue != null && sendQueue >= sendQueueSevereThreshold * 2) || severeEncoder || severeCapture ? 2 : 1;
      this.current = qualityLevels[Math.max(0, currentRank - steps)];
      this.candidate = undefined;
      this.samples = 0;
      return this.current;
    }
    if (bandwidth == null && rtt == null && sendQueue == null && remotePacketLossPercent == null && remoteJitterMs == null &&
      remoteReceiveJitterBufferMs == null && remoteReceiveFreezeDelta == null && remoteReceiveDroppedFramePercent == null && encodeMs == null && droppedFramePercent == null &&
      captureReplyP95 == null && renderSubmitP95 == null && captureGpuP95 == null && !constrained) {
      this.candidate = undefined;
      this.samples = 0;
      return this.current;
    }

    let desired = this.current;
    const capturePressure = (captureReplyP95 != null && captureReplyP95 > captureReplyPressureThreshold) ||
      (renderSubmitP95 != null && renderSubmitP95 > renderSubmitPressureThreshold) ||
      (captureGpuP95 != null && captureGpuP95 > captureGpuPressureThresholdMs);
    if ((bandwidth != null && bandwidth < 900_000) || (remotePacketLossPercent != null && remotePacketLossPercent >= 12) || (remoteJitterMs != null && remoteJitterMs >= 80) ||
      (remoteReceiveJitterBufferMs != null && remoteReceiveJitterBufferMs >= 300) || (remoteReceiveFreezeDelta != null && remoteReceiveFreezeDelta > 0) ||
      (remoteReceiveDroppedFramePercent != null && remoteReceiveDroppedFramePercent >= 60) || (rtt != null && rtt > 500) ||
      (sendQueue != null && sendQueue > sendQueueEconomyThreshold) || capturePressure) {
      desired = "Economy";
    } else if (constrained || encoderPressure || (remotePacketLossPercent != null && remotePacketLossPercent >= 5) || (remoteJitterMs != null && remoteJitterMs >= 35) ||
      (remoteReceiveJitterBufferMs != null && remoteReceiveJitterBufferMs >= 150) || (remoteReceiveFreezeDelta != null && remoteReceiveFreezeDelta > 0) ||
      (remoteReceiveDroppedFramePercent != null && remoteReceiveDroppedFramePercent >= 15) || (bandwidth != null && bandwidth < 1_800_000) || (rtt != null && rtt > 300) || (sendQueue != null && sendQueue > sendQueuePressureThreshold)) {
      desired = "Constrained";
    } else if ((sendQueue == null || sendQueue < 25) && bandwidth != null && bandwidth >= 6_000_000 && rtt != null && rtt >= 0 && rtt < 120) {
      desired = "Sharp";
    } else if ((sendQueue == null || sendQueue < 25) && bandwidth != null && bandwidth >= 2_500_000 && rtt != null && rtt < 220) {
      desired = "Balanced";
    }
    // A pressure tier is a ceiling, never a reason to upgrade from Economy.
    if (qualityRank[desired] > qualityRank[this.current] && (constrained || encoderPressure || (remotePacketLossPercent != null && remotePacketLossPercent > 1) ||
      (remoteJitterMs != null && remoteJitterMs > 15) || (remoteReceiveJitterBufferMs != null && remoteReceiveJitterBufferMs >= 80) ||
      (remoteReceiveFreezeDelta != null && remoteReceiveFreezeDelta > 0) || (remoteReceiveDroppedFramePercent != null && remoteReceiveDroppedFramePercent >= 5) ||
      (sendQueue != null && sendQueue >= 25))) desired=this.current;
    if (desired === this.current) {
      this.candidate = undefined;
      this.samples = 0;
      return this.current;
    }
    this.samples = this.candidate === desired ? this.samples + 1 : 1;
    this.candidate = desired;
    const needed = qualityRank[desired] < qualityRank[this.current] ? 2 : 3;
    if (this.samples >= needed) {
      // Sustained encoder pressure targets the lower frame-rate tier after two samples.
      this.current = encoderPressure && desired === "Constrained"
        ? desired
        : qualityLevels[qualityRank[this.current] + Math.sign(qualityRank[desired] - qualityRank[this.current])];
      this.samples = 0;
      this.candidate = undefined;
    }
    return this.current;
  }
}

function finiteNonnegative(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function availableBitrateCeiling(availableOutgoingBitrate?: number): number | undefined {
  const bandwidth = finiteNonnegative(availableOutgoingBitrate);
  return bandwidth === undefined ? undefined : Math.floor(bandwidth * 0.8);
}

export class AdaptiveBitrateCeiling {
  private ceilingValue?: number;
  private increaseSamples = 0;

  get current(): number | undefined { return this.ceilingValue; }

  observe(availableOutgoingBitrate?: number): number | undefined {
    const nextCeiling = availableBitrateCeiling(availableOutgoingBitrate);
    if (nextCeiling === undefined) {
      this.increaseSamples = 0;
      return this.ceilingValue;
    }
    if (this.ceilingValue === undefined) {
      this.ceilingValue = nextCeiling;
      return this.ceilingValue;
    }
    if (nextCeiling < this.ceilingValue) {
      this.ceilingValue = nextCeiling;
      this.increaseSamples = 0;
      return this.ceilingValue;
    }
    if (nextCeiling > this.ceilingValue) {
      this.increaseSamples += 1;
      if (this.increaseSamples >= 3) {
        this.ceilingValue = nextCeiling;
        this.increaseSamples = 0;
      }
    } else {
      this.increaseSamples = 0;
    }
    return this.ceilingValue;
  }

  reset(): void {
    this.ceilingValue = undefined;
    this.increaseSamples = 0;
  }
}

export function selectedCandidatePair(stats: RTCStatsReport): RTCStats | undefined {
  let pair: RTCStats | undefined;
  stats.forEach((report) => {
    if (report.type === "transport" && report.selectedCandidatePairId) {
      pair = stats.get(report.selectedCandidatePairId);
    }
  });
  if (pair) return pair;
  // Older WebView2 builds expose a nominated pair without a transport link.
  stats.forEach((report) => {
    if (!pair && report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) pair = report;
  });
  return pair;
}

export function connectionSample(stats: RTCStatsReport): ConnectionSample {
  const pair = selectedCandidatePair(stats) as Record<string, unknown> | undefined;
  const sample: ConnectionSample = {};
  if (typeof pair?.currentRoundTripTime === "number" && Number.isFinite(pair.currentRoundTripTime) && pair.currentRoundTripTime >= 0) {
    const rttMs = pair.currentRoundTripTime * 1000;
    if (Number.isFinite(rttMs)) sample.rttMs = rttMs;
  }
  if (typeof pair?.availableOutgoingBitrate === "number" && Number.isFinite(pair.availableOutgoingBitrate) && pair.availableOutgoingBitrate >= 0) {
    sample.availableOutgoingBitrate = pair.availableOutgoingBitrate;
  }
  const limitationRank: Record<NonNullable<ConnectionSample["qualityLimitationReason"]>, number> = {none:0,other:1,cpu:2,bandwidth:3};
  stats.forEach((report) => {
    if (report.type !== "outbound-rtp" || (report.kind ?? report.mediaType) !== "video") return;
    const reason = report.qualityLimitationReason;
    if (["none", "cpu", "bandwidth", "other"].includes(reason)) {
      // Preserve reported pressure across streams; W3C prioritizes bandwidth,
      // then CPU, then other when more than one limiting factor is present.
      const nextReason=reason as NonNullable<ConnectionSample["qualityLimitationReason"]>;
      if (limitationRank[nextReason] >= limitationRank[sample.qualityLimitationReason??"none"]) sample.qualityLimitationReason = nextReason;
    }
  });
  return sample;
}

export function connectionRoute(stats: RTCStatsReport): "P2P" | "TURN Relay" | "Unknown" {
  return connectionRouteDetails(stats).route;
}

export function connectionRouteDetails(stats: RTCStatsReport): {
  route: "P2P" | "TURN Relay" | "Unknown";
  localCandidateType?: IceCandidateType;
  remoteCandidateType?: IceCandidateType;
  localProtocol?: "udp" | "tcp";
  remoteProtocol?: "udp" | "tcp";
  relayProtocol?: "udp" | "tcp" | "tls";
} {
  const pair = selectedCandidatePair(stats) as Record<string, unknown> | undefined;
  if (!pair) return { route: "Unknown" };
  const local = typeof pair.localCandidateId === "string" ? stats.get(pair.localCandidateId) as Record<string, unknown> | undefined : undefined;
  const remote = typeof pair.remoteCandidateId === "string" ? stats.get(pair.remoteCandidateId) as Record<string, unknown> | undefined : undefined;
  const localCandidateValue = local?.candidateType;
  const remoteCandidateValue = remote?.candidateType;
  const localCandidateType = isIceCandidateType(localCandidateValue) ? localCandidateValue : undefined;
  const remoteCandidateType = isIceCandidateType(remoteCandidateValue) ? remoteCandidateValue : undefined;
  const localProtocol = candidateProtocol(local?.protocol);
  const remoteProtocol = candidateProtocol(remote?.protocol);
  const relayedCandidate = localCandidateType === "relay" ? local : remoteCandidateType === "relay" ? remote : undefined;
  const relayProtocol = turnProtocol(relayedCandidate?.relayProtocol);
  const hasKnownDirectPair =
    localCandidateType != null && directCandidateTypes.has(localCandidateType) &&
    remoteCandidateType != null && directCandidateTypes.has(remoteCandidateType);
  const route = relayedCandidate ? "TURN Relay" : hasKnownDirectPair ? "P2P" : "Unknown";
  return {
    route,
    ...(localCandidateType ? { localCandidateType } : {}),
    ...(remoteCandidateType ? { remoteCandidateType } : {}),
    ...(localProtocol ? { localProtocol } : {}),
    ...(remoteProtocol ? { remoteProtocol } : {}),
    ...(relayProtocol ? { relayProtocol } : {}),
  };
}

export function isIceCandidateType(value: unknown): value is IceCandidateType {
  return value === "host" || value === "srflx" || value === "prflx" || value === "relay";
}

function candidateProtocol(value: unknown): "udp" | "tcp" | undefined {
  return value === "udp" || value === "tcp" ? value : undefined;
}

function turnProtocol(value: unknown): "udp" | "tcp" | "tls" | undefined {
  return value === "udp" || value === "tcp" || value === "tls" ? value : undefined;
}
