import assert from "node:assert/strict";
import test from "node:test";
import { createVideoReadiness, FIRST_FRAME_TIMEOUT_MS, FIRST_FRAME_TIMEOUT_MESSAGE, requestVideoPlayback, requestVideoPlaybackWhenMetadata, watchForFirstVideoFrame } from "./videoReadiness.ts";

test("reports a successful user-initiated playback request", async () => {
  let calls = 0;
  const video = { play: async () => { calls += 1; } };
  assert.equal(await requestVideoPlayback(video), true);
  assert.equal(calls, 1);
});

test("turns a rejected playback request into a safe failure result", async () => {
  const video = { play: async () => { throw new DOMException("autoplay blocked", "NotAllowedError"); } };
  assert.equal(await requestVideoPlayback(video), false);
});

function mockPlaybackVideo(play: () => Promise<void>, readyState = 0) {
  let metadataListener: EventListener | undefined;
  let currentReadyState = readyState;
  const video = {
    srcObject: {} as MediaStream,
    get readyState() { return currentReadyState; },
    play,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { metadataListener = listener as EventListener; },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (metadataListener === listener) metadataListener = undefined;
    }
  } as unknown as HTMLVideoElement;
  return {
    video,
    swapSource: () => { video.srcObject = {} as MediaStream; },
    fireMetadata: () => {
      currentReadyState = 1;
      metadataListener?.(new Event("loadedmetadata"));
    }
  };
}

test("requests playback once when source metadata becomes available", async () => {
  let calls = 0;
  const mock = mockPlaybackVideo(async () => { calls += 1; });
  const result = new Promise<boolean>(resolve => requestVideoPlaybackWhenMetadata(mock.video, resolve));
  assert.equal(calls, 0);
  mock.fireMetadata();
  mock.fireMetadata();
  assert.equal(await result, true);
  assert.equal(calls, 1);
});

test("requests playback immediately when source metadata is already available", async () => {
  let calls = 0;
  const mock = mockPlaybackVideo(async () => { calls += 1; }, 1);
  const result = new Promise<boolean>(resolve => requestVideoPlaybackWhenMetadata(mock.video, resolve));
  assert.equal(await result, true);
  assert.equal(calls, 1);
});

test("retries playback once when the video source is replaced", async () => {
  let calls = 0;
  const mock = mockPlaybackVideo(async () => { calls += 1; });
  const stop = requestVideoPlaybackWhenMetadata(mock.video, () => {});
  mock.fireMetadata();
  mock.swapSource();
  mock.fireMetadata();
  assert.equal(calls, 2);
  stop();
});

test("reports an early metadata-triggered playback rejection immediately", async () => {
  const mock = mockPlaybackVideo(async () => { throw new DOMException("autoplay blocked", "NotAllowedError"); });
  const result = new Promise<boolean>(resolve => requestVideoPlaybackWhenMetadata(mock.video, resolve));
  mock.fireMetadata();
  assert.equal(await result, false);
});

test("a playback result observer failure does not create an unhandled recovery rejection", async () => {
  const mock = mockPlaybackVideo(async () => {});
  let calls = 0;
  const stop = requestVideoPlaybackWhenMetadata(mock.video, () => { calls++; throw new Error("observer failed"); });
  mock.fireMetadata();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  stop();
});

test("ignores metadata-triggered playback results after the watcher stops", async () => {
  let settlePlayback!: () => void;
  const mock = mockPlaybackVideo(() => new Promise<void>(resolve => { settlePlayback = resolve; }));
  let results = 0;
  const stop = requestVideoPlaybackWhenMetadata(mock.video, () => results++);
  mock.fireMetadata();
  stop();
  settlePlayback();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(results, 0);
});

test("a stale initial playback rejection cannot replace a successful manual retry", async () => {
  let rejectInitial!: (error: Error) => void;
  let calls = 0;
  const mock = mockPlaybackVideo(() => {
    calls += 1;
    return calls === 1
      ? new Promise<void>((_resolve, reject) => { rejectInitial = reject; })
      : Promise.resolve();
  });
  const results: boolean[] = [];
  const stopInitial = requestVideoPlaybackWhenMetadata(mock.video, played => results.push(played));
  mock.fireMetadata();
  stopInitial();
  assert.equal(await requestVideoPlayback(mock.video), true);
  rejectInitial(new DOMException("stale autoplay rejection", "NotAllowedError"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results, []);
});

test("a pending playback result from an old source is ignored after replacement", async () => {
  const resolvers: (() => void)[] = [];
  let calls = 0;
  const mock = mockPlaybackVideo(() => {
    calls++;
    return new Promise<void>(resolve => { resolvers.push(resolve); });
  });
  const results: boolean[] = [];
  const stop = requestVideoPlaybackWhenMetadata(mock.video, played => results.push(played));
  mock.fireMetadata();
  mock.swapSource();
  mock.fireMetadata();
  assert.equal(calls, 2);
  resolvers[0]!();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results, []);
  stop();
});

