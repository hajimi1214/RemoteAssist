import assert from "node:assert/strict";
import test from "node:test";
import { RemotePacketLossBitratePolicy } from "./remotePacketLossPacing.ts";

const REQUESTED_BITRATE = 8_000_000;

test("two ordinary-loss samples apply the 75 percent bitrate cap", () => {
  const policy = new RemotePacketLossBitratePolicy();
  assert.equal(policy.observe(5, 0), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 0), REQUESTED_BITRATE);
  assert.equal(policy.observe(5, 1_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 1_000), 6_000_000);
});

test("alternating pressure samples apply the moderate cap without severe escalation", () => {
  const policy = new RemotePacketLossBitratePolicy();
  assert.equal(policy.observe(5, 0), false);
  assert.equal(policy.observe(12, 1_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 1_000), 6_000_000);
  assert.equal(policy.observe(5, 2_000), false);
  assert.equal(policy.observe(12, 3_000), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 3_000), 6_000_000);
  assert.equal(policy.observe(12, 4_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 4_000), 4_000_000);
});

test("two severe-loss samples apply the 50 percent cap and ordinary loss cannot lower it", () => {
  const policy = new RemotePacketLossBitratePolicy();
  assert.equal(policy.observe(12, 0), false);
  assert.equal(policy.observe(12, 1_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 1_000), 4_000_000);
  assert.equal(policy.observe(5, 2_000), false);
  assert.equal(policy.observe(5, 3_000), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 3_000), 4_000_000);
});

test("severe loss escalates an existing ordinary-loss cap after two samples", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(5, 0);
  policy.observe(5, 1_000);
  assert.equal(policy.observe(12, 2_000), false);
  assert.equal(policy.observe(12, 3_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 3_000), 4_000_000);
});

test("four healthy samples spanning four seconds recover one tier at a time", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(12, 0);
  policy.observe(12, 1_000);
  for (const time of [2_000, 3_000, 4_000]) assert.equal(policy.observe(1, time), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 4_000), 4_000_000);
  assert.equal(policy.observe(1, 6_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 6_000), 6_000_000);

  for (const time of [7_000, 8_000, 9_000]) assert.equal(policy.observe(1, time), false);
  assert.equal(policy.observe(1, 11_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 11_000), REQUESTED_BITRATE);
});

test("loss between healthy and pressure thresholds breaks recovery hysteresis", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(5, 0);
  policy.observe(5, 1_000);
  policy.observe(1, 2_000);
  policy.observe(1, 3_000);
  policy.observe(2, 4_000);
  policy.observe(1, 5_000);
  policy.observe(1, 6_000);
  assert.equal(policy.observe(1, 7_000), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 7_000), 6_000_000);
  assert.equal(policy.observe(1, 9_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 9_000), REQUESTED_BITRATE);
});

test("pressure expires only after five seconds without valid loss evidence", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(5, 0);
  policy.observe(5, 1_000);
  assert.equal(policy.limit(REQUESTED_BITRATE, 6_000), 6_000_000);
  assert.equal(policy.limit(REQUESTED_BITRATE, 6_001), REQUESTED_BITRATE);
});

test("invalid loss evidence breaks candidates but does not refresh active pressure", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(12, 0);
  assert.equal(policy.observe(Number.NaN, 500), false);
  assert.equal(policy.observe(12, 1_000), false);
  assert.equal(policy.observe(12, 2_000), true);
  assert.equal(policy.observe(Number.POSITIVE_INFINITY, 6_000), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 7_001), REQUESTED_BITRATE);
});

test("out-of-range loss values are rejected without advancing pressure or health evidence", () => {
  const policy = new RemotePacketLossBitratePolicy();
  const invalidLossValues = [undefined, null, -0.01, 100.01, Number.NEGATIVE_INFINITY, "5"];
  invalidLossValues.forEach((invalidLoss, index) => {
    assert.equal(policy.observe(invalidLoss, (index + 1) * 1_000), false);
  });
  assert.equal(policy.observe(5, 7_000), false);
  assert.equal(policy.observe(5, 8_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 8_000), 6_000_000);
});

test("invalid, duplicate, and out-of-order timestamps are rejected", () => {
  const policy = new RemotePacketLossBitratePolicy();
  assert.equal(policy.observe(5, Number.NaN), false);
  assert.equal(policy.observe(5, -1), false);
  assert.equal(policy.observe(5, 1_000), false);
  assert.equal(policy.observe(5, 1_000), false);
  assert.equal(policy.observe(5, 500), false);
  assert.equal(policy.observe(5, 2_000), false);
  assert.equal(policy.observe(5, 3_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 3_000), 6_000_000);
});

test("duplicate or out-of-order timestamps break pending loss evidence streaks", () => {
  const pressure = new RemotePacketLossBitratePolicy();
  assert.equal(pressure.observe(5, 0), false);
  assert.equal(pressure.observe(5, 0), false);
  assert.equal(pressure.observe(5, 1_000), false, "a duplicate timestamp cannot count toward pressure");
  assert.equal(pressure.observe(5, 2_000), true, "two fresh loss samples are still required");
  assert.equal(pressure.limit(REQUESTED_BITRATE, 2_000), 6_000_000);

  const recovery = new RemotePacketLossBitratePolicy();
  recovery.observe(12, 0);
  recovery.observe(12, 1_000);
  recovery.observe(1, 2_000);
  recovery.observe(1, 3_000);
  recovery.observe(1, 4_000);
  assert.equal(recovery.observe(1, 3_500), false, "an out-of-order sample breaks recovery hysteresis");
  assert.equal(recovery.observe(1, 5_000), false);
  assert.equal(recovery.limit(REQUESTED_BITRATE, 5_000), 4_000_000);
});

test("a pressure candidate must use fresh samples", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(5, 0);
  assert.equal(policy.observe(5, 5_001), false);
  assert.equal(policy.limit(REQUESTED_BITRATE, 5_001), REQUESTED_BITRATE);
  assert.equal(policy.observe(5, 6_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 6_000), 6_000_000);
});

test("reset clears pressure, candidate, and sample ordering", () => {
  const policy = new RemotePacketLossBitratePolicy();
  policy.observe(12, 0);
  policy.observe(12, 1_000);
  policy.reset();
  assert.equal(policy.limit(REQUESTED_BITRATE, 1_000), REQUESTED_BITRATE);
  assert.equal(policy.observe(5, 0), false);
  assert.equal(policy.observe(5, 1_000), true);
  assert.equal(policy.limit(REQUESTED_BITRATE, 1_000), 6_000_000);
});
