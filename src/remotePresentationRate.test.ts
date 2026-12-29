import assert from "node:assert/strict";
import test from "node:test";
import { RemotePresentationRatePolicy } from "./remotePresentationRate.ts";

test("sender caps game capture near the fresh receiver presentation rate", () => {
  const policy = new RemotePresentationRatePolicy();
  assert.equal(policy.observe(60.2, 1_000), true);
  assert.equal(policy.limit(90, 2_000), 62);
  assert.equal(policy.limit(60, 2_000), 60);
  assert.equal(policy.limit(30, 2_000), 30);
});

test("presentation headroom never lets a quantization bucket exceed the measured receive cadence",()=>{
  const policy=new RemotePresentationRatePolicy();
  assert.equal(policy.observe(37.6,1_000),true);
  const ceiling=policy.limit(90,1_001);
  assert.equal(ceiling,39);
  assert.ok(ceiling<=37.6+2,"the sender ceiling remains within the configured two-FPS headroom");
});

test("very low receiver presentation cadence can lower capture below the normal profile floor",()=>{
  const stalled=new RemotePresentationRatePolicy();
  assert.equal(stalled.observe(1,0),true);
  assert.equal(stalled.limit(90,1),5);
  const slow=new RemotePresentationRatePolicy();
  assert.equal(slow.observe(8,0),true);
  assert.equal(slow.limit(90,1),10);
});

test("hidden presentation pins capture low and foreground restoration re-probes instead of trusting stale FPS",()=>{
  const policy=new RemotePresentationRatePolicy();
  policy.observe(60,0);
  assert.equal(policy.limit(90,1),62);
  assert.equal(policy.setPresentationVisible(false,2_000),true);
  assert.equal(policy.limit(90,2_001),5);
  assert.equal(policy.observe(60,3_000),false,"background callbacks cannot raise the capture limit");
  assert.equal(policy.setPresentationVisible(false,4_000),false);
  assert.equal(policy.limit(90,40_000),5,"timer throttling cannot expire the hidden-view cap");
  assert.equal(policy.setPresentationVisible(true,5_000),true);
  assert.equal(policy.limit(90,5_001),30,"foregrounding discards stale FPS and uses a bounded presentation probe");
  assert.equal(policy.observe(60,6_000),true);
  assert.equal(policy.limit(90,6_001),30,"a single fresh sample does not restore the full rate");
  policy.observe(60,7_000);
  assert.equal(policy.limit(90,7_001),30);
  policy.observe(60,8_000);
  assert.equal(policy.limit(90,8_001),62,"three foreground samples restore receiver-paced capture");
});

test("quality resets during background presentation preserve the low capture ceiling",()=>{
  const policy=new RemotePresentationRatePolicy();
  policy.setPresentationVisible(false,1_000);
  policy.reset();
  assert.equal(policy.limit(90,1_001),5);
  policy.setPresentationVisible(true,2_000);
  assert.equal(policy.limit(90,2_001),30);
});

test("receiver feedback expires and invalid samples cannot change the cap", () => {
  const policy = new RemotePresentationRatePolicy();
  policy.observe(30, 1_000);
  for (const sample of [Number.NaN, Number.POSITIVE_INFINITY, 0, 121, "60"]) {
    assert.equal(policy.observe(sample, 2_000), false);
  }
  assert.equal(policy.limit(90, 6_000), 32);
  assert.equal(policy.limit(90, 6_001), 30, "expired feedback enters a bounded presentation probe");
  assert.equal(policy.observe(60, 6_002), true);
  assert.equal(policy.limit(90, 6_003), 30, "the first fresh sample keeps the bounded probe");
  assert.equal(policy.observe(60, 7_000), true);
  assert.equal(policy.limit(90, 7_001), 30, "the second fresh sample keeps recovery hysteretic");
  assert.equal(policy.observe(60, 8_000), true);
  assert.equal(policy.limit(90, 8_001), 62, "the third fresh sample restores receiver-paced capture");
});

test("a fresh high-rate sample after a feedback gap keeps the bounded probe", () => {
  const policy = new RemotePresentationRatePolicy();
  policy.observe(60, 0);
  assert.equal(policy.limit(90, 1), 62);

  assert.equal(policy.observe(60, 5_001), true);
  assert.equal(policy.limit(90, 5_002), 30, "the first sample after stale feedback remains on the foreground probe");
  policy.observe(60, 6_000);
  assert.equal(policy.limit(90, 6_001), 30);
  policy.observe(60, 7_000);
  assert.equal(policy.limit(90, 7_001), 62, "three fresh samples are required to restore the prior cadence");
});

