const MINIMUM_BITRATE_RAMP_STEP = 1_000_000;
const MAXIMUM_BITRATE_RAMP_RATIO = 1.5;

export function rampVideoBitrateIncrease(currentBitrate: number | undefined, targetBitrate: number): number {
  if (!Number.isFinite(targetBitrate) || targetBitrate <= 0) return targetBitrate;
  if (currentBitrate == null || !Number.isFinite(currentBitrate) || currentBitrate <= 0 || targetBitrate <= currentBitrate) return targetBitrate;
  const maximumIncrease = Math.max(MINIMUM_BITRATE_RAMP_STEP, Math.round(currentBitrate * (MAXIMUM_BITRATE_RAMP_RATIO - 1)));
  return Math.min(targetBitrate, currentBitrate + maximumIncrease);
}
