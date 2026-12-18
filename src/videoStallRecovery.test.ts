import assert from "node:assert/strict";
import test from "node:test";
import {
  VIDEO_STALL_RECOVERY_DELAY_MS,
  type VideoStallRecoveryEvent,
  type VideoStallRecoveryScheduler,
  type VideoStallRecoveryVideo,
  watchPostFirstFrameVideoStall,
} from "./videoStallRecovery.ts";

const acceptsNativeVideo = (video: HTMLVideoElement): VideoStallRecoveryVideo => video;
void acceptsNativeVideo;

function createManualScheduler() {
  let nextHandle = 0;
  const timers = new Map<number, { callback: () => void; delayMs: number; cleared: boolean }>();
  const scheduler: VideoStallRecoveryScheduler = {
    setTimeout(callback, delayMs) {
      const handle = ++nextHandle;
      timers.set(handle, { callback, delayMs, cleared: false });
      return handle;
    },
    clearTimeout(handle) {
      const timer = timers.get(handle as number);
      if (timer) timer.cleared = true;
    },
  };

  return {
    scheduler,
    latestHandle: () => nextHandle,
    get: (handle: number) => timers.get(handle),
    fire: (handle: number) => timers.get(handle)?.callback(),
  };
}

function createVideo() {
  const listeners = new Map<VideoStallRecoveryEvent, Set<EventListener>>();
  const frameCallbacks = new Map<number, () => void>();
  const activeFrameCallbacks = new Set<number>();
  const cancelledFrameCallbacks = new Set<number>();
  let nextFrameHandle = 0;

  const video: VideoStallRecoveryVideo = {
    addEventListener(type, listener) {
      const eventListeners = listeners.get(type) ?? new Set<EventListener>();
      eventListeners.add(listener);
      listeners.set(type, eventListeners);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    requestVideoFrameCallback(callback) {
      const handle = ++nextFrameHandle;
      frameCallbacks.set(handle, callback);
      activeFrameCallbacks.add(handle);
      return handle;
    },
    cancelVideoFrameCallback(handle) {
      activeFrameCallbacks.delete(handle);
      cancelledFrameCallbacks.add(handle);
    },
  };

  return {
    video,
    emit(type: VideoStallRecoveryEvent) {
      for (const listener of listeners.get(type) ?? []) listener(new Event(type));
    },
    listenerCount: (type: VideoStallRecoveryEvent) => listeners.get(type)?.size ?? 0,
    pendingFrameHandle: () => activeFrameCallbacks.values().next().value as number | undefined,
    presentFrame(handle: number) {
      activeFrameCallbacks.delete(handle);
      frameCallbacks.get(handle)?.();
    },
    fireFrameCallback(handle: number) {
      frameCallbacks.get(handle)?.();
    },
    wasFrameCancelled: (handle: number) => cancelledFrameCallbacks.has(handle),
  };
}

test("waiting and stalled become recoverable only after one bounded delay", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  let playbackRequests = 0;
  let reconnectRequests = 0;
  Object.assign(video.video, {
    play: () => playbackRequests++,
    reconnect: () => reconnectRequests++,
  });
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("waiting");
  const timerHandle = timers.latestHandle();
  assert.equal(watcher.getState(), "pending");
  assert.equal(timers.get(timerHandle)?.delayMs, VIDEO_STALL_RECOVERY_DELAY_MS);
  video.emit("stalled");
  assert.equal(timers.latestHandle(), timerHandle);
  assert.equal(watcher.getState(), "pending");

  timers.fire(timerHandle);
  assert.equal(watcher.getState(), "recoverable");
  assert.deepEqual(states, ["pending", "recoverable"]);
  assert.equal(playbackRequests, 0);
  assert.equal(reconnectRequests, 0);
  watcher.stop();
});

test("playing cancels a pending stall and a queued stale timer cannot revive it", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("stalled");
  const timerHandle = timers.latestHandle();
  video.emit("playing");
  assert.equal(timers.get(timerHandle)?.cleared, true);
  assert.equal(watcher.getState(), "clear");

  timers.fire(timerHandle);
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "clear"]);
  watcher.stop();
});

test("presented-frame progress clears a recoverable stall and keeps watching", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);
  const firstFrameHandle = video.pendingFrameHandle();
  assert.ok(firstFrameHandle);

  video.emit("waiting");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");
  video.presentFrame(firstFrameHandle);
  assert.equal(watcher.getState(), "clear");
  assert.notEqual(video.pendingFrameHandle(), firstFrameHandle);
  assert.deepEqual(states, ["pending", "recoverable", "clear"]);
  watcher.stop();
});

test("session teardown removes listeners and ignores queued timer and frame callbacks", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);
  const frameHandle = video.pendingFrameHandle();
  assert.ok(frameHandle);
  video.emit("waiting");
  const timerHandle = timers.latestHandle();

  watcher.stop();
  assert.equal(watcher.getState(), "clear");
  assert.equal(timers.get(timerHandle)?.cleared, true);
  assert.equal(video.wasFrameCancelled(frameHandle), true);
  assert.equal(video.listenerCount("waiting"), 0);
  assert.equal(video.listenerCount("stalled"), 0);
  assert.equal(video.listenerCount("playing"), 0);

  const statesAtStop = [...states];
  timers.fire(timerHandle);
  video.fireFrameCallback(frameHandle);
  video.emit("stalled");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, statesAtStop);
});
