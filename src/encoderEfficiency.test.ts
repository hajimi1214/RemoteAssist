import assert from "node:assert/strict";
import test from "node:test";
import { capVideoQuality, EncoderEfficiencyPolicy } from "./encoderEfficiency.ts";

test("non-power-efficient encoder observations cap only sustained automatic quality pressure", () => {
  const policy = new EncoderEfficiencyPolicy();
  assert.equal(policy.observe({ powerEfficient: false }, 0), undefined);
  assert.equal(policy.observe({ powerEfficient: false }, 1_499), undefined);
  assert.equal(policy.observe({ powerEfficient: false }, 1_500), "Balanced");
  assert.equal(capVideoQuality("Sharp", policy.qualityCap), "Balanced");
  assert.equal(capVideoQuality("Constrained", policy.qualityCap), "Constrained");
});

test("missing or invalid efficiency observations do not manufacture a cap or recovery", () => {
  const policy = new EncoderEfficiencyPolicy();
  assert.equal(policy.observe({ powerEfficient: false }, 0), undefined);
  assert.equal(policy.observe(undefined, 1_500), undefined);
  assert.equal(policy.observe({ powerEfficient: false }, 1_500), undefined);
  assert.equal(policy.observe({ powerEfficient: false }, 3_000), undefined);
  assert.equal(policy.observe({ powerEfficient: false }, 4_500), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, Number.NaN), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 4_500), "Balanced");
});

test("power-efficient recovery clears the cap only after a fresh sustained window", () => {
  const policy = new EncoderEfficiencyPolicy();
  policy.observe({ powerEfficient: false }, 0);
  assert.equal(policy.observe({ powerEfficient: false }, 1_500), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 2_000), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 4_000), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 6_000), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 8_000), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 10_000), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 11_999), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 12_000), undefined);
});

test("reset removes a pending cap and does not retain stale recovery samples", () => {
  const policy = new EncoderEfficiencyPolicy();
  policy.observe({ powerEfficient: false }, 0);
  policy.observe({ powerEfficient: false }, 1_500);
  policy.observe({ powerEfficient: true }, 2_000);
  policy.reset();
  assert.equal(policy.qualityCap, undefined);
  assert.equal(policy.observe({ powerEfficient: true }, 12_000), undefined);
});

test("sustained browser target undershoot caps automatic quality and recovers conservatively", () => {
  const policy = new EncoderEfficiencyPolicy();
  assert.equal(policy.observe({ targetRatio: 0.6 }, 0), undefined);
  assert.equal(policy.observe({ targetRatio: 0.69 }, 1_500), "Balanced");
  for (const time of [2_000, 4_000, 6_000, 8_000, 10_000]) {
    assert.equal(policy.observe({ targetRatio: 0.9 }, time), "Balanced");
  }
  assert.equal(policy.observe({ targetRatio: 0.9 }, 12_000), undefined);
});

test("invalid browser target ratios never manufacture an encoder cap", () => {
  const policy = new EncoderEfficiencyPolicy();
  for (const targetRatio of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(policy.observe({ targetRatio }, 0), undefined);
  }
  assert.equal(policy.qualityCap, undefined);
});

test("out-of-order efficiency samples cannot advance cap or recovery evidence", () => {
  const policy = new EncoderEfficiencyPolicy();
  assert.equal(policy.observe({ powerEfficient: false }, 0), undefined);
  assert.equal(policy.observe({ powerEfficient: false }, 1_500), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 3_000), "Balanced");
  assert.equal(policy.observe({ powerEfficient: true }, 2_000), "Balanced");
  for (const time of [4_500, 6_000, 7_500, 9_000, 10_500, 12_500]) {
    assert.equal(policy.observe({ powerEfficient: true }, time), "Balanced");
  }
  assert.equal(policy.observe({ powerEfficient: true }, 14_500), undefined);
});

test("stale encoder evidence releases a quality cap after five seconds", () => {
  const policy = new EncoderEfficiencyPolicy();
  policy.observe({ powerEfficient: false }, 0);
  assert.equal(policy.observe({ powerEfficient: false }, 1_500), "Balanced");
  assert.equal(policy.observe(undefined, 6_500), "Balanced");
  assert.equal(policy.observe(undefined, 6_501), undefined);
});

test("sampling gaps restart pending pressure and recovery windows", () => {
  const pressure = new EncoderEfficiencyPolicy();
  assert.equal(pressure.observe({ powerEfficient: false }, 0), undefined);
  assert.equal(pressure.observe({ powerEfficient: false }, 5_001), undefined);
  assert.equal(pressure.observe({ powerEfficient: false }, 6_501), "Balanced");

  const recovery = new EncoderEfficiencyPolicy();
  recovery.observe({ powerEfficient: false }, 0);
  recovery.observe({ powerEfficient: false }, 1_500);
  assert.equal(recovery.observe({ powerEfficient: true }, 2_000), "Balanced");
  assert.equal(recovery.observe(undefined, 3_000), "Balanced");
  for (const time of [4_000, 6_000, 8_000, 10_000, 12_000, 13_999]) {
    assert.equal(recovery.observe({ powerEfficient: true }, time), "Balanced");
  }
  assert.equal(recovery.observe({ powerEfficient: true }, 14_000), undefined);
});
