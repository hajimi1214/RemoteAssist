import { MAX_SHARED_DISPLAY_STREAMS } from "./sharedDisplayLimits.ts";

export type SharedDisplayEncodingInput = {
  maxBitrate?: number;
  maxFramerate?: number;
  scaleResolutionDownBy?: number;
};

const FALLBACK_PRIMARY_BITRATE = 50_000;
const MAX_SHARED_DISPLAY_BITRATE = 2_000_000;
const MAX_SHARED_DISPLAY_FRAMERATE = 30;
const MANUALLY_PAUSED_SHARED_DISPLAY_BITRATE = 150_000;
const MANUALLY_PAUSED_SHARED_DISPLAY_FRAMERATE = 1;
const MAX_SHARED_DISPLAY_EDGE = 1920;

export function sharedDisplayEncoding(
  base: SharedDisplayEncodingInput,
  primaryBitrate: number,
  source: { width?: number; height?: number } = {},
  streamCount = 1,
  manuallyPaused = false,
  activeStreamCount = streamCount,
): Required<SharedDisplayEncodingInput> {
  const safePrimaryBitrate = Number.isFinite(primaryBitrate) && primaryBitrate > 0 ? primaryBitrate : FALLBACK_PRIMARY_BITRATE;
  const safeStreamCount = Number.isSafeInteger(streamCount) && streamCount > 0
    ? Math.min(MAX_SHARED_DISPLAY_STREAMS, streamCount)
    : 1;
  const requestedBitrate = Number.isFinite(base.maxBitrate) && (base.maxBitrate ?? 0) > 0
    ? base.maxBitrate!
    : MAX_SHARED_DISPLAY_BITRATE;
  const sharedBudget = Math.floor(safePrimaryBitrate * 0.35);
  const safeActiveStreamCount = Number.isSafeInteger(activeStreamCount) && activeStreamCount >= 0
    ? Math.min(safeStreamCount, activeStreamCount)
    : safeStreamCount;
  const pausedStreamCount = safeStreamCount - safeActiveStreamCount;
  const pausedBitrate = Math.min(MANUALLY_PAUSED_SHARED_DISPLAY_BITRATE, Math.floor(sharedBudget / safeStreamCount));
  const activeBitrateBudget = Math.max(0, sharedBudget - pausedStreamCount * pausedBitrate);
  const perStreamBitrateBudget = manuallyPaused
    ? pausedBitrate
    : Math.floor(activeBitrateBudget / Math.max(1, safeActiveStreamCount));
  const maxBitrate = Math.min(MAX_SHARED_DISPLAY_BITRATE, requestedBitrate, perStreamBitrateBudget);
  const requestedFramerate = Number.isFinite(base.maxFramerate) && (base.maxFramerate ?? 0) > 0
    ? base.maxFramerate!
    : MAX_SHARED_DISPLAY_FRAMERATE;
  const sourceScale = [source.width, source.height].map((size, index) => {
    if (!Number.isFinite(size) || (size ?? 0) <= MAX_SHARED_DISPLAY_EDGE) return 1;
    return (size ?? 1) / (index === 0 ? MAX_SHARED_DISPLAY_EDGE : 1080);
  });
  const requestedScale = Number.isFinite(base.scaleResolutionDownBy) && (base.scaleResolutionDownBy ?? 0) >= 1
    ? base.scaleResolutionDownBy!
    : 1;
  return {
    maxBitrate: manuallyPaused ? Math.min(maxBitrate, MANUALLY_PAUSED_SHARED_DISPLAY_BITRATE) : maxBitrate,
    maxFramerate: Math.min(MAX_SHARED_DISPLAY_FRAMERATE, manuallyPaused ? MANUALLY_PAUSED_SHARED_DISPLAY_FRAMERATE : MAX_SHARED_DISPLAY_FRAMERATE, requestedFramerate),
    scaleResolutionDownBy: Math.max(1.5, requestedScale, ...sourceScale),
  };
}