test("long presentation-tail intervals lower capture before average FPS falls", () => {
  const policy = new RemotePresentationRatePolicy();
  assert.equal(policy.observe(60, 0, 120), true);
  assert.equal(policy.limit(90, 1), 32, "a long P95 tail halves the receiver-aware capture ceiling");
  assert.equal(policy.observe(60, 2_000, 16.7), true);
  assert.equal(policy.limit(90, 2_001), 32, "recovery remains hysteretic after the tail clears");
  policy.observe(60, 4_000, 16.7);
  policy.observe(60, 6_000, 16.7);
  assert.equal(policy.limit(90, 6_001), 62, "fresh healthy intervals restore the receiver cadence");
});

test("P99 and maximum presentation tails lower capture when P95 hides a stall", () => {
  const p99 = new RemotePresentationRatePolicy();
  assert.equal(p99.observe(60, 0, undefined, 220), true);
  assert.equal(p99.limit(90, 1), 32, "a long P99 tail lowers the sender ceiling");

  const maximum = new RemotePresentationRatePolicy();
  assert.equal(maximum.observe(60, 0, undefined, undefined, 520), true);
  assert.equal(maximum.limit(90, 1), 32, "a long maximum frame interval lowers the sender ceiling");
});

test("future timestamps and reset state cannot keep a stale capture cap", () => {
  const policy = new RemotePresentationRatePolicy();
  policy.observe(30, 2_000);
  assert.equal(policy.limit(90, 1_999), 90);
  policy.reset();
  assert.equal(policy.limit(90, 2_001), 90);
});

test("an increased sender profile probes afresh instead of remaining trapped by a low prior cadence", () => {
  const policy = new RemotePresentationRatePolicy();
  assert.equal(policy.limit(30, 0), 30);
  policy.observe(30, 100);
  assert.equal(policy.limit(60, 200), 30, "a profile increase starts with a bounded fresh presentation probe");
  policy.observe(30, 300);
  assert.equal(policy.limit(60, 400), 30, "the first fresh sample keeps the bounded probe");
  policy.observe(30, 500);
  assert.equal(policy.limit(60, 600), 30, "the second fresh sample keeps recovery hysteretic");
  policy.observe(30, 700);
  assert.equal(policy.limit(60, 800), 32);
});

test("receiver pressure lowers capture pacing immediately while recovery requires three fresh windows",()=>{
  const policy=new RemotePresentationRatePolicy();
  policy.observe(60,0);
  assert.equal(policy.limit(90,100),62);
  assert.equal(policy.observe(30,2_000),true);
  assert.equal(policy.limit(90,2_001),32);
  assert.equal(policy.observe(60,4_000),true);
  assert.equal(policy.limit(90,4_001),32);
  assert.equal(policy.observe(60,6_000),true);
  assert.equal(policy.limit(90,6_001),32);
  assert.equal(policy.observe(60,8_000),true);
  assert.equal(policy.limit(90,8_001),62);
});

test("nearby higher presentation buckets recover conservatively instead of resetting progress",()=>{
  const policy=new RemotePresentationRatePolicy();
  policy.observe(30,0);
  assert.equal(policy.limit(90,1),32);
  policy.observe(60,2_000);
  policy.observe(70,4_000);
  assert.equal(policy.limit(90,4_001),32);
  policy.observe(60,6_000);
  assert.equal(policy.limit(90,6_001),62);
});

test("invalid, duplicate, or changed feedback breaks only the pending frame-rate recovery streak",()=>{
  const policy=new RemotePresentationRatePolicy();
  policy.observe(30,0);
  assert.equal(policy.limit(90,1),32);
  policy.observe(60,2_000);
  assert.equal(policy.observe(Number.NaN,3_000),false);
  policy.observe(60,4_000);
  assert.equal(policy.observe(60,4_000),false);
  policy.observe(60,6_000);
  assert.equal(policy.limit(90,6_001),32);
  policy.observe(60,8_000);
  assert.equal(policy.limit(90,8_001),32);
  policy.observe(60,10_000);
  assert.equal(policy.limit(90,10_001),62);
});
