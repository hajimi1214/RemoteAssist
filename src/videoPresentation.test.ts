import assert from "node:assert/strict";
import test from "node:test";
import { cancelVideoPresentationCallback, isCurrentVideoPresentation, PRESENTATION_WINDOW_SAMPLES, requestVideoPresentationCallback, VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS, VIDEO_PLAYBACK_PROGRESS_POLL_MS, VideoPresentationWindow, watchVideoFrameCallbackSilence, watchVideoPlaybackProgress } from "./videoPresentation.ts";
import type { VideoPlaybackProgressVideo } from "./videoPresentation.ts";

test("a valid but silent frame callback reaches the bounded playback fallback and can resume", () => {
  let now = 0;
  let nextHandle = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler = {
    now: () => now,
    setTimeout(callback: () => void, delayMs: number) {
      const handle = ++nextHandle;
      timers.set(handle, { at: now + delayMs, callback });
      return handle;
    },
    clearTimeout(handle: unknown) { timers.delete(handle as number); },
    advanceBy(durationMs: number) {
      const target = now + durationMs;
      while (true) {
        const next = [...timers.entries()].sort((left, right) => left[1].at - right[1].at)[0];
        if (!next || next[1].at > target) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].callback();
      }
      now = target;
    },
  };
  const fallbacks: number[] = [];
  assert.equal(requestVideoPresentationCallback({ requestVideoFrameCallback: () => 1 }, () => {}), 1);
  const watch = watchVideoFrameCallbackSilence(() => fallbacks.push(now), scheduler);
  scheduler.advanceBy(VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS - 1);
  assert.deepEqual(fallbacks, []);
  scheduler.advanceBy(1);
  assert.deepEqual(fallbacks, [VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS]);
  watch.noteCallback();
  scheduler.advanceBy(VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS - 1);
  assert.equal(fallbacks.length, 1);
  scheduler.advanceBy(1);
  assert.deepEqual(fallbacks, [VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS, VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS * 2]);
  watch.stop();
  scheduler.advanceBy(VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS * 2);
  assert.equal(fallbacks.length, 2);
});

test("presentation windows reject negative callback timestamps", () => {
  const window = new VideoPresentationWindow();
  assert.equal(window.add(-1, 1), undefined);
  assert.equal(window.add(0, 1), undefined);
});

test("presentation observer failures do not escape the frame callback", () => {
  let frameCallback: ((now: number, metadata: { presentedFrames: number }) => void) | undefined;
  const handle = requestVideoPresentationCallback({
    requestVideoFrameCallback(callback) { frameCallback = callback; return 1; },
  }, () => { throw new Error("observer failed"); });
  assert.equal(handle, 1);
  assert.doesNotThrow(() => frameCallback?.(1, { presentedFrames: 1 }));
});

test("silence monitoring enters playback fallback once when a scheduler cannot create timers", () => {
  let fallbacks = 0;
  const watch = watchVideoFrameCallbackSilence(() => { fallbacks++; }, {
    now: () => 0,
    setTimeout: () => { throw new Error("timer unavailable"); },
    clearTimeout: () => {},
  });
  watch.noteCallback();
  watch.noteCallback();
  assert.equal(fallbacks, 1, "timer failure immediately switches to the existing playback-progress fallback without a retry loop");
  watch.stop();
});

test("a failing silence fallback callback keeps the monitor retryable", () => {
  let now = 0;
  let nextHandle = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler = {
    now: () => now,
    setTimeout(callback: () => void, delayMs: number) {
      const handle = ++nextHandle;
      timers.set(handle, { at: now + delayMs, callback });
      return handle;
    },
    clearTimeout(handle: unknown) { timers.delete(handle as number); },
    advanceBy(durationMs: number) {
      const target = now + durationMs;
      while (true) {
        const next = [...timers.entries()].sort((left, right) => left[1].at - right[1].at)[0];
        if (!next || next[1].at > target) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].callback();
      }
      now = target;
    },
  };
  let attempts = 0;
  const watch = watchVideoFrameCallbackSilence(() => {
    attempts++;
    if (attempts === 1) throw new Error("fallback setup failed");
  }, scheduler);
  scheduler.advanceBy(VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS);
  assert.equal(attempts, 1);
  scheduler.advanceBy(VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS);
  assert.equal(attempts, 2);
  watch.stop();
});

