import assert from "node:assert/strict";
import test from "node:test";
import { localPlaybackDroppedFramePercent, localPlaybackFrameRate, localPlaybackSummary } from "./localPlaybackMetrics.ts";

test("formats local presentation and dropped-frame statistics", () => {
  assert.equal(localPlaybackSummary(100, 3), "本地呈现 100 帧；丢帧 3（3%）");
  assert.equal(localPlaybackSummary(200, 1), "本地呈现 200 帧；丢帧 1（0.5%）");
});

test("computes dropped-frame percentage only from monotonic sample windows", () => {
  assert.equal(localPlaybackDroppedFramePercent(100, 0, 10, 0), 10);
  assert.equal(localPlaybackDroppedFramePercent(20, 0, 5, 0), 25);
  assert.equal(localPlaybackDroppedFramePercent(10, 10, 2, 2), undefined);
  assert.equal(localPlaybackDroppedFramePercent(9, 10, 2, 2), undefined);
  assert.equal(localPlaybackDroppedFramePercent(Number.NaN, 0, 2, 0), undefined);
});

test("reports empty presentation without inferring network loss", () => {
  assert.equal(localPlaybackSummary(0, 0), "本地尚无可用呈现帧统计。");
});

test("rejects malformed or impossible browser counters", () => {
  for (const [total, dropped] of [[-1, 0], [3, -1], [4, 5], [1.5, 0], [Number.NaN, 0], [Number.MAX_SAFE_INTEGER + 1, 0]]) {
    assert.equal(localPlaybackSummary(total, dropped), undefined);
  }
});

test("calculates local presented FPS and preserves a zero-frame stall sample", () => {
  assert.equal(localPlaybackFrameRate(120, 60, 2_000), 30);
  assert.equal(localPlaybackFrameRate(60, 60, 2_000), 0);
  assert.equal(localPlaybackSummary(120, 0, 30), "本地呈现 120 帧；丢帧 0（0%）；本地呈现 30.0 FPS");
});

test("rounds local presentation frame rate to one decimal place", () => {
  assert.equal(localPlaybackFrameRate(39, 10, 2_000), 14.5);
});

test("appends local frame rate when total frame statistics are empty", () => {
  assert.equal(localPlaybackSummary(0, 0, 0), "本地尚无可用呈现帧统计；本地呈现 0.0 FPS");
});

test("rejects invalid local frame rate summaries", () => {
  assert.equal(localPlaybackSummary(120, 0, Number.NaN), undefined);
});

test("rejects malformed frame counters and elapsed values", () => {
  for (const [current, previous, elapsed] of [
    [-1, 0, 1_000], [1, -1, 1_000], [1.5, 0, 1_000], ["2", 1, 1_000],
    [1, 0, -1], [1, 0, "1_000"], [1, 0, Number.NaN],
  ]) {
    assert.equal(localPlaybackFrameRate(current, previous, elapsed), undefined);
  }
});

test("rejects rates that overflow during one-decimal rounding", () => {
  assert.equal(Number.isFinite(1_000 / 5e-305), true);
  assert.equal(localPlaybackFrameRate(1, 0, 5e-305), undefined);
});

test("rejects invalid playback rate windows", () => {
  assert.equal(localPlaybackFrameRate(2, 3, 2_000), undefined);
  assert.equal(localPlaybackFrameRate(2, 1, 0), undefined);
  assert.equal(localPlaybackFrameRate(Number.NaN, 1, 2_000), undefined);
  assert.equal(localPlaybackFrameRate(2, 1, Number.POSITIVE_INFINITY), undefined);
});
