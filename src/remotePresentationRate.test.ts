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

test("receiver feedback expires and invalid samples cannot change the cap", () => {
  const policy = new RemotePresentationRatePolicy();
  policy.observe(30, 1_000);
  for (const sample of [Number.NaN, Number.POSITIVE_INFINITY, 0, 121, "60"]) {
    assert.equal(policy.observe(sample, 2_000), false);
  }
  assert.equal(policy.limit(90, 6_000), 32);
  assert.equal(policy.limit(90, 6_001), 90);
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
  assert.equal(policy.limit(60, 200), 60);
  policy.observe(30, 300);
  assert.equal(policy.limit(60, 400), 32);
});
