const MINIMUM_BITRATE_RAMP_STEP = 1_000_000;
const MAXIMUM_BITRATE_RAMP_RATIO = 1.5;
const MAXIMUM_BITRATE_RAMP_INTERVAL_MS = 1_500;

export function rampVideoBitrateIncrease(currentBitrate: number | undefined, targetBitrate: number, elapsedMs = MAXIMUM_BITRATE_RAMP_INTERVAL_MS): number {
  if (!Number.isFinite(targetBitrate) || targetBitrate <= 0) return targetBitrate;
  if (currentBitrate == null || !Number.isFinite(currentBitrate) || currentBitrate <= 0 || targetBitrate <= currentBitrate) return targetBitrate;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return currentBitrate;
  const elapsedRatio = Math.min(1, elapsedMs / MAXIMUM_BITRATE_RAMP_INTERVAL_MS);
  const maximumIncrease = Math.round(Math.max(MINIMUM_BITRATE_RAMP_STEP, currentBitrate * (MAXIMUM_BITRATE_RAMP_RATIO - 1)) * elapsedRatio);
  return Math.min(targetBitrate, currentBitrate + maximumIncrease);
}
