import assert from "node:assert/strict";
import test from "node:test";
import { EncoderFramePacingPolicy } from "./encoderFramePacing.ts";

test("sustained encoder pressure reduces source pacing after two fresh windows", () => {
  const policy = new EncoderFramePacingPolicy();
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 0), undefined);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 1_500), 48);
  assert.equal(policy.limit(60, 1_500), 48);
});

test("dropped-frame pressure can cap pacing when encode duration is unavailable", () => {
  const policy = new EncoderFramePacingPolicy();
  policy.observe({ targetFps: 90, droppedFramePercent: 20 }, 0);
  assert.equal(policy.observe({ targetFps: 90, droppedFramePercent: 20 }, 1_500), 72);
});

test("severe encoder pressure lowers the cap further and moderate pressure cannot release it",()=>{
  const policy=new EncoderFramePacingPolicy();
  assert.equal(policy.observe({targetFps:60,encodeMs:20},0),undefined);
  assert.equal(policy.observe({targetFps:60,encodeMs:20},1_500),48);
  assert.equal(policy.observe({targetFps:60,encodeMs:40},3_000),30);
  assert.equal(policy.observe({targetFps:60,encodeMs:20},4_500),30);
  const recovered={targetFps:60,encodeMs:9,droppedFramePercent:1};
  for(const time of [6_000,8_000,10_000,12_000,14_000])assert.equal(policy.observe(recovered,time),30);
  assert.equal(policy.observe(recovered,16_000),36,"severe pressure recovers by one gradual step after the healthy window");
});

test("persistent encoder pressure only tightens the cap after the sender target changes", () => {
  const policy = new EncoderFramePacingPolicy();
  policy.observe({ targetFps: 60, encodeMs: 20 }, 0);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 1_500), 48);
  assert.equal(policy.observe({ targetFps: 90, encodeMs: 20 }, 3_000), 48);
  assert.equal(policy.limit(90, 3_000), 48);
  assert.equal(policy.observe({ targetFps: 30, encodeMs: 40 }, 4_500), 24);
  assert.equal(policy.limit(30, 4_500), 24);
});

test("recovery raises the encoder ceiling gradually across separate healthy windows", () => {
  const policy = new EncoderFramePacingPolicy();
  policy.observe({ targetFps: 60, encodeMs: 20 }, 0);
  policy.observe({ targetFps: 60, encodeMs: 20 }, 1_500);
  for (let index = 1; index <= 5; index++) {
    assert.equal(policy.observe({ targetFps: 60, encodeMs: 9, droppedFramePercent: 1 }, 1_500 + index * 2_000), 48);
  }
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 9, droppedFramePercent: 1 }, 13_500), 58);
  assert.equal(policy.limit(60, 13_500), 58);
  for (let index = 1; index <= 5; index++) {
    assert.equal(policy.observe({ targetFps: 60, encodeMs: 9, droppedFramePercent: 1 }, 13_500 + index * 2_000), 58);
  }
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 9, droppedFramePercent: 1 }, 25_500), undefined);
  assert.equal(policy.limit(60, 25_500), 60);
});

test("invalid, missing, stale and out-of-order evidence cannot alter active pressure", () => {
  const policy = new EncoderFramePacingPolicy();
  assert.equal(policy.observe(undefined, 0), undefined);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 1_000), undefined);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 900), undefined);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 2_000), 48);
  assert.equal(policy.observe({ targetFps: 0, encodeMs: 20 }, 3_000), 48);
  assert.equal(policy.observe(undefined, 4_000), 48);
  assert.equal(policy.limit(60, 6_500), 48);
  assert.equal(policy.limit(60, 7_001), 60, "expired encoder evidence releases the stale cap");
});

test("a fresh sample expires an old frame-rate ceiling before starting a new window", () => {
  const policy = new EncoderFramePacingPolicy();
  policy.observe({ targetFps: 60, encodeMs: 20 }, 0);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 1_500), 48);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 9, droppedFramePercent: 1 }, 7_001), undefined);
  assert.equal(policy.limit(60, 7_001), 60);
});

test("pressure ceilings never raise a low requested rate", () => {
  const policy = new EncoderFramePacingPolicy();
  policy.observe({ targetFps: 60, encodeMs: 20 }, 0);
  policy.observe({ targetFps: 60, encodeMs: 20 }, 1_500);
  assert.equal(policy.limit(30, 1_500), 30);
  assert.equal(policy.limit(10, 1_500), 10);
});

test("transport reset clears the encoder cap and all prior pressure windows", () => {
  const policy = new EncoderFramePacingPolicy();
  policy.observe({ targetFps: 60, encodeMs: 20 }, 0);
  policy.observe({ targetFps: 60, encodeMs: 20 }, 1_500);
  assert.equal(policy.limit(60, 1_500), 48);
  policy.reset();
  assert.equal(policy.limit(60, 1_501), 60);
  assert.equal(policy.observe({ targetFps: 60, encodeMs: 20 }, 1_502), undefined);
});
