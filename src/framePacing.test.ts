import assert from "node:assert/strict";
import test from "node:test";
import { captureAcquireTimeoutMs, STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS } from "./framePacing.ts";

test("DXGI acquire timeout follows the requested sender frame interval", () => {
  assert.equal(captureAcquireTimeoutMs(60), 17);
  assert.equal(captureAcquireTimeoutMs(45), 23);
  assert.equal(captureAcquireTimeoutMs(30), 34);
  assert.equal(captureAcquireTimeoutMs(15), 67);
  assert.equal(captureAcquireTimeoutMs(0), 17);
  assert.equal(captureAcquireTimeoutMs(Number.NaN), 17);
});

test("steady-state capture uses a bounded event wait independent of sender frame pacing", () => {
  assert.equal(STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS, 100);
  assert.equal(captureAcquireTimeoutMs(60, true), 100);
  assert.equal(captureAcquireTimeoutMs(15, true), 100);
  assert.equal(captureAcquireTimeoutMs(60), 17);
});