test("a first-frame observer failure does not escape the media callback", () => {
  const mock = mockVideo();
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  assert.doesNotThrow(() => watchForFirstVideoFrame(mock.video, () => { throw new Error("observer failed"); }));
});

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    setTimeout(callback: () => void, delay: number) {
      const id = ++nextId;
      timers.set(id, { at: now + delay, callback });
      return id;
    },
    clearTimeout(id: number) { timers.delete(id); },
    advance(delay: number) {
      now += delay;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    }
  };
}

function withFakeClock<T>(run: (clock: ReturnType<typeof fakeClock>) => T): T {
  const clock = fakeClock();
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = clock.setTimeout as typeof setTimeout;
  globalThis.clearTimeout = clock.clearTimeout as typeof clearTimeout;
  try { return run(clock); }
  finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

function mockVideo(hasFrameCallback = false) {
  let loadedData: (() => void) | undefined;
  let nextHandle = 0;
  const callbacks = new Map<number, () => void>();
  const video = {
    srcObject: {},
    videoWidth: 0,
    videoHeight: 0,
    readyState: 2,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { loadedData = listener as unknown as () => void; },
    removeEventListener: () => { loadedData = undefined; },
    ...(hasFrameCallback ? {
      requestVideoFrameCallback: (callback: () => void) => { const id = ++nextHandle; callbacks.set(id, callback); return id; },
      cancelVideoFrameCallback: (id: number) => { callbacks.delete(id); }
    } : {})
  } as unknown as HTMLVideoElement;
  return {
    video,
    callbacks,
    fireLoadedData: () => loadedData?.(),
    frame: () => {
      const entry = callbacks.entries().next().value as [number, () => void] | undefined;
      if (!entry) throw new Error("no video frame callback scheduled");
      callbacks.delete(entry[0]);
      entry[1]();
    },
    pendingFrame: () => callbacks.values().next().value as (() => void) | undefined,
    swapSource: () => { video.srcObject = {}; }
  };
}

test("waits until ten seconds before showing the fixed first-frame hint", () => withFakeClock(clock => {
  const states: string[] = [];
  const readiness = createVideoReadiness(state => states.push(state));
  readiness.start();
  clock.advance(FIRST_FRAME_TIMEOUT_MS - 1);
  assert.deepEqual(states, ["waiting"]);
  clock.advance(1);
  assert.deepEqual(states, ["waiting", "timed-out"]);
  assert.equal(FIRST_FRAME_TIMEOUT_MESSAGE, "尚未收到电脑画面，请检查电脑端是否仍在共享及双方网络；可以继续等待，或断开后重试");
}));

test("a readiness observer failure does not stop timeout and ready transitions", () => withFakeClock(clock => {
  let calls = 0;
  const readiness = createVideoReadiness(() => {
    calls++;
    if (calls === 1) throw new Error("observer failed");
  });
  const session = readiness.start();
  clock.advance(FIRST_FRAME_TIMEOUT_MS);
  assert.equal(readiness.getState(), "timed-out");
  assert.equal(readiness.markReady(session), true);
  assert.equal(calls, 3);
}));

test("a late first frame clears the hint and remains ready", () => withFakeClock(clock => {
  const states: string[] = [];
  const readiness = createVideoReadiness(state => states.push(state));
  const session = readiness.start();
  clock.advance(FIRST_FRAME_TIMEOUT_MS);
  assert.equal(readiness.markReady(session), true);
  clock.advance(FIRST_FRAME_TIMEOUT_MS);
  assert.deepEqual(states, ["waiting", "timed-out", "ready"]);
}));

test("a static desktop stays ready without a frame-rate timeout", () => withFakeClock(clock => {
  const states: string[] = [];
  const readiness = createVideoReadiness(state => states.push(state));
  const session = readiness.start();
  readiness.markReady(session);
  clock.advance(FIRST_FRAME_TIMEOUT_MS * 3);
  assert.deepEqual(states, ["waiting", "ready"]);
}));

test("stopped session callbacks and timers cannot change a later session", () => withFakeClock(clock => {
  const states: string[] = [];
  const readiness = createVideoReadiness(state => states.push(state));
  const previous = readiness.start();
  readiness.stop();
  const current = readiness.start();
  assert.equal(readiness.markReady(previous), false);
  clock.advance(FIRST_FRAME_TIMEOUT_MS);
  assert.equal(readiness.markReady(current), true);
  assert.deepEqual(states, ["waiting", "waiting", "timed-out", "ready"]);
}));

test("a newer playback attempt invalidates a pending older result", () => withFakeClock(() => {
  const readiness = createVideoReadiness(() => {});
  const first = readiness.start();
  const retry = readiness.start();
  assert.equal(readiness.isCurrent(first), false);
  assert.equal(readiness.isCurrent(retry), true);
  readiness.stop();
  assert.equal(readiness.isCurrent(retry), false);
}));

test("prefers presented-frame callbacks and waits for nonzero video dimensions", () => {
  const mock = mockVideo(true);
  let frames = 0;
  const stop = watchForFirstVideoFrame(mock.video, () => frames++);
  mock.fireLoadedData();
  assert.equal(frames, 0);
  mock.frame();
  assert.equal(frames, 0);
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  mock.frame();
  assert.equal(frames, 1);
  stop();
  assert.equal(mock.callbacks.size, 0);
});

test("a stale frame-callback cancellation failure cannot block first-frame readiness", () => {
  const mock = mockVideo(true);
  let frames = 0;
  mock.video.cancelVideoFrameCallback = () => { throw new Error("stale callback handle"); };
  const stop = watchForFirstVideoFrame(mock.video, () => frames++);
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  assert.doesNotThrow(() => mock.frame());
  assert.equal(frames, 1);
  assert.doesNotThrow(stop);
});

test("an already presented current frame marks the session ready without registering a callback", () => {
  const mock = mockVideo(true);
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  let frames = 0;
  watchForFirstVideoFrame(mock.video, () => frames++);
  assert.equal(frames, 1);
  assert.equal(mock.callbacks.size, 0);
});

test("a video-frame callback delivered after cleanup is ignored", () => {
  const mock = mockVideo(true);
  let frames = 0;
  const stop = watchForFirstVideoFrame(mock.video, () => frames++);
  const staleCallback = mock.pendingFrame();
  assert.ok(staleCallback);
  stop();
  staleCallback();
  assert.equal(frames, 0);
});

test("a callback from a replaced video source cannot mark the old frame as ready", () => {
  const mock = mockVideo(true);
  let frames = 0;
  const stop = watchForFirstVideoFrame(mock.video, () => frames++);
  assert.ok(mock.pendingFrame());
  mock.swapSource();
  mock.frame();
  assert.equal(frames, 0);
  assert.equal(mock.callbacks.size, 1);
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  mock.frame();
  assert.equal(frames, 1);
  stop();
});

test("loadeddata fallback waits for usable data after a source replacement", () => {
  const mock = mockVideo();
  let frames = 0;
  mock.video.readyState = 1;
  const stop = watchForFirstVideoFrame(mock.video, () => frames++);
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  mock.swapSource();
  mock.fireLoadedData();
  assert.equal(frames, 0);
  mock.video.readyState = 2;
  mock.fireLoadedData();
  assert.equal(frames, 1);
  stop();
});

test("loadeddata fallback requires current data and nonzero dimensions", () => {
  const mock = mockVideo();
  let frames = 0;
  mock.video.readyState = 1;
  const stop = watchForFirstVideoFrame(mock.video, () => frames++);
  mock.fireLoadedData();
  assert.equal(frames, 0);
  mock.video.videoWidth = 1280;
  mock.video.videoHeight = 720;
  mock.fireLoadedData();
  assert.equal(frames, 0);
  mock.video.readyState = 2;
  mock.fireLoadedData();
  assert.equal(frames, 1);
  mock.fireLoadedData();
  assert.equal(frames, 1);
  stop();
});

test("falls back to loadeddata when presented-frame registration throws", () => {
  let loadedData: EventListener | undefined;
  const video = {
    videoWidth: 0,
    videoHeight: 0,
    readyState: 1,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { loadedData = listener as EventListener; },
    removeEventListener: () => { loadedData = undefined; },
    requestVideoFrameCallback: () => { throw new Error("frame_callback_unavailable"); },
  } as unknown as HTMLVideoElement;
  let frames = 0;
  const stop = watchForFirstVideoFrame(video, () => frames++);

  video.videoWidth = 1280;
  video.videoHeight = 720;
  video.readyState = 2;
  loadedData?.(new Event("loadeddata"));

  assert.equal(frames, 1);
  stop();
  assert.equal(loadedData, undefined);
});
