import assert from "node:assert/strict";
import test from "node:test";
import {
  VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS,
  VIDEO_STALL_RECOVERY_DELAY_MS,
  VideoPlaybackRetryGate,
  canRecoverFromPresentedVideoFrame,
  cancelPendingVideoPlaybackRetry,
  canDismissVideoStallRecovery,
  restartVideoPlayback,
  watchRemoteVideoTrackLifecycle,
  type VideoStallRecoveryEvent,
  type VideoStallRecoveryScheduler,
  type VideoStallRecoveryVideo,
  videoStallFailureNotice,
  videoStallFrameOutcome,
  watchPostFirstFrameVideoStall,
} from "./videoStallRecovery.ts";

const acceptsNativeVideo = (video: HTMLVideoElement): VideoStallRecoveryVideo => video;
void acceptsNativeVideo;

test("a recovered video notice stays dismissible while failure notices keep recovery actions", () => {
  assert.equal(canDismissVideoStallRecovery("recovered"), true);
  assert.equal(canDismissVideoStallRecovery("frozen"), false);
  assert.equal(canDismissVideoStallRecovery("track-ended"), false);
  assert.equal(canDismissVideoStallRecovery(null), false);
});

test("a late presented frame cannot reopen recovery after the remote track ended", () => {
  assert.equal(canRecoverFromPresentedVideoFrame("track-ended"), false);
  assert.equal(canRecoverFromPresentedVideoFrame("frozen"), true);
  assert.equal(canRecoverFromPresentedVideoFrame("playback-failed"), true);
});

test("cancelling a pending playback retry clears its timeout and pending state", () => {
  const gate = new VideoPlaybackRetryGate();
  assert.ok(gate.begin());
  let timeoutCleared = false;
  let pending = true;

  assert.equal(cancelPendingVideoPlaybackRetry(
    gate,
    () => { timeoutCleared = true; },
    () => { pending = false; },
  ), true);
  assert.equal(timeoutCleared, true);
  assert.equal(pending, false);
  assert.equal(gate.pending, false);
  assert.equal(cancelPendingVideoPlaybackRetry(gate, () => {}, () => { pending = false; }), false);
});

test("video playback retry gate rejects duplicate begin while pending", () => {
  const gate = new VideoPlaybackRetryGate();
  const attempt = gate.begin();

  assert.ok(attempt);
  assert.equal(gate.pending, true);
  assert.equal(gate.isCurrentAttempt(attempt), true);
  assert.equal(gate.begin(), undefined);
  assert.equal(gate.complete(attempt), true);
  assert.equal(gate.pending, false);
  assert.equal(gate.isCurrentAttempt(attempt), false);
  assert.equal(gate.complete(attempt), false);
});

test("video playback retry gate allows immediate explicit retry after completion",()=>{
  const gate=new VideoPlaybackRetryGate();
  const first=gate.begin();
  assert.ok(first);
  assert.equal(gate.complete(first),true);
  assert.ok(gate.begin());
});

test("manual playback recovery restarts the media element before awaiting new frames", async () => {
  const calls: string[] = [];
  await restartVideoPlayback({
    pause() { calls.push("pause"); },
    async play() { calls.push("play"); },
  });
  assert.deepEqual(calls, ["pause", "play"]);
});

test("manual playback recovery propagates play rejection after pausing", async () => {
  const calls: string[] = [];
  await assert.rejects(restartVideoPlayback({
    pause() { calls.push("pause"); },
    async play() { calls.push("play"); throw new DOMException("blocked", "NotAllowedError"); },
  }), { name: "NotAllowedError" });
  assert.deepEqual(calls, ["pause", "play"]);
});

test("video playback retry gate ignores a promise completion after cancel", async () => {
  const gate = new VideoPlaybackRetryGate();
  const attempt = gate.begin();
  assert.ok(attempt);

  let resolveAttempt!: () => void;
  const operation = new Promise<void>(resolve => {
    resolveAttempt = resolve;
  });
  const completion = operation.then(() => gate.complete(attempt));

  assert.equal(gate.cancel(), true);
  assert.equal(gate.pending, false);
  assert.equal(gate.isCurrentAttempt(attempt), false);
  resolveAttempt();
  assert.equal(await completion, false);
  assert.equal(gate.cancel(), false);
});

