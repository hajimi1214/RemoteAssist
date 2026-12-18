import assert from "node:assert/strict";
import test from "node:test";
import { disconnectAfterReleasingInput, FirstFramePlaybackRetryGate, firstFrameRecoveryActions } from "./firstFrameTimeoutRecovery.ts";

test("a connected session with no first frame offers playback retry and disconnect", () => {
  assert.deepEqual(firstFrameRecoveryActions(true, false, true, false), {
    retryPlayback: true,
    disconnect: true
  });
});

test("a playback request failure keeps retry playback without offering disconnect", () => {
  assert.deepEqual(firstFrameRecoveryActions(true, false, false, true), {
    retryPlayback: true,
    disconnect: false
  });
});

test("disconnect is unavailable after the frame is ready or the session ends", () => {
  assert.equal(firstFrameRecoveryActions(true, true, true, false).disconnect, false);
  assert.equal(firstFrameRecoveryActions(false, false, true, false).disconnect, false);
});

test("disconnect releases remote input before invoking onDisconnect", () => {
  const calls: string[] = [];

  disconnectAfterReleasingInput(
    () => calls.push("release"),
    () => calls.push("disconnect")
  );

  assert.deepEqual(calls, ["release", "disconnect"]);
});

test("first-frame playback retry is single-flight until its matching attempt completes",()=>{
  const gate=new FirstFramePlaybackRetryGate();
  const first=gate.begin();
  assert.equal(typeof first,"number");
  assert.equal(gate.pending,true);
  assert.equal(gate.begin(),undefined,"rapid repeated clicks cannot start a concurrent playback attempt");
  assert.equal(gate.complete(first!),true);
  assert.equal(gate.pending,false);
  assert.equal(gate.complete(first!),false,"completion is consumed once");
});

test("cancelled first-frame retry cannot complete a newer session attempt",()=>{
  const gate=new FirstFramePlaybackRetryGate();
  const oldAttempt=gate.begin()!;
  gate.cancel();
  const currentAttempt=gate.begin()!;
  assert.notEqual(currentAttempt,oldAttempt);
  assert.equal(gate.complete(oldAttempt),false,"a stale play promise cannot clear the new session retry lock");
  assert.equal(gate.pending,true);
  assert.equal(gate.complete(currentAttempt),true);
});
