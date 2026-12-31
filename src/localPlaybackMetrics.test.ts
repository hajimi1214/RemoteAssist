import assert from "node:assert/strict";
import test from "node:test";
import { localPlaybackSummary } from "./localPlaybackMetrics.ts";

test("formats local presentation and dropped-frame statistics", () => {
  assert.equal(localPlaybackSummary(100, 3), "本地呈现 100 帧；丢帧 3（3%）");
  assert.equal(localPlaybackSummary(200, 1), "本地呈现 200 帧；丢帧 1（0.5%）");
});

test("reports empty presentation without inferring network loss", () => {
  assert.equal(localPlaybackSummary(0, 0), "本地尚无可用呈现帧统计。");
});

test("rejects malformed or impossible browser counters", () => {
  for (const [total, dropped] of [[-1, 0], [3, -1], [4, 5], [1.5, 0], [Number.NaN, 0], [Number.MAX_SAFE_INTEGER + 1, 0]]) {
    assert.equal(localPlaybackSummary(total, dropped), undefined);
  }
});