test("a stale silence timer cannot trigger fallback after a newer callback reschedules it", () => {
  let now = 0;
  let nextHandle = 0;
  const timers = new Map<number, () => void>();
  const scheduler = {
    now: () => now,
    setTimeout(callback: () => void) {
      const handle = ++nextHandle;
      timers.set(handle, callback);
      return handle;
    },
    clearTimeout() {},
  };
  const fallbacks: number[] = [];
  const watch = watchVideoFrameCallbackSilence(() => fallbacks.push(now), scheduler);
  const staleTimer = timers.get(1)!;
  now = 100;
  watch.noteCallback();
  staleTimer();
  assert.deepEqual(fallbacks, []);
  now = VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS + 100;
  timers.get(2)!();
  assert.deepEqual(fallbacks, [now]);
  watch.stop();
});

test("silence monitoring tolerates timer cancellation failure and keeps newer callbacks current",()=>{
  let now=0;
  const callbacks=new Map<number,()=>void>();
  let nextHandle=0;
  const fallbacks:number[]=[];
  const watch=watchVideoFrameCallbackSilence(()=>fallbacks.push(now),{
    now:()=>now,
    setTimeout(callback){const handle=++nextHandle;callbacks.set(handle,callback);return handle;},
    clearTimeout(){throw new Error("timer cancellation unavailable");},
  });
  const stale=callbacks.get(1)!;
  now=100;
  assert.doesNotThrow(()=>watch.noteCallback());
  stale();
  assert.deepEqual(fallbacks,[],"the uncleared older timer cannot win over the newer callback generation");
  now=VIDEO_FRAME_CALLBACK_SILENCE_TIMEOUT_MS+100;
  callbacks.get(2)!();
  assert.deepEqual(fallbacks,[now]);
  assert.doesNotThrow(()=>watch.stop());
});

test("playback fallback samples playback progress events while usable video is playing and stops cleanly", () => {
  const listeners = new Map<string, EventListener>();
  let quality = { totalVideoFrames: 10, droppedVideoFrames: 2 };
  const video: VideoPlaybackProgressVideo = {
    getVideoPlaybackQuality: () => quality, readyState: 2, videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, seeking: false,
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) { assert.equal(listeners.get(type), callback); listeners.delete(type); },
  };
  const samples: number[] = [];
  const stop = watchVideoPlaybackProgress(video, displayedFrames => samples.push(displayedFrames));
  assert.deepEqual(samples, [8], "the fallback samples an already-present frame immediately");
  const queuedListener = listeners.get("timeupdate")!;
  queuedListener({} as Event);
  assert.deepEqual(samples, [8], "a duplicate timeupdate does not repeat the displayed-frame baseline");
  quality.totalVideoFrames = 11;
  queuedListener({} as Event);
  assert.deepEqual(samples, [8, 9]);
  for (const blocked of [{ paused: true }, { seeking: true }, { ended: true }, { readyState: 1 }, { videoWidth: 0 }, { videoHeight: 0 }]) {
    Object.assign(video, { paused: false, seeking: false, ended: false, readyState: 2, videoWidth: 1920, videoHeight: 1080 }, blocked);
    queuedListener({} as Event);
    assert.deepEqual(samples, [8, 9], "non-playing samples cannot report progress");
  }
  video.videoWidth = 1920;
  video.videoHeight = 1080;
  for (const invalid of [{ totalVideoFrames: Number.NaN, droppedVideoFrames: 0 }, { totalVideoFrames: 1, droppedVideoFrames: -1 }, { totalVideoFrames: 1, droppedVideoFrames: 2 }]) {
    quality = invalid;
    queuedListener({} as Event);
    assert.deepEqual(samples, [8, 9], "invalid counters cannot report progress");
  }
  video.getVideoPlaybackQuality = () => { throw new Error("unsupported"); };
  queuedListener({} as Event);
  delete video.getVideoPlaybackQuality;
  queuedListener({} as Event);
  assert.deepEqual(samples, [8, 9], "unavailable playback-quality APIs cannot supply frame evidence");
  stop();
  assert.equal(listeners.size, 0);
  video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 20, droppedVideoFrames: 0 });
  queuedListener({} as Event);
  assert.deepEqual(samples, [8, 9], "a queued event cannot report progress after cleanup");
});

