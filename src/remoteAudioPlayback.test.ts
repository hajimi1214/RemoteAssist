import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RemoteAudioPlayback, RemoteAudioPlaybackAttemptGate } from "./remoteAudioPlayback.ts";

const playbackUi = readFileSync(new URL("./HostVoiceShare.tsx", import.meta.url), "utf8");
const appUi = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

class FakeAudioElement {
  muted = false;
  srcObject: MediaProvider | null = null;
  paused = true;
  playCount = 0;
  pauseCount = 0;
  rejectPlay = false;
  pendingPlay?: () => void;
  sinkId = "default";
  rejectSinkSelection = false;

  play(): Promise<void> {
    this.playCount++;
    this.paused = false;
    if (this.pendingPlay) return new Promise(resolve => { this.pendingPlay = resolve; });
    if (this.rejectPlay) return Promise.reject(new Error("blocked"));
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
    this.pauseCount++;
  }

  async setSinkId(sinkId: string): Promise<void> {
    if (this.rejectSinkSelection) throw new Error("output selection blocked");
    this.sinkId = sinkId;
  }
}

function audioStream(readyState: MediaStreamTrackState = "live") {
  const track = { kind: "audio", readyState } as MediaStreamTrack;
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

test("remote audio stays muted and paused until an explicit user action", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  const { stream } = audioStream();

  playback.attach(stream);
  assert.equal(element.srcObject, stream);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 0);

  assert.equal(await playback.enableFromUserAction(), true);
  assert.equal(element.muted, false);
  assert.equal(element.paused, false);
  assert.equal(element.playCount, 1);
});

test("a replacement stream never inherits playback without another user action", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  const first = audioStream().stream;
  const replacement = audioStream().stream;

  playback.attach(first);
  assert.equal(await playback.enableFromUserAction(), true);
  playback.attach(replacement);

  assert.equal(element.srcObject, replacement);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 1);
});

test("a replacement stream keeps the selected output but still requires explicit playback", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  const first = audioStream().stream;
  const replacement = audioStream().stream;

  playback.attach(first);
  assert.equal(await playback.setOutputDevice("headset-1"), true);
  assert.equal(await playback.enableFromUserAction(), true);
  playback.attach(replacement);

  assert.equal(element.sinkId, "headset-1");
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 1);
  assert.equal(await playback.enableFromUserAction(), true);
  assert.equal(element.playCount, 2);
});

test("stale playback completion cannot reopen a replaced stream", async () => {
  const element = new FakeAudioElement();
  element.pendingPlay = () => {};
  let resolvePlay: (() => void) | undefined;
  element.play = () => new Promise<void>(resolve => { resolvePlay = resolve; });
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  const starting = playback.enableFromUserAction();
  playback.attach(audioStream().stream);
  resolvePlay?.();

  assert.equal(await starting, false);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});

test("playback completion after the track ends remains muted and paused", async () => {
  const element = new FakeAudioElement();
  let resolvePlay!: () => void;
  element.play = () => new Promise<void>(resolve => { resolvePlay = resolve; });
  const playback = new RemoteAudioPlayback(element);
  const { stream, track } = audioStream();
  playback.attach(stream);

  const starting = playback.enableFromUserAction();
  (track as { readyState: MediaStreamTrackState }).readyState = "ended";
  resolvePlay();

  assert.equal(await starting, false);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});

test("a stale playback completion cannot pause a manually retried replacement stream", async () => {
  const element = new FakeAudioElement();
  const pendingResolvers: Array<() => void> = [];
  element.play = () => {
    element.playCount++;
    element.paused = false;
    return new Promise<void>(resolve => { pendingResolvers.push(resolve); });
  };
  const playback = new RemoteAudioPlayback(element);
  const first = audioStream().stream;
  const replacement = audioStream().stream;

  playback.attach(first);
  const staleAttempt = playback.enableFromUserAction();
  playback.attach(replacement);
  const currentAttempt = playback.enableFromUserAction();
  assert.equal(element.playCount, 2);

  pendingResolvers[1]?.();
  assert.equal(await currentAttempt, true);
  assert.equal(element.paused, false);
  assert.equal(element.muted, false);

  pendingResolvers[0]?.();
  assert.equal(await staleAttempt, false);
  assert.equal(element.paused, false, "the stale completion must not pause the replacement stream");
  assert.equal(element.muted, false, "the stale completion must not mute the replacement stream");
});

