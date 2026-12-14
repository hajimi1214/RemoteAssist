import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  PEER_READY_WAIT_NOTICE_DELAY_MS,
  peerReadyWaitAttemptKey,
  shouldShowPeerReadyWaitNotice,
} from "./peerReadyWaitNotice.ts";

const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const sessionId = "session-current";
const attemptKey = peerReadyWaitAttemptKey(sessionId, 3, 0)!;

test("uses a bounded seven-second wait and binds the timer to session and status generations", () => {
  assert.equal(PEER_READY_WAIT_NOTICE_DELAY_MS, 7_000);
  assert.equal(attemptKey, "3:0:session-current");
  assert.equal(peerReadyWaitAttemptKey(null, 3, 0), null);
  assert.equal(peerReadyWaitAttemptKey("", 3, 0), null);
  assert.notEqual(peerReadyWaitAttemptKey(sessionId, 4, 0), attemptKey);
  assert.notEqual(peerReadyWaitAttemptKey(sessionId, 3, 1), attemptKey);
  assert.notEqual(peerReadyWaitAttemptKey("session-next", 3, 0), attemptKey);
});

test("shows guidance only after the current Waiting for device timer expires", () => {
  assert.equal(shouldShowPeerReadyWaitNotice({
    status: "Waiting for device", sessionId, attemptKey, expiredAttemptKey: null,
  }), false);
  assert.equal(shouldShowPeerReadyWaitNotice({
    status: "Waiting for device", sessionId, attemptKey, expiredAttemptKey: attemptKey,
  }), true);
});

test("hides guidance when status, session, or timer attempt changes", () => {
  for (const status of ["connected", "recovering", "failed", "disconnected"]) {
    assert.equal(shouldShowPeerReadyWaitNotice({
      status, sessionId, attemptKey, expiredAttemptKey: attemptKey,
    }), false, `${status} must hide the waiting guidance`);
  }
  assert.equal(shouldShowPeerReadyWaitNotice({
    status: "Waiting for device", sessionId: null, attemptKey: null, expiredAttemptKey: attemptKey,
  }), false);
  assert.equal(shouldShowPeerReadyWaitNotice({
    status: "Waiting for device", sessionId: "session-next",
    attemptKey: peerReadyWaitAttemptKey("session-next", 3, 0), expiredAttemptKey: attemptKey,
  }), false);
  assert.equal(shouldShowPeerReadyWaitNotice({
    status: "Waiting for device", sessionId,
    attemptKey: peerReadyWaitAttemptKey(sessionId, 3, 1), expiredAttemptKey: attemptKey,
  }), false);
});

test("the rendered waiting hint is informational and does not auto-disconnect or reconnect", () => {
  const start = appSource.indexOf("{showPeerReadyWaitNotice&&");
  const end = appSource.indexOf("{showFirstFrameWaitNotice&&", start);
  assert.ok(start >= 0 && end > start, "the waiting hint is rendered before the first-frame notice");
  const notice = appSource.slice(start, end);
  assert.match(notice, /role="status"/);
  assert.doesNotMatch(notice, /disconnect\s*\(|void\s+connect\s*\(|onJoin|onBack/);
});