test("video playback retry gate keeps a later attempt independent", async () => {
  const gate = new VideoPlaybackRetryGate();
  const firstAttempt = gate.begin();
  assert.ok(firstAttempt);
  let resolveFirstAttempt!: () => void;
  const firstOperation = new Promise<void>(resolve => {
    resolveFirstAttempt = resolve;
  });
  const firstCompletionIsCurrent = firstOperation.then(() => gate.isCurrentAttempt(firstAttempt));
  assert.equal(gate.cancel(), true);

  const nextAttempt = gate.begin();
  assert.ok(nextAttempt);
  assert.notEqual(nextAttempt, firstAttempt);
  assert.equal(gate.isCurrentAttempt(firstAttempt), false);
  assert.equal(gate.isCurrentAttempt(nextAttempt), true);
  resolveFirstAttempt();
  assert.equal(await firstCompletionIsCurrent, false);
  assert.equal(gate.complete(firstAttempt), false);
  assert.equal(gate.pending, true);
  assert.equal(gate.complete(nextAttempt), true);
  assert.equal(gate.pending, false);
});

test("manual session return preserves the video recovery reason without suggesting auto-reconnect", () => {
  const freezeNotice = videoStallFailureNotice("frozen");
  const endedNotice = videoStallFailureNotice("track-ended");
  const playbackNotice = videoStallFailureNotice("playback-failed");
  const retryTimeoutNotice = videoStallFailureNotice("retry-timeout");
  assert.match(freezeNotice, /视频长时间未前进/);
  assert.match(freezeNotice, /当前连接仍保持/);
  assert.match(endedNotice, /视频轨道已结束/);
  assert.match(endedNotice, /手动重新连接/);
  assert.doesNotMatch(endedNotice, /自动重连|自动连接|切换服务/);
  assert.match(playbackNotice, /未能恢复远程视频播放/);
  assert.match(playbackNotice, /当前连接仍保持/);
  assert.match(retryTimeoutNotice, /手动重试播放后仍未收到新画面/);
  assert.match(retryTimeoutNotice, /当前连接仍保持/);
  assert.equal(VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS, 5_000);
  assert.equal(videoStallFailureNotice(null), "");
  assert.equal(videoStallFailureNotice("recovered"), "");
  assert.doesNotMatch(`${freezeNotice}${playbackNotice}${retryTimeoutNotice}`, /自动重连|自动连接|切换服务/);
  assert.equal(videoStallFrameOutcome("frozen"), "recovered");
  assert.equal(videoStallFrameOutcome("track-ended"), "recovered");
  assert.equal(videoStallFrameOutcome("playback-failed"), "recovered");
  assert.equal(videoStallFrameOutcome("retry-timeout"), "recovered");
  assert.equal(videoStallFrameOutcome("recovered"), "recovered");
  assert.equal(videoStallFrameOutcome(null), null);
});