test("play rejection remains muted and can be retried by the user", async () => {
  const element = new FakeAudioElement();
  element.rejectPlay = true;
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  assert.equal(await playback.enableFromUserAction(), false);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  element.rejectPlay = false;
  assert.equal(await playback.enableFromUserAction(), true);
});

test("ended audio tracks cannot start playback and dispose clears the source", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream("ended").stream);

  assert.equal(playback.hasLiveAudioTrack(), false);
  assert.equal(await playback.enableFromUserAction(), false);
  playback.dispose();

  assert.equal(element.srcObject, null);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 0);
});

test("disable immediately pauses and mutes remote audio", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);
  await playback.enableFromUserAction();

  playback.disable();

  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});

test("a muted track offers manual recovery only after the user had enabled playback", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  assert.equal(playback.suspendForTrackMute(), false, "initial opt-in is still required");
  assert.equal(await playback.enableFromUserAction(), true);
  assert.equal(playback.suspendForTrackMute(), true, "a previously enabled track offers a manual recovery action");
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(await playback.enableFromUserAction(), true, "the recovery action remains an explicit user play");
  assert.equal(element.muted, false);
  assert.equal(element.paused, false);
});

test("page-hide suspension preserves a manual recovery affordance without resuming playback", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  assert.equal(playback.suspendForManualRecovery(), false, "page hiding does not grant initial playback consent");
  assert.equal(await playback.enableFromUserAction(), true);
  assert.equal(playback.suspendForManualRecovery(), true, "previously user-enabled audio offers explicit recovery");
  assert.equal(playback.suspendForManualRecovery(), true, "a duplicate page lifecycle event cannot erase the recovery offer");
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 1, "suspension never starts playback");
  assert.equal(await playback.enableFromUserAction(), true, "only a later user action resumes audio");
  assert.equal(element.playCount, 2);
});

test("late playback start is silenced after page hiding while a newer user attempt remains untouched", async () => {
  const element = new FakeAudioElement();
  const resolvers: Array<() => void> = [];
  element.play = () => new Promise<void>(resolve => {
    resolvers.push(() => { element.paused = false; resolve(); });
  });
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  const firstAttempt = playback.enableFromUserAction();
  assert.equal(playback.suspendForManualRecovery(), true, "an in-flight explicit play can be manually recovered after a hide");
  resolvers[0]?.();
  assert.equal(await firstAttempt, false);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true, "a late browser play completion cannot reopen hidden audio");

  const retry = playback.enableFromUserAction();
  const newestRetry = playback.enableFromUserAction();
  resolvers[1]?.();
  assert.equal(await retry, false);
  assert.equal(element.paused, false, "the older completion cannot pause the newer explicit play");
  resolvers[2]?.();
  assert.equal(await newestRetry, true);
  assert.equal(element.muted, false);
  assert.equal(element.paused, false);
});