test("playback fallback uses safe legacy decoded-frame counts when the standard API is missing", () => {
  const listeners = new Map<string, EventListener>();
  const decodedFrames = -1;
  const video: VideoPlaybackProgressVideo = {
    webkitDecodedFrameCount: decodedFrames, readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, ended: false, seeking: false,
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) { if (listeners.get(type) === callback) listeners.delete(type); },
  };
  const samples: number[] = [];
  const stop = watchVideoPlaybackProgress(video, frames => samples.push(frames));
  const timeupdate = listeners.get("timeupdate")!;
  assert.deepEqual(samples, [], "negative legacy counters are ignored");
  video.webkitDecodedFrameCount = 4.5;
  timeupdate({} as Event);
  assert.deepEqual(samples, [], "fractional legacy counters are ignored");
  video.webkitDecodedFrameCount = Number.MAX_SAFE_INTEGER + 1;
  timeupdate({} as Event);
  assert.deepEqual(samples, [], "unsafe legacy counters are ignored");
  video.webkitDecodedFrameCount = 4;
  timeupdate({} as Event);
  timeupdate({} as Event);
  assert.deepEqual(samples, [4], "only a safe changed legacy counter is reported");
  video.webkitDecodedFrameCount = 5;
  timeupdate({} as Event);
  assert.deepEqual(samples, [4, 5]);
  stop();
});

test("playback fallback uses legacy decoded-frame progress when the standard API throws", () => {
  const listeners = new Map<string, EventListener>();
  const video: VideoPlaybackProgressVideo = {
    getVideoPlaybackQuality() { throw new Error("unsupported"); },
    webkitDecodedFrameCount: 7, readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, ended: false, seeking: false,
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) { if (listeners.get(type) === callback) listeners.delete(type); },
  };
  const samples: number[] = [];
  const stop = watchVideoPlaybackProgress(video, frames => samples.push(frames));
  assert.deepEqual(samples, [7]);
  video.webkitDecodedFrameCount = 8;
  listeners.get("timeupdate")?.({} as Event);
  assert.deepEqual(samples, [7, 8]);
  stop();
});

test("playback fallback prefers valid standard counters over the legacy counter", () => {
  const listeners = new Map<string, EventListener>();
  let quality = { totalVideoFrames: 12, droppedVideoFrames: 3 };
  const video: VideoPlaybackProgressVideo = {
    getVideoPlaybackQuality: () => quality, webkitDecodedFrameCount: 40,
    readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, ended: false, seeking: false,
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) { if (listeners.get(type) === callback) listeners.delete(type); },
  };
  const samples: number[] = [];
  const stop = watchVideoPlaybackProgress(video, frames => samples.push(frames));
  assert.deepEqual(samples, [9]);
  video.webkitDecodedFrameCount = 41;
  listeners.get("timeupdate")?.({} as Event);
  assert.deepEqual(samples, [9], "legacy changes cannot double-count valid standard observations");
  quality = { totalVideoFrames: 13, droppedVideoFrames: 3 };
  listeners.get("timeupdate")?.({} as Event);
  assert.deepEqual(samples, [9, 10]);
  stop();
});

