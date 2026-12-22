import assert from "node:assert/strict";
import test from "node:test";
import { rampVideoBitrateIncrease } from "./adaptiveBitrateRamp.ts";

test("bandwidth recovery raises the applied cap in bounded steps", () => {
  assert.equal(rampVideoBitrateIncrease(undefined, 8_000_000), 8_000_000);
  assert.equal(rampVideoBitrateIncrease(2_000_000, 8_000_000), 3_000_000);
  assert.equal(rampVideoBitrateIncrease(3_000_000, 8_000_000), 4_500_000);
  assert.equal(rampVideoBitrateIncrease(7_000_000, 8_000_000), 8_000_000);
});

test("rapid repeated profile updates accrue only the elapsed recovery budget", () => {
  assert.equal(rampVideoBitrateIncrease(2_000_000, 8_000_000, 150), 2_100_000);
  assert.equal(rampVideoBitrateIncrease(2_000_000, 8_000_000, 750), 2_500_000);
  assert.equal(rampVideoBitrateIncrease(2_000_000, 8_000_000, 3_000), 3_000_000);
  assert.equal(rampVideoBitrateIncrease(2_000_000, 8_000_000, 0), 2_000_000);
});

test("bandwidth pressure lowers the bitrate immediately", () => {
  assert.equal(rampVideoBitrateIncrease(8_000_000, 3_000_000), 3_000_000);
});

test("recovery from a zero bandwidth ceiling rises within the elapsed ramp budget", () => {
  assert.equal(rampVideoBitrateIncrease(0, 8_000_000), 1_000_000);
  assert.equal(rampVideoBitrateIncrease(0, 8_000_000, 150), 100_000);
});

test("missing and invalid prior bitrate values do not block the selected target", () => {
  assert.equal(rampVideoBitrateIncrease(Number.NaN, 8_000_000), 8_000_000);
  assert.equal(rampVideoBitrateIncrease(2_000_000, 0), 0);
});