test("page lifecycle handlers retain recovery state and never auto-resume the remote track", () => {
  const start = playbackUi.indexOf("export function RemoteVoicePlayback");
  const end = playbackUi.indexOf("const playing = state === \"playing\"", start);
  assert.ok(start >= 0 && end > start, "find remote audio lifecycle handlers");
  const component = playbackUi.slice(start, end);
  assert.match(component, /document\.addEventListener\("visibilitychange", onVisibilityChange\)/);
  assert.match(component, /window\.addEventListener\("pagehide", onPageHide\)/);
  assert.equal((component.match(/updateTrackRecoveryPending\(playback\.suspendForManualRecovery\(\)\)/g) ?? []).length, 2);
  const endedStart = component.indexOf("const onEnded = () => {");
  const endedEnd = component.indexOf("const onMute = () =>", endedStart);
  assert.ok(endedStart >= 0 && endedEnd > endedStart, "find the track-ended handler");
  assert.match(component.slice(endedStart, endedEnd), /if \(playbackRef\.current !== playback\) return/);
  assert.match(component.slice(endedStart, endedEnd), /updateTrackRecoveryPending\(false\)/);
  assert.match(component, /function disable\(\) \{[\s\S]*?updateTrackRecoveryPending\(false\)/, "manual stop clears the shared recovery status");
  assert.match(component, /\}, \[mutedByRemote, track\]\)/, "a replacement track reapplies the current remote mute state");
  assert.match(component, /const onUnmute = \(\) =>[\s\S]*?setState\("muted"\)/);
  const lifecycle = component.slice(component.indexOf("const onVisibilityChange"), component.indexOf("const mediaDevices"));
  assert.doesNotMatch(lifecycle, /\.play\(/);
  assert.match(component, /onRecoveryStateChange\?\.\(false\)/, "track cleanup clears the parent recovery summary");
  assert.match(component, /const isCurrentPlayback = playbackRef\.current === playback/);
  assert.match(component, /if \(isCurrentPlayback\) \{[\s\S]*?onRecoveryStateChange\?\.\(false\)/, "stale cleanup cannot clear a newer track's status");
  assert.match(component, /\}, \[track, onRecoveryStateChange, sessionKey\]\)/, "track/session replacement rebinds recovery state to the current identity");
  assert.match(component, /onRecoveryStateChange\?\.\(pending, sessionKey\)/);
  assert.ok(appUi.includes("const updateRemoteAudioRecoveryPending = useCallback((pending: boolean, sourceSessionKey?: string) => {"));
  assert.ok(appUi.includes("if (sourceSessionKey !== undefined && sessionRef.current?.id !== sourceSessionKey) return;"));
  assert.ok(appUi.includes("if (sourceSessionKey === undefined && sessionRef.current) return;"));
  assert.match(appUi, /RemoteVoicePlayback track=\{remoteAudioTrack\} source=\{remoteAudioSource\} sessionKey=\{session\.id\}/);
  assert.match(playbackUi, /因页面隐藏或音轨中断已安全暂停/);
  assert.match(playbackUi, /MANUAL_RECOVERY_SAFETY_COPY/);
  assert.ok(playbackUi.includes('recoveryOperationLiveRegion(state === "error" ? "retryable" : state === "starting" ? "pending" : trackRecoveryPending ? "cancelled" : "complete")'));
  assert.match(playbackUi, /aria-busy=\{state === "starting"\} onClick=\{\(\) => void enable\(\)\}/);
});

test("a replacement stream reapplies remote mute and still requires an explicit local play", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);
  playback.setMutedByRemote(true);
  const replacement = audioStream().stream;

  playback.attach(replacement);
  playback.setMutedByRemote(true);
  assert.equal(await playback.enableFromUserAction(), false);
  assert.equal(element.playCount, 0);
  assert.equal(element.muted, true);
});

test("remote mute immediately silences playback and remote unmute never starts unapproved playback", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  playback.setMutedByRemote(true);
  assert.equal(element.muted, true);
  assert.equal(element.playCount, 0);
  assert.equal(await playback.enableFromUserAction(), false, "a remote mute cannot be bypassed by a later local play attempt");

  playback.setMutedByRemote(false);
  assert.equal(element.muted, true, "remote unmute does not replace the local playback opt-in");
  assert.equal(element.playCount, 0);
  assert.equal(await playback.enableFromUserAction(), true);

  playback.setMutedByRemote(true);
  assert.equal(element.muted, true, "remote mute immediately silences previously authorized playback");
  assert.equal(element.paused, false, "remote mute does not tear down the user's playback session");
  playback.setMutedByRemote(false);
  assert.equal(element.muted, false, "an explicit remote unmute restores previously user-enabled playback");
  assert.equal(element.playCount, 1, "remote unmute never invokes play");
});

