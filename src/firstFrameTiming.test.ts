import assert from "node:assert/strict";
import test from "node:test";
import { beginFirstFrameTiming, bindFirstFrameTiming, markFirstFrameFallbackObserved, markFirstFramePresented } from "./firstFrameTiming.ts";

test("records only a valid presented frame for the bound session", () => {
  let timing = beginFirstFrameTiming(100);
  timing = bindFirstFrameTiming(timing, "session-a");

  const wrongSession = markFirstFramePresented(timing, { sessionId: "stale-session", now: 450, presentedFrames: 1, width: 1280, height: 720 });
  const noPresentedFrame = markFirstFramePresented(timing, { sessionId: "session-a", now: 450, presentedFrames: 0, width: 1280, height: 720 });
  const noDimensions = markFirstFramePresented(timing, { sessionId: "session-a", now: 450, presentedFrames: 1, width: 0, height: 720 });
  assert.equal(wrongSession.elapsedMs, undefined);
  assert.equal(noPresentedFrame.elapsedMs, undefined);
  assert.equal(noDimensions.elapsedMs, undefined);

  timing = markFirstFramePresented(timing, { sessionId: "session-a", now: 450, presentedFrames: 1, width: 1280, height: 720 });
  assert.equal(timing.elapsedMs, 350);
});

test("allows an immediately presented frame to measure zero milliseconds", () => {
  let timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");
  timing = markFirstFramePresented(timing, { sessionId: "session-a", now: 100, presentedFrames: 1, width: 1280, height: 720 });
  assert.equal(timing.elapsedMs, 0);
});

test("fallback observation latches frame readiness without claiming precise latency", () => {
  let timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");
  const sample = { sessionId: "session-a", presentedFrames: 1, width: 1280, height: 720 };
  const wrongSession = markFirstFrameFallbackObserved(timing, { ...sample, sessionId: "stale-session" });
  assert.equal(wrongSession, timing);
  assert.equal(markFirstFrameFallbackObserved(timing, { ...sample, presentedFrames: 0 }), timing);
  assert.equal(markFirstFrameFallbackObserved(timing, { ...sample, width: 0 }), timing);

  timing = markFirstFrameFallbackObserved(timing, sample);
  assert.equal(timing.fallbackObserved, true);
  assert.equal(timing.elapsedMs, undefined);
  assert.equal(markFirstFrameFallbackObserved(timing, sample), timing);
  assert.equal(markFirstFramePresented(timing, { sessionId: "session-a", now: 900, presentedFrames: 1, width: 1280, height: 720 }), timing,
    "a later callback cannot turn sampled fallback observation into first-frame latency");
});

test("rejects invalid and backwards timestamps without latching a value", () => {
  let timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");

  for (const now of [Number.NaN, Number.POSITIVE_INFINITY, 99]) {
    timing = markFirstFramePresented(timing, { sessionId: "session-a", now, presentedFrames: 1, width: 1280, height: 720 });
    assert.equal(timing.elapsedMs, undefined, `invalid callback timestamp ${now} must not latch`);
  }
  const invalidStart = bindFirstFrameTiming(beginFirstFrameTiming(Number.NaN), "session-a");
  assert.equal(markFirstFramePresented(invalidStart, { sessionId: "session-a", now: 150, presentedFrames: 1, width: 1280, height: 720 }).elapsedMs, undefined);
  assert.equal(timing.elapsedMs, undefined);
  timing = markFirstFramePresented(timing, { sessionId: "session-a", now: 150, presentedFrames: 1, width: 1280, height: 720 });
  assert.equal(timing.elapsedMs, 50, "a valid callback after rejected timestamps should still latch");
});

test("rejects fractional presented-frame counters", () => {
  const timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");
  const result = markFirstFramePresented(timing, { sessionId: "session-a", now: 150, presentedFrames: 1.5, width: 1280, height: 720 });
  assert.equal(result.elapsedMs, undefined);
});

test("rejects fractional presented-frame dimensions", () => {
  const timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");
  const result = markFirstFramePresented(timing, { sessionId: "session-a", now: 150, presentedFrames: 1, width: 1280.5, height: 720 });
  assert.equal(result.elapsedMs, undefined);
});

test("latches the first presented time through repeated callbacks and same-session recovery", () => {
  let timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");
  timing = markFirstFramePresented(timing, { sessionId: "session-a", now: 420, presentedFrames: 1, width: 1280, height: 720 });
  assert.equal(timing.elapsedMs, 320);

  timing = bindFirstFrameTiming(timing, "session-a");
  timing = markFirstFramePresented(timing, { sessionId: "session-a", now: 900, presentedFrames: 50, width: 1280, height: 720 });
  assert.equal(timing.elapsedMs, 320);
});

test("a new connection attempt resets the prior session latch", () => {
  let timing = bindFirstFrameTiming(beginFirstFrameTiming(100), "session-a");
  timing = markFirstFramePresented(timing, { sessionId: "session-a", now: 450, presentedFrames: 1, width: 1280, height: 720 });
  assert.equal(timing.elapsedMs, 350);

  timing = beginFirstFrameTiming(1_000);
  timing = bindFirstFrameTiming(timing, "session-b");
  assert.equal(timing.elapsedMs, undefined);
  const staleCallback = markFirstFramePresented(timing, { sessionId: "session-a", now: 1_200, presentedFrames: 1, width: 1280, height: 720 });
  assert.equal(staleCallback.elapsedMs, undefined);
  timing = markFirstFramePresented(timing, { sessionId: "session-b", now: 1_250, presentedFrames: 1, width: 1920, height: 1080 });
  assert.equal(timing.elapsedMs, 250);
});
