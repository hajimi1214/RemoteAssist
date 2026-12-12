import assert from "node:assert/strict";
import test from "node:test";
import { disconnectAfterReleasingInput, firstFrameRecoveryActions } from "./firstFrameTimeoutRecovery.ts";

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
