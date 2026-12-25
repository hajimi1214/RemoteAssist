export interface FirstFrameTiming {
  sessionId: string | null;
  startedAt: number;
  elapsedMs?: number;
  fallbackObserved?: boolean;
}

export interface PresentedFrameSample {
  sessionId: string;
  now: number;
  presentedFrames: number;
  width: number;
  height: number;
}

export function beginFirstFrameTiming(startedAt: number): FirstFrameTiming {
  return { sessionId: null, startedAt };
}

export function bindFirstFrameTiming(timing: FirstFrameTiming, sessionId: string): FirstFrameTiming {
  if (!sessionId || timing.sessionId !== null) return timing;
  return { ...timing, sessionId };
}

export function markFirstFramePresented(timing: FirstFrameTiming, sample: PresentedFrameSample): FirstFrameTiming {
  if (!sample.sessionId || timing.sessionId !== sample.sessionId || timing.elapsedMs !== undefined || timing.fallbackObserved ||
    !Number.isFinite(timing.startedAt) || !Number.isFinite(sample.now) || sample.now < timing.startedAt ||
    !Number.isSafeInteger(sample.presentedFrames) || sample.presentedFrames <= 0 ||
    !Number.isSafeInteger(sample.width) || sample.width <= 0 || !Number.isSafeInteger(sample.height) || sample.height <= 0) return timing;
  const elapsedMs = Math.round(sample.now - timing.startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return timing;
  return { ...timing, elapsedMs };
}

export function markFirstFrameFallbackObserved(
  timing: FirstFrameTiming,
  sample: Pick<PresentedFrameSample, "sessionId" | "presentedFrames" | "width" | "height">,
): FirstFrameTiming {
  if (!sample.sessionId || timing.sessionId !== sample.sessionId || timing.elapsedMs !== undefined || timing.fallbackObserved ||
    !Number.isSafeInteger(sample.presentedFrames) || sample.presentedFrames <= 0 ||
    !Number.isSafeInteger(sample.width) || sample.width <= 0 || !Number.isSafeInteger(sample.height) || sample.height <= 0) return timing;
  return { ...timing, fallbackObserved: true };
}