test("a playback observer failure does not escape the media event callback", () => {
  const listeners = new Map<string, EventListener>();
  let quality = { totalVideoFrames: 3, droppedVideoFrames: 0 };
  const video: VideoPlaybackProgressVideo = {
    getVideoPlaybackQuality: () => quality, readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, ended: false, seeking: false,
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type, callback) { listeners.delete(type); },
  };
  let calls = 0;
  const samples: number[] = [];
  const stop = watchVideoPlaybackProgress(video, displayedFrames => {
    calls++;
    if (calls === 1) throw new Error("observer failed");
    samples.push(displayedFrames);
  });
  quality = { totalVideoFrames: 4, droppedVideoFrames: 0 };
  listeners.get("timeupdate")?.({} as Event);
  assert.deepEqual(samples, [4]);
  stop();
});

test("playback fallback responds to canplay before the next timeupdate",()=>{
  const listeners=new Map<string,EventListener>();
  const video:VideoPlaybackProgressVideo={
    getVideoPlaybackQuality:()=>({totalVideoFrames:4,droppedVideoFrames:0}),
    readyState:1,videoWidth:0,videoHeight:0,paused:false,ended:false,seeking:false,
    addEventListener(type,listener){listeners.set(type,listener);},
    removeEventListener(type,listener){if(listeners.get(type)===listener)listeners.delete(type);},
  };
  const samples:number[]=[];
  const stop=watchVideoPlaybackProgress(video,frames=>samples.push(frames));
  assert.deepEqual(samples,[]);
  video.readyState=2;video.videoWidth=1280;video.videoHeight=720;
  listeners.get("canplay")?.({} as Event);
  assert.deepEqual(samples,[4]);
  stop();
});

test("playback fallback polls frame progress when media events stay silent", () => {
  let poll: (() => void) | undefined;
  let cleared = false;
  let quality = { totalVideoFrames: 4, droppedVideoFrames: 0 };
  const video: VideoPlaybackProgressVideo = {
    getVideoPlaybackQuality: () => quality,
    readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, ended: false, seeking: false,
    addEventListener() {}, removeEventListener() {},
  };
  const stop = watchVideoPlaybackProgress(video, frames => {
    if (frames === 4) return;
    assert.equal(frames, 5);
  }, {
    setInterval(callback, delayMs) { assert.equal(delayMs, VIDEO_PLAYBACK_PROGRESS_POLL_MS); poll = callback; return 1; },
    clearInterval(handle) { assert.equal(handle, 1); cleared = true; },
  });
  quality = { totalVideoFrames: 5, droppedVideoFrames: 0 };
  poll?.();
  stop();
  assert.equal(cleared, true);
  quality = { totalVideoFrames: 6, droppedVideoFrames: 0 };
  poll?.();
});

test("presentation callback registration failures are contained and invalid handles are ignored",()=>{
  const callback=()=>{};
  assert.equal(requestVideoPresentationCallback({},callback),undefined);
  assert.equal(requestVideoPresentationCallback({requestVideoFrameCallback:()=>{throw new Error("temporarily unavailable");}},callback),undefined);
  assert.equal(requestVideoPresentationCallback({requestVideoFrameCallback:()=>Number.NaN},callback),undefined);
  assert.equal(requestVideoPresentationCallback({requestVideoFrameCallback:()=>0},callback),0);
});

test("presentation callback cleanup contains stale cancellation handles",()=>{
  const cancelled:number[]=[];
  cancelVideoPresentationCallback({cancelVideoFrameCallback:handle=>cancelled.push(handle)},7);
  cancelVideoPresentationCallback({cancelVideoFrameCallback:()=>{throw new Error("stale callback");}},8);
  cancelVideoPresentationCallback({},9);
  cancelVideoPresentationCallback({cancelVideoFrameCallback:handle=>cancelled.push(handle)},Number.NaN);
  assert.deepEqual(cancelled,[7]);
});

