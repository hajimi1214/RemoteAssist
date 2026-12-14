import assert from "node:assert/strict";
import test from "node:test";
import {
  FIRST_FRAME_WAIT_NOTICE_DELAY_MS,
  firstFrameWaitAttemptKey,
  shouldShowFirstFrameWaitNotice,
} from "./firstFrameWaitNotice.ts";

const sessionId = "session-current";
const attemptKey = firstFrameWaitAttemptKey(sessionId, 3, 0)!;

test("uses a bounded first-frame wait delay and keys the timer to its connection attempt", () => {
  assert.equal(FIRST_FRAME_WAIT_NOTICE_DELAY_MS, 8_000);
  assert.equal(attemptKey, "3:0:session-current");
  assert.equal(firstFrameWaitAttemptKey(null, 3, 0), null);
  assert.equal(firstFrameWaitAttemptKey("", 3, 0), null);
  assert.notEqual(firstFrameWaitAttemptKey(sessionId, 4, 0), attemptKey);
  assert.notEqual(firstFrameWaitAttemptKey("session-next", 3, 0), attemptKey);
  assert.notEqual(firstFrameWaitAttemptKey(sessionId, 3, 1), attemptKey);
});

test("does not show the notice until the current attempt timer expires", () => {
  assert.equal(shouldShowFirstFrameWaitNotice({
    status: "connected", sessionId, frameReady: false, attemptKey, expiredAttemptKey: null,
  }), false);
});

test("shows the notice only when the current connected session attempt expires", () => {
  assert.equal(shouldShowFirstFrameWaitNotice({
    status: "connected", sessionId, frameReady: false, attemptKey, expiredAttemptKey: attemptKey,
  }), true);
});

test("hides the notice after a frame is ready or the connection leaves connected state", () => {
  for (const status of ["recovering", "failed", "disconnected"]) {
    assert.equal(shouldShowFirstFrameWaitNotice({
      status, sessionId, frameReady: false, attemptKey, expiredAttemptKey: attemptKey,
    }), false, `${status} must not show a connected-frame wait notice`);
  }
  assert.equal(shouldShowFirstFrameWaitNotice({
    status: "connected", sessionId, frameReady: true, attemptKey, expiredAttemptKey: attemptKey,
  }), false);
});

test("does not reuse an expired timer key for a different session or connection generation", () => {
  assert.equal(shouldShowFirstFrameWaitNotice({
    status: "connected",
    sessionId: "session-next",
    frameReady: false,
    attemptKey: firstFrameWaitAttemptKey("session-next", 3, 0),
    expiredAttemptKey: attemptKey,
  }), false);
  assert.equal(shouldShowFirstFrameWaitNotice({
    status: "connected",
    sessionId,
    frameReady: false,
    attemptKey: firstFrameWaitAttemptKey(sessionId, 4, 0),
    expiredAttemptKey: attemptKey,
  }), false);
});

test("does not show the notice without a valid active session attempt", () => {
  assert.equal(shouldShowFirstFrameWaitNotice({
    status: "connected", sessionId: null, frameReady: false, attemptKey: firstFrameWaitAttemptKey(null, 3, 0), expiredAttemptKey: null,
  }), false);
});