test("output device selection routes audio without starting playback", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  assert.equal(await playback.setOutputDevice("headset-1"), true);
  assert.equal(element.sinkId, "headset-1");
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});

test("empty sink id explicitly restores the system default without starting playback", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  await playback.setOutputDevice("headset-1");
  assert.equal(await playback.setOutputDevice(""), true);
  assert.equal(element.sinkId, "");
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});

test("output device selection failure preserves the current sink", async () => {
  const element = new FakeAudioElement();
  element.rejectSinkSelection = true;
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  assert.equal(await playback.setOutputDevice("headset-1"), false);
  assert.equal(element.sinkId, "default");
  assert.equal(element.muted, true);
});

test("stale output selection rolls back after the audio stream is replaced", async () => {
  const element = new FakeAudioElement();
  let releaseSelection!: () => void;
  let signalSelectionStarted!: () => void;
  const selectionStarted=new Promise<void>(resolve=>{signalSelectionStarted=resolve;});
  let calls = 0;
  element.setSinkId = async sinkId => {
    calls++;
    if (calls === 1) {
      signalSelectionStarted();
      await new Promise<void>(resolve => { releaseSelection = resolve; });
    }
    element.sinkId = sinkId;
  };
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);
  const pending = playback.setOutputDevice("headset-1");
  await selectionStarted;
  playback.attach(audioStream().stream);
  releaseSelection();

  assert.equal(await pending, false);
  assert.equal(element.sinkId, "default", "a stale selection cannot retarget the replacement stream");
  assert.equal(calls, 2, "the stale completion restores the prior sink once");
});

test("concurrent output selections apply the latest requested device last", async () => {
  const element = new FakeAudioElement();
  const pending: Array<{ sinkId: string; resolve: () => void }> = [];
  let signalFirstStarted!: () => void;
  let signalLatestStarted!: () => void;
  const firstStarted=new Promise<void>(resolve=>{signalFirstStarted=resolve;});
  const latestStarted=new Promise<void>(resolve=>{signalLatestStarted=resolve;});
  element.setSinkId = async sinkId => {
    await new Promise<void>(resolve => {
      pending.push({ sinkId, resolve });
      if(sinkId==="headset-1")signalFirstStarted();
      if(sinkId==="headset-2")signalLatestStarted();
    });
    element.sinkId = sinkId;
  };
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  const first = playback.setOutputDevice("headset-1");
  await firstStarted;
  const latest = playback.setOutputDevice("headset-2");
  assert.deepEqual(pending.map(request => request.sinkId), ["headset-1"], "the later sink waits behind the active browser selection");

  pending[0]!.resolve();
  assert.equal(await first, false, "the earlier choice reports that it was superseded");
  await latestStarted;
  assert.deepEqual(pending.map(request => request.sinkId), ["headset-1", "headset-2"]);
  pending[1]!.resolve();
  assert.equal(await latest, true);
  assert.equal(element.sinkId, "headset-2", "an older async selection cannot overwrite the user's latest choice");
});

