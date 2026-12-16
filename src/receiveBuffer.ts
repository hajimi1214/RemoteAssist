export type ReceiveNetworkSample = {packetLossPercent?: number; jitterMs?: number};

const DEGRADED_PACKET_LOSS_PERCENT = 3;
const DEGRADED_JITTER_MS = 20;

/** Browser hint only; the implementation may clamp or ignore this target. */
export function receiveJitterBufferTarget(gameMode: boolean, sample?: ReceiveNetworkSample): number {
  const packetLossPercent = sample?.packetLossPercent;
  const jitterMs = sample?.jitterMs;
  // The API has no receiver-scoped history, so use margins instead of false temporal hysteresis.
  const degradedByLoss = typeof packetLossPercent === "number" && Number.isFinite(packetLossPercent) &&
    packetLossPercent >= DEGRADED_PACKET_LOSS_PERCENT && packetLossPercent <= 100;
  const degradedByJitter = typeof jitterMs === "number" && Number.isFinite(jitterMs) && jitterMs >= DEGRADED_JITTER_MS;
  const degraded = degradedByLoss || degradedByJitter;
  if (degraded) return gameMode ? 40 : 30;
  return gameMode ? 10 : 15;
}