test("a presentation callback belongs only to its captured stream revision",()=>{
  const original={id:"original-stream"};
  const replacement={id:"replacement-stream"};
  assert.equal(isCurrentVideoPresentation(3,3,original,original),true);
  assert.equal(isCurrentVideoPresentation(3,4,original,original),false);
  assert.equal(isCurrentVideoPresentation(3,3,original,replacement),false);
});

test("presentation callback samples report cadence and a bounded tail distribution", () => {
  const window = new VideoPresentationWindow();
  let sample;
  for (let frame = 0; frame < 10; frame++) sample = window.add(frame * 16, frame + 1) ?? sample;
  assert.deepEqual(sample, {
    samples: 9, presentedFrames: 9, fps: 62.5,
    intervalP50Ms: 16, intervalP95Ms: 16
  });
  for (let frame = 10; frame < 72; frame++) sample = window.add(frame * 16, frame + 1) ?? sample;
  assert.equal(sample.samples,9,"summary work stays below one update per second");
  sample = window.add(1152,73);
  assert.equal(sample?.samples,72);
});

test("presentation counters reset, stale samples, and malformed callbacks do not invent measurements", () => {
  const window = new VideoPresentationWindow();
  assert.equal(window.add(Number.NaN, 1), undefined);
  assert.equal(window.add(0, 0), undefined);
  for (let frame = 0; frame < 10; frame++) window.add(frame * 16, frame + 1);
  assert.equal(window.add(160, 10), undefined);
  for (let frame = 0; frame < 10; frame++) window.add(1000 + frame * 16, frame + 1);
  assert.equal(window.add(1160, 11)?.fps, 62.5);
  window.reset();
  assert.equal(window.add(2000, 1), undefined);
});

test("presentation window stays bounded and drops measurements after callbacks stop", () => {
  const window = new VideoPresentationWindow();
  let sample;
  for (let frame = 0; frame < 500; frame++) sample = window.add(frame * 4, frame + 1) ?? sample;
  assert.ok(sample);
  assert.ok(sample.samples <= 300);
  assert.ok(sample.intervalP99Ms != null && sample.intervalMaxMs != null);
  assert.equal(window.add(5000, 501), undefined);
});

test("longest presentation interval remains available below the P99 sample threshold",()=>{
  const window=new VideoPresentationWindow();
  let sample;
  let now=0;
  for(let frame=0;frame<36;frame++){
    now+=frame===20?500:33.3;
    sample=window.add(now,frame+1)??sample;
  }
  assert.ok(sample?.samples!=null&&sample.samples>=20&&sample.samples<100);
  assert.equal(sample?.intervalP99Ms,undefined);
  assert.equal(sample?.intervalMaxMs,500);
});

test("presentation sample ring stays fixed-size and reclaims expired entries during long sessions", () => {
  const window = new VideoPresentationWindow();
  const storage = window as unknown as { sampleTimes: Float64Array; frameCounts: Float64Array; sampleCount: number };
  const times = storage.sampleTimes;
  const frameCounts = storage.frameCounts;
  for (let frame = 0; frame < 20_000; frame++) {
    window.add(frame * 16, frame + 1);
  }
  assert.ok(storage.sampleCount <= PRESENTATION_WINDOW_SAMPLES);
  assert.equal(storage.sampleCount, 126, "only the two-second window of 60 fps observations stays live");
  assert.equal(storage.sampleTimes, times, "timestamps use fixed storage rather than growing sample objects");
  assert.equal(storage.frameCounts, frameCounts, "frame counters use the same fixed-size ring");
  assert.equal(storage.sampleTimes.length, PRESENTATION_WINDOW_SAMPLES);
  assert.equal(storage.frameCounts.length, PRESENTATION_WINDOW_SAMPLES);
});