test("output selections remain serialized across playback instances sharing one audio element",async()=>{
  const element=new FakeAudioElement();
  const pending:Array<{sinkId:string;resolve:()=>void}>=[];
  let activeCalls=0;
  let maximumActiveCalls=0;
  const waitForPendingCount=async(count:number)=>{
    for(let attempt=0;attempt<20&&pending.length<count;attempt++)await new Promise<void>(resolve=>setImmediate(resolve));
    assert.ok(pending.length>=count,`expected at least ${count} serialized sink operations`);
  };
  element.setSinkId=async sinkId=>{
    activeCalls++;
    maximumActiveCalls=Math.max(maximumActiveCalls,activeCalls);
    try{
      await new Promise<void>(resolve=>pending.push({sinkId,resolve:()=>{element.sinkId=sinkId;resolve();}}));
    }finally{activeCalls--;}
  };
  const firstPlayback=new RemoteAudioPlayback(element);
  firstPlayback.attach(audioStream().stream);
  const first=firstPlayback.setOutputDevice("headset-1");
  await waitForPendingCount(1);
  assert.deepEqual(pending.map(request=>request.sinkId),["headset-1"]);
  const secondPlayback=new RemoteAudioPlayback(element);
  secondPlayback.attach(audioStream().stream);
  const second=secondPlayback.setOutputDevice("headset-2");
  assert.deepEqual(pending.map(request=>request.sinkId),["headset-1"],"a new track queues its route change behind the old browser request");
  pending[0]!.resolve();
  await waitForPendingCount(2);
  assert.deepEqual(pending.map(request=>request.sinkId),["headset-1","default"],"the invalidated old choice restores the prior route before the new selection");
  pending[1]!.resolve();
  assert.equal(await first,false);
  await waitForPendingCount(3);
  assert.deepEqual(pending.map(request=>request.sinkId),["headset-1","default","headset-2"]);
  pending[2]!.resolve();
  assert.equal(await second,true);
  assert.equal(element.sinkId,"headset-2");
  assert.equal(maximumActiveCalls,1,"only one setSinkId call runs for the shared audio element");
});

test("audio UI attempt invalidation prevents an older playback promise from replacing newer track state", () => {
  const gate = new RemoteAudioPlaybackAttemptGate();
  const first = gate.begin();
  assert.equal(gate.isCurrent(first), true);

  gate.invalidate();
  const retry = gate.begin();
  assert.notEqual(retry, first);
  assert.equal(gate.isCurrent(first), false, "mute, resume, visibility and cleanup transitions invalidate the old UI result");
  assert.equal(gate.isCurrent(retry), true, "a later explicit user click owns the current UI result");

  gate.invalidate();
  assert.equal(gate.isCurrent(retry), false);
});

test("playback UI accepts one pending user action and rejects its stale completion", () => {
  const gate = new RemoteAudioPlaybackAttemptGate();
  const first = gate.tryBegin();
  assert.notEqual(first, null);
  if (first === null) return;
  assert.equal(gate.tryBegin(), null, "a second activation cannot begin while the first is pending");
  assert.equal(gate.complete(first), true);
  const second = gate.tryBegin();
  assert.notEqual(second, null);
  if (second === null) return;
  gate.invalidate();
  assert.equal(gate.complete(second), false, "an invalidated action cannot complete into the new lifecycle");
});

test("manual playback start clears old recovery copy and returns focus only to the current action", () => {
  const start = playbackUi.indexOf("const attempt = gate.tryBegin();");
  const clearOldCopy = playbackUi.indexOf("updateTrackRecoveryPending(false);", start);
  const busyState = playbackUi.indexOf('setState("starting")', clearOldCopy);
  assert.ok(start >= 0 && clearOldCopy > start && busyState > clearOldCopy, "new playback clears the stale recovery prompt before pending state");
  assert.ok(playbackUi.includes("!gate.complete(attempt)"));
  assert.ok(playbackUi.includes("document.hidden || !document.hasFocus()"));
  assert.ok(playbackUi.includes("action?.isConnected && !action.disabled"));
  assert.ok(playbackUi.includes('state === "starting" ? "pending"'));
  assert.equal(playbackUi.split("ref={playbackActionRef}").length - 1, 2);
});

test("session setup and teardown clear the shared audio recovery status", () => {
  assert.equal((appUi.match(/setRemoteAudioTrack\(null\);\s*setRemoteAudioRecoveryPending\(false\);/g) ?? []).length, 2);
  assert.ok(appUi.includes("onRecoveryStateChange={updateRemoteAudioRecoveryPending}"));
  assert.ok(appUi.includes("sessionKey={session.id}"));
  assert.match(appUi, /audioRecoveryPending={remoteAudioRecoveryPending}/);
});