function createRemoteVideoTrack({ muted = false, readyState = "live" as MediaStreamTrackState } = {}) {
  const listeners = new Map<string, Set<EventListener>>();
  const track = {
    muted,
    readyState,
    addEventListener(type: string, listener: EventListener) {
      const group = listeners.get(type) ?? new Set<EventListener>();
      group.add(listener);
      listeners.set(type, group);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    track: track as unknown as MediaStreamTrack,
    emit(type: string) { for (const listener of listeners.get(type) ?? []) listener(new Event(type)); },
    listenerCount(type: string) { return listeners.get(type)?.size ?? 0; },
  };
}

test("remote track lifecycle reports mute and unmute, then treats ended as terminal", () => {
  const remote = createRemoteVideoTrack();
  const states: string[] = [];
  const watcher = watchRemoteVideoTrackLifecycle(remote.track, state => states.push(state));

  remote.emit("mute");
  remote.emit("unmute");
  remote.emit("ended");
  remote.emit("unmute");
  remote.emit("ended");
  assert.deepEqual(states, ["muted", "unmuted", "ended"]);

  watcher.stop();
  assert.equal(remote.listenerCount("mute"), 0);
  assert.equal(remote.listenerCount("unmute"), 0);
  assert.equal(remote.listenerCount("ended"), 0);
});

test("remote track lifecycle reports an already muted or ended track once", () => {
  const muted = createRemoteVideoTrack({ muted: true });
  const mutedStates: string[] = [];
  const mutedWatcher = watchRemoteVideoTrackLifecycle(muted.track, state => mutedStates.push(state));
  assert.deepEqual(mutedStates, ["muted"]);
  mutedWatcher.stop();

  const ended = createRemoteVideoTrack({ readyState: "ended" });
  const endedStates: string[] = [];
  const endedWatcher = watchRemoteVideoTrackLifecycle(ended.track, state => endedStates.push(state));
  ended.emit("unmute");
  assert.deepEqual(endedStates, ["ended"]);
  endedWatcher.stop();
});

test("stopping remote track lifecycle watching suppresses events", () => {
  const remote = createRemoteVideoTrack();
  const states: string[] = [];
  const watcher = watchRemoteVideoTrackLifecycle(remote.track, state => states.push(state));
  watcher.stop();
  watcher.stop();
  remote.emit("mute");
  remote.emit("ended");
  assert.deepEqual(states, []);
});

test("track lifecycle observer failures do not disable later terminal events", () => {
  const remote = createRemoteVideoTrack();
  let calls = 0;
  const watcher = watchRemoteVideoTrackLifecycle(remote.track, () => {
    calls++;
    if (calls === 1) throw new Error("observer failed");
  });
  remote.emit("mute");
  remote.emit("ended");
  assert.equal(calls, 2);
  watcher.stop();
});

test("frame recovery outcome remains successful when presentation and stall callbacks race", () => {
  const presentationOutcome = videoStallFrameOutcome("frozen");
  assert.equal(presentationOutcome, "recovered");
  assert.equal(videoStallFrameOutcome(presentationOutcome), "recovered");
  const watcherFirstOutcome = videoStallFrameOutcome("playback-failed");
  assert.equal(watcherFirstOutcome, "recovered");
  assert.equal(videoStallFrameOutcome(watcherFirstOutcome), "recovered");
});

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

function createVideo({ withFrameCallback = true, currentTime = 0 } = {}) {
  const listeners = new Map<VideoStallRecoveryEvent, Set<EventListener>>();
  const frameCallbacks = new Map<number, () => void>();
  const activeFrameCallbacks = new Set<number>();
  const cancelledFrameCallbacks = new Set<number>();
  let nextFrameHandle = 0;

  const video: VideoStallRecoveryVideo = {
    currentTime,
    addEventListener(type, listener) {
      const eventListeners = listeners.get(type) ?? new Set<EventListener>();
      eventListeners.add(listener);
      listeners.set(type, eventListeners);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  if (withFrameCallback) {
    video.requestVideoFrameCallback = callback => {
      const handle = ++nextFrameHandle;
      frameCallbacks.set(handle, callback);
      activeFrameCallbacks.add(handle);
      return handle;
    };
    video.cancelVideoFrameCallback = handle => {
      activeFrameCallbacks.delete(handle);
      cancelledFrameCallbacks.add(handle);
    };
  }

  return {
    video,
    emit(type: VideoStallRecoveryEvent) {
      for (const listener of listeners.get(type) ?? []) listener(new Event(type));
    },
    setCurrentTime(time: number) {
      video.currentTime = time;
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

test("stall observer failures do not stop the recovery state machine", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  let calls = 0;
  const watcher = watchPostFirstFrameVideoStall(video.video, () => {
    calls++;
    if (calls === 1) throw new Error("observer failed");
  }, timers.scheduler);
  video.emit("stalled");
  const timerHandle = timers.latestHandle();
  timers.fire(timerHandle);
  assert.equal(calls, 2);
  assert.equal(watcher.getState(), "recoverable");
  watcher.stop();
});

test("playing does not clear a stall; frame progress clears it and stale timers stay inert", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("stalled");
  const recoveryTimerHandle = timers.latestHandle();
  video.emit("playing");
  assert.equal(timers.get(recoveryTimerHandle)?.cleared, false);
  assert.equal(watcher.getState(), "pending");

  timers.fire(recoveryTimerHandle);
  assert.equal(watcher.getState(), "recoverable");
  video.emit("playing");
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "recoverable");

  const frameHandle = video.pendingFrameHandle();
  assert.ok(frameHandle);
  video.presentFrame(frameHandle);
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "recoverable", "clear"]);
  watcher.stop();
});

test("absence of new frames alone does not report a video stall", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);
  const frameHandle = video.pendingFrameHandle();
  assert.ok(frameHandle);
  assert.equal(timers.latestHandle(), 0, "an idle desktop does not start a no-frame timeout");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, []);
  watcher.stop();
});

