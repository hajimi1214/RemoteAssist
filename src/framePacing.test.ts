import assert from "node:assert/strict";
import test from "node:test";
import { captureAcquireTimeoutMs, captureFrameIntervalMs, DEFAULT_CAPTURE_FPS, isTransientCaptureAcquireError, MAX_CAPTURE_FPS, nextCapturePollAt, nextCapturePollAtAfterEmpty, STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS, startupCaptureAcquireTimeoutMs, startupCaptureRetryWaitMs, STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS, STEADY_CAPTURE_EMPTY_RESPONSE_DELAY_MS, STEADY_CAPTURE_RETRY_ATTEMPTS, STEADY_CAPTURE_RETRY_DELAY_MS } from "./framePacing.ts";

test("DXGI acquire timeout follows the requested sender frame interval", () => {
  assert.equal(captureAcquireTimeoutMs(60), 17);
  assert.equal(captureAcquireTimeoutMs(90), 12);
  assert.equal(captureAcquireTimeoutMs(120), 12);
  assert.equal(captureAcquireTimeoutMs(240), 12);
  assert.equal(captureAcquireTimeoutMs(45), 23);
  assert.equal(captureAcquireTimeoutMs(30), 34);
  assert.equal(captureAcquireTimeoutMs(15), 67);
  assert.equal(DEFAULT_CAPTURE_FPS,60);
  assert.equal(MAX_CAPTURE_FPS,90);
  assert.equal(captureAcquireTimeoutMs(0), 17);
  assert.equal(captureAcquireTimeoutMs(Number.NaN), 17);
});

test("steady-state capture uses a bounded event wait independent of sender frame pacing", () => {
  assert.equal(STEADY_CAPTURE_ACQUIRE_TIMEOUT_MS, 500);
  assert.equal(captureAcquireTimeoutMs(60, true), 500);
  assert.equal(captureAcquireTimeoutMs(15, true), 500);
  assert.equal(captureAcquireTimeoutMs(60), 17);
  assert.equal(captureAcquireTimeoutMs(90), 12);
});

test("startup capture keeps three fast attempts, then backs off empty IPC polls", () => {
  assert.equal(startupCaptureAcquireTimeoutMs(60, 0), 17);
  assert.equal(startupCaptureAcquireTimeoutMs(90, 0), 12);
  assert.equal(startupCaptureAcquireTimeoutMs(60, 2), 17);
  assert.equal(startupCaptureAcquireTimeoutMs(60, 3), STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS);
  assert.equal(startupCaptureAcquireTimeoutMs(15, 99), STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS);
  assert.equal(startupCaptureAcquireTimeoutMs(60, Number.NaN), 17);
});

test("startup retry keeps the total empty-poll interval bounded without a second timeout-length sleep",()=>{
  assert.equal(startupCaptureRetryWaitMs(0),STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS);
  assert.equal(startupCaptureRetryWaitMs(17),83);
  assert.equal(startupCaptureRetryWaitMs(100),0);
  assert.equal(startupCaptureRetryWaitMs(500),0);
  assert.equal(startupCaptureRetryWaitMs(Number.NaN),STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS);
});

test("startup capture retries only transient busy and timeout responses",()=>{
  assert.equal(isTransientCaptureAcquireError("capture_timeout"),true);
  assert.equal(isTransientCaptureAcquireError(new Error("capture_busy")),true);
  for(const code of ["direct_access_expired","capture_unavailable","capture_ended","capture_not_owned","windows_host_required","capture_failed"])
    assert.equal(isTransientCaptureAcquireError(code),false,`${code} is not an empty-frame poll`);
});

test("steady capture retries are short and bounded",()=>{
  assert.equal(STEADY_CAPTURE_RETRY_ATTEMPTS,2);
  assert.equal(STEADY_CAPTURE_RETRY_DELAY_MS,STARTUP_CAPTURE_RETRY_EVENT_WAIT_MS);
});

test("capture polling throttles fast replies to the requested frame interval", () => {
  assert.equal(captureFrameIntervalMs(60), 1000 / 60);
  assert.equal(nextCapturePollAt(1_000, 1_005, 60), 1_000 + 1000 / 60);
  assert.equal(nextCapturePollAt(Number.NaN, 2_000, 0), 2_000);
  assert.equal(nextCapturePollAt(Number.NaN, 5, 0), 1000 / DEFAULT_CAPTURE_FPS);
});

test("slow capture replies allow the next poll as soon as processing completes", () => {
  assert.equal(nextCapturePollAt(1_000, 1_500, 60), 1_500);
});

test("empty steady-state replies retain their bounded IPC backoff", () => {
  assert.equal(STEADY_CAPTURE_EMPTY_RESPONSE_DELAY_MS, 100);
  assert.equal(nextCapturePollAtAfterEmpty(1_000, 1_005, 60, false), 1_000 + 1000 / 60);
  assert.equal(nextCapturePollAtAfterEmpty(1_000, 1_005, 60, true), 1_105);
  assert.equal(nextCapturePollAtAfterEmpty(1_000, 1_500, 60, true), 1_600);
});
