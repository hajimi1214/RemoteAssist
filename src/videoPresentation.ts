export const PRESENTATION_WINDOW_MS = 2_000;
export const PRESENTATION_WINDOW_SAMPLES = 300;
const MIN_PRESENTATION_SAMPLES = 10;
const MIN_MAX_PRESENTATION_SAMPLES = 20;
const MIN_P99_PRESENTATION_SAMPLES = 100;
const SUMMARY_INTERVAL_MS = 1_000;

export interface VideoPresentationSummary {
  samples: number;
  presentedFrames: number;
  fps: number;
  intervalP50Ms: number;
  intervalP95Ms: number;
  intervalP99Ms?: number;
  intervalMaxMs?: number;
}

export interface VideoPresentationCallbackVideo {
  requestVideoFrameCallback?: (callback: (now: number, metadata: { presentedFrames: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

export function requestVideoPresentationCallback(
  video: VideoPresentationCallbackVideo,
  callback: (now: number, metadata: { presentedFrames: number }) => void,
): number | undefined {
  if (typeof video.requestVideoFrameCallback !== "function") return undefined;
  try {
    const handle = video.requestVideoFrameCallback((now, metadata) => {
      try { callback(now, metadata); } catch {}
    });
    return Number.isSafeInteger(handle) && handle >= 0 ? handle : undefined;
  } catch {
    return undefined;
  }
}

export function cancelVideoPresentationCallback(video: VideoPresentationCallbackVideo, handle: number): void {
  if (typeof video.cancelVideoFrameCallback !== "function" || !Number.isSafeInteger(handle) || handle < 0) return;
  try {
    video.cancelVideoFrameCallback(handle);
  } catch {
    return;
  }
}

export interface VideoPlaybackProgressVideo {
  getVideoPlaybackQuality?: () => { totalVideoFrames: number; droppedVideoFrames: number };
  webkitDecodedFrameCount?: number;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  addEventListener(type: "timeupdate" | "loadeddata" | "canplay" | "playing", listener: EventListener): void;
  removeEventListener(type: "timeupdate" | "loadeddata" | "canplay" | "playing", listener: EventListener): void;
}

export const VIDEO_PLAYBACK_PROGRESS_POLL_MS = 250;

export interface VideoPlaybackProgressScheduler {
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}

const browserPlaybackProgressScheduler: VideoPlaybackProgressScheduler = {
  setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
  clearInterval: handle => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
};

export function watchVideoPlaybackProgress(
  video: VideoPlaybackProgressVideo,
  onSample: (displayedFrames: number) => void,
  scheduler: VideoPlaybackProgressScheduler = browserPlaybackProgressScheduler,
): () => void {
  let stopped = false;
  let lastDisplayedFrames = -1;
  const sample = () => {
    if (stopped || video.paused || video.ended || video.seeking || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return;
    let displayedFrames: number | undefined;
    try {
      const quality = video.getVideoPlaybackQuality?.();
      if (quality) {
        const { totalVideoFrames, droppedVideoFrames } = quality;
        if (Number.isSafeInteger(totalVideoFrames) && Number.isSafeInteger(droppedVideoFrames) && droppedVideoFrames >= 0 && totalVideoFrames >= droppedVideoFrames) {
          displayedFrames = totalVideoFrames - droppedVideoFrames;
        }
      }
    } catch { }
    if (displayedFrames === undefined) {
      try {
        const legacyDecodedFrames = video.webkitDecodedFrameCount;
        if (typeof legacyDecodedFrames === "number" && Number.isSafeInteger(legacyDecodedFrames) && legacyDecodedFrames >= 0) displayedFrames = legacyDecodedFrames;
      } catch { return; }
    }
    if (displayedFrames === undefined || displayedFrames === lastDisplayedFrames) return;
    lastDisplayedFrames = displayedFrames;
    try { onSample(displayedFrames); } catch { return; }
  };
  const progressEvents = ["timeupdate", "loadeddata", "canplay", "playing"] as const;
  for (const eventType of progressEvents) video.addEventListener(eventType, sample);
  sample();
  let pollHandle: unknown;
  try { pollHandle = scheduler.setInterval(sample, VIDEO_PLAYBACK_PROGRESS_POLL_MS); } catch { pollHandle = undefined; }
  return () => {
    stopped = true;
    if (pollHandle !== undefined) {
      try { scheduler.clearInterval(pollHandle); } catch { /* Best-effort cleanup. */ }
      pollHandle = undefined;
    }
    for (const eventType of progressEvents) video.removeEventListener(eventType, sample);
  };
}

export const VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS = 2_000;

export interface VideoFrameCallbackSilenceScheduler {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VideoFrameCallbackSilenceWatch {
  noteCallback(): void;
  stop(): void;
}

const browserSilenceScheduler: VideoFrameCallbackSilenceScheduler = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export function watchVideoFrameCallbackSilence(
  onSilence: () => void,
  scheduler: VideoFrameCallbackSilenceScheduler = browserSilenceScheduler,
): VideoFrameCallbackSilenceWatch {
  let stopped = false;
  let lastCallbackAt = scheduler.now();
  let timer: unknown;
  let timerPending = false;
  let timerGeneration = 0;
  let timerUnavailable = false;

  const checkSilence = (generation: number) => {
    if (generation !== timerGeneration) return;
    timerPending = false;
    if (stopped) return;
    const elapsed = scheduler.now() - lastCallbackAt;
    if (!Number.isFinite(elapsed) || elapsed < 0) {
      lastCallbackAt = scheduler.now();
      schedule();
    } else if (elapsed >= VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS) {
      try { onSilence(); } catch { if (!stopped) schedule(); }
    } else {
      schedule(VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS - elapsed);
    }
  };
  const clearPendingTimer = () => {
    if (!timerPending) return;
    try { scheduler.clearTimeout(timer); } catch { }
    timerPending = false;
    timer = undefined;
  };
  const schedule = (delayMs = VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS) => {
    if (stopped || timerUnavailable) return;
    clearPendingTimer();
    const generation = ++timerGeneration;
    timerPending = true;
    try {
      timer = scheduler.setTimeout(() => checkSilence(generation), delayMs);
    } catch {
      timer = undefined;
      timerPending = false;
      timerUnavailable = true;
      try { onSilence(); } catch { }
    }
  };

  schedule();
  return {
    noteCallback() {
      if (stopped) return;
      const now = scheduler.now();
      if (!Number.isFinite(now) || now < 0) return;
      lastCallbackAt = now;
      schedule();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      timerGeneration++;
      clearPendingTimer();
    },
  };
}

export function isCurrentVideoPresentation(
  observedRevision: number,
  currentRevision: number,
  observedStream: object | null,
  currentStream: object | null,
): boolean {
  return observedRevision === currentRevision && observedStream === currentStream;
}

/** Measures WebView video-frame callbacks. It does not measure panel scanout or input-to-photon delay. */
export class VideoPresentationWindow {
  private readonly sampleTimes = new Float64Array(PRESENTATION_WINDOW_SAMPLES);
  private readonly frameCounts = new Float64Array(PRESENTATION_WINDOW_SAMPLES);
  private sampleCount = 0;
  private nextSample = 0;
  private lastSummaryAt = -Infinity;

  add(at: number, presentedFrames: number): VideoPresentationSummary | undefined {
    if (!Number.isFinite(at) || at < 0 || !Number.isSafeInteger(presentedFrames) || presentedFrames < 0) return undefined;
    const previousIndex = (this.nextSample + PRESENTATION_WINDOW_SAMPLES - 1) % PRESENTATION_WINDOW_SAMPLES;
    if (this.sampleCount > 0) {
      const previousTime = this.sampleTimes[previousIndex];
      const previousFrameCount = this.frameCounts[previousIndex];
      if (at <= previousTime || presentedFrames <= previousFrameCount) {
        if (at <= previousTime || presentedFrames < previousFrameCount) this.clearSamples();
        if (presentedFrames <= previousFrameCount) return undefined;
      }
    }
    if (presentedFrames < 1) return undefined;
    this.sampleTimes[this.nextSample] = at;
    this.frameCounts[this.nextSample] = presentedFrames;
    this.nextSample = (this.nextSample + 1) % PRESENTATION_WINDOW_SAMPLES;
    this.sampleCount = Math.min(PRESENTATION_WINDOW_SAMPLES, this.sampleCount + 1);
    while (this.sampleCount > 0 && at - this.sampleTimes[this.oldestSampleIndex()] > PRESENTATION_WINDOW_MS) this.sampleCount--;
    if (at - this.lastSummaryAt < SUMMARY_INTERVAL_MS) return undefined;
    const summary = this.snapshot(at);
    if (summary) this.lastSummaryAt = at;
    return summary;
  }

  reset(): void { this.clearSamples(); this.lastSummaryAt = -Infinity; }

  private clearSamples() { this.sampleCount = 0; this.nextSample = 0; }

  private oldestSampleIndex() { return (this.nextSample + PRESENTATION_WINDOW_SAMPLES - this.sampleCount) % PRESENTATION_WINDOW_SAMPLES; }

  private snapshot(now: number): VideoPresentationSummary | undefined {
    if (this.sampleCount < MIN_PRESENTATION_SAMPLES) return undefined;
    const firstIndex = this.oldestSampleIndex();
    const lastIndex = (this.nextSample + PRESENTATION_WINDOW_SAMPLES - 1) % PRESENTATION_WINDOW_SAMPLES;
    const elapsed = this.sampleTimes[lastIndex] - this.sampleTimes[firstIndex];
    const presentedFrames = this.frameCounts[lastIndex] - this.frameCounts[firstIndex];
    if (elapsed <= 0 || presentedFrames <= 0 || now - this.sampleTimes[lastIndex] > 500) return undefined;
    const intervals = new Float64Array(this.sampleCount - 1);
    for (let index = 1; index < this.sampleCount; index++) {
      const current = (firstIndex + index) % PRESENTATION_WINDOW_SAMPLES;
      const previous = (current + PRESENTATION_WINDOW_SAMPLES - 1) % PRESENTATION_WINDOW_SAMPLES;
      intervals[index - 1] = this.sampleTimes[current] - this.sampleTimes[previous];
    }
    intervals.sort();
    return {
      samples: intervals.length,
      presentedFrames,
      fps: Math.round(presentedFrames * 1000 / elapsed * 10) / 10,
      intervalP50Ms: percentileSorted(intervals, .5),
      intervalP95Ms: percentileSorted(intervals, .95),
      ...(intervals.length >= MIN_P99_PRESENTATION_SAMPLES ? { intervalP99Ms: percentileSorted(intervals, .99) } : {}),
      ...(intervals.length >= MIN_MAX_PRESENTATION_SAMPLES ? { intervalMaxMs: Math.round(intervals[intervals.length - 1] * 10) / 10 } : {}),
    };
  }
}

function percentileSorted(values: ArrayLike<number>, fraction: number): number {
  return Math.round(values[Math.max(0, Math.ceil(values.length * fraction) - 1)] * 10) / 10;
}