test("frame callback registration failure falls back to timeupdate stall recovery", () => {
  const video = createVideo({ withFrameCallback: false, currentTime: 1 });
  video.video.requestVideoFrameCallback = () => { throw new Error("frame_callback_unavailable"); };
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("stalled");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");
  video.setCurrentTime(1.1);
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "recoverable", "clear"]);
  watcher.stop();
});

test("an invalid frame callback handle falls back to timeupdate stall recovery", () => {
  const video = createVideo({ withFrameCallback: false, currentTime: 1 });
  video.video.requestVideoFrameCallback = () => Number.NaN;
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("stalled");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");
  video.setCurrentTime(1.1);
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "recoverable", "clear"]);
  watcher.stop();
});

test("a callback that later fails to re-register switches to timeupdate recovery", () => {
  const video = createVideo();
  const register = video.video.requestVideoFrameCallback!;
  let registerAttempts = 0;
  video.video.requestVideoFrameCallback = callback => {
    registerAttempts += 1;
    if (registerAttempts > 1) throw new Error("frame_callback_unavailable");
    return register(callback);
  };
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);
  video.emit("stalled");
  timers.fire(timers.latestHandle());
  const frameHandle = video.pendingFrameHandle();
  assert.ok(frameHandle);

  video.presentFrame(frameHandle);
  assert.equal(watcher.getState(), "clear");
  video.emit("stalled");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");
  video.setCurrentTime(0.5);
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "recoverable", "clear", "pending", "recoverable", "clear"]);
  watcher.stop();
});

test("reportStall starts one recoverable timer for external freeze reports", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  watcher.reportStall();
  const recoveryTimerHandle = timers.latestHandle();
  watcher.reportStall();
  assert.equal(timers.latestHandle(), recoveryTimerHandle);
  assert.equal(watcher.getState(), "pending");
  assert.equal(timers.get(recoveryTimerHandle)?.delayMs, VIDEO_STALL_RECOVERY_DELAY_MS);

  timers.fire(recoveryTimerHandle);
  assert.equal(watcher.getState(), "recoverable");
  assert.deepEqual(states, ["pending", "recoverable"]);
  watcher.stop();
});

test("a failed stall timer surfaces recovery instead of leaving the view pending", () => {
  const video = createVideo();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), {
    setTimeout() { throw new Error("timer unavailable"); },
    clearTimeout() { throw new Error("timer cleanup unavailable"); },
  });

  assert.doesNotThrow(() => watcher.reportStall());
  assert.equal(watcher.getState(), "recoverable");
  assert.deepEqual(states, ["pending", "recoverable"]);
  assert.doesNotThrow(() => watcher.reportResume());
  assert.doesNotThrow(() => watcher.stop());
});

test("track resume cancels a pending freeze without claiming a frame was presented", () => {
  const video = createVideo({ withFrameCallback: false });
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  watcher.reportStall();
  const recoveryTimerHandle = timers.latestHandle();
  watcher.reportResume();

  assert.equal(watcher.getState(), "resuming");
  assert.equal(timers.get(recoveryTimerHandle)?.cleared, true);
  assert.deepEqual(states, ["pending", "resuming"]);
  timers.fire(recoveryTimerHandle);
  assert.equal(watcher.getState(), "resuming");
  assert.deepEqual(states, ["pending", "resuming"]);
  video.setCurrentTime(0.5);
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "resuming", "clear"]);
  watcher.stop();
});

test("track resume ignores an old queued frame callback until a fresh frame presents",()=>{
  const video=createVideo();
  const states:string[]=[];
  const watcher=watchPostFirstFrameVideoStall(video.video,state=>states.push(state));
  const beforeResume=video.pendingFrameHandle();
  assert.ok(beforeResume);
  watcher.reportStall();
  watcher.reportResume();
  const afterResume=video.pendingFrameHandle();
  assert.ok(afterResume);
  assert.notEqual(afterResume,beforeResume);
  assert.equal(video.wasFrameCancelled(beforeResume),true);
  video.fireFrameCallback(beforeResume);
  assert.equal(watcher.getState(),"resuming","a queued callback from before the resume is not fresh-frame evidence");
  video.presentFrame(afterResume);
  assert.equal(watcher.getState(),"clear");
  assert.deepEqual(states,["pending","resuming","clear"]);
  watcher.stop();
});

test("timeupdate fallback resets its current-time baseline when a resumed track already rewound",()=>{
  const video=createVideo({withFrameCallback:false,currentTime:2});
  const timers=createManualScheduler();
  const states:string[]=[];
  const watcher=watchPostFirstFrameVideoStall(video.video,state=>states.push(state),timers.scheduler);
  watcher.reportStall();
  timers.fire(timers.latestHandle());
  video.setCurrentTime(0.2);
  watcher.reportResume();
  video.setCurrentTime(0.3);
  video.emit("timeupdate");
  assert.equal(watcher.getState(),"clear");
  assert.deepEqual(states,["pending","recoverable","resuming","clear"]);
  watcher.stop();
});

test("frame callback cancellation errors cannot interrupt resume or stop cleanup",()=>{
  const video=createVideo();
  const states:string[]=[];
  video.video.cancelVideoFrameCallback=()=>{throw new Error("stale_callback_handle");};
  const watcher=watchPostFirstFrameVideoStall(video.video,state=>states.push(state));
  watcher.reportStall();
  const oldHandle=video.pendingFrameHandle();
  assert.ok(oldHandle);
  watcher.reportResume();
  assert.equal(watcher.getState(),"resuming");
  video.fireFrameCallback(oldHandle);
  assert.equal(watcher.getState(),"resuming");
  const fresh=oldHandle+1;
  video.presentFrame(fresh);
  assert.equal(watcher.getState(),"clear");
  assert.doesNotThrow(()=>watcher.stop());
  assert.deepEqual(states,["pending","resuming","clear"]);
});

test("timeupdate and currentTime progress are used only without frame callbacks", () => {
  const video = createVideo({ withFrameCallback: false });
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("waiting");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");
  video.emit("playing");
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "recoverable");

  video.setCurrentTime(0.5);
  video.emit("timeupdate");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "recoverable", "clear"]);
  watcher.stop();
});

test("explicit playback progress clears a fallback stall without timeupdate", () => {
  const video = createVideo({ withFrameCallback: false });
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);

  video.emit("waiting");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");
  watcher.reportProgress();
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, ["pending", "recoverable", "clear"]);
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

test("a stale presented-frame callback cannot clear a newer stall", () => {
  const video = createVideo();
  const timers = createManualScheduler();
  const states: string[] = [];
  const watcher = watchPostFirstFrameVideoStall(video.video, state => states.push(state), timers.scheduler);
  const firstFrameHandle = video.pendingFrameHandle();
  assert.ok(firstFrameHandle);

  video.presentFrame(firstFrameHandle);
  const currentFrameHandle = video.pendingFrameHandle();
  assert.ok(currentFrameHandle);
  video.emit("stalled");
  timers.fire(timers.latestHandle());
  assert.equal(watcher.getState(), "recoverable");

  video.fireFrameCallback(firstFrameHandle);
  assert.equal(watcher.getState(), "recoverable");
  video.presentFrame(currentFrameHandle);
  assert.equal(watcher.getState(), "clear");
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
  const recoveryTimerHandle = timers.latestHandle();

  watcher.stop();
  assert.equal(watcher.getState(), "clear");
  assert.equal(timers.get(recoveryTimerHandle)?.cleared, true);
  assert.equal(video.wasFrameCancelled(frameHandle), true);
  assert.equal(video.listenerCount("waiting"), 0);
  assert.equal(video.listenerCount("stalled"), 0);
  assert.equal(video.listenerCount("playing"), 0);

  const statesAtStop = [...states];
  timers.fire(recoveryTimerHandle);
  video.fireFrameCallback(frameHandle);
  video.emit("stalled");
  assert.equal(watcher.getState(), "clear");
  assert.deepEqual(states, statesAtStop);
});
