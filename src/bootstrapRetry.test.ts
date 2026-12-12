import assert from "node:assert/strict";
import test from "node:test";
import { SignalingHttpError } from "./signaling.ts";
import {
  BOOTSTRAP_DEVICE_IDENTITY_ERROR,
  bootstrapRetryDelay,
  clearBootstrapDeviceIdentityError,
  isRetryableBootstrapFailure,
} from "./bootstrapRetry.ts";

test("successful device registration clears its prior identity-storage error", () => {
  assert.equal(clearBootstrapDeviceIdentityError(BOOTSTRAP_DEVICE_IDENTITY_ERROR), "");
});

test("successful device registration preserves unrelated errors", () => {
  assert.equal(clearBootstrapDeviceIdentityError("A different operation failed."), "A different operation failed.");
});

test("successful device registration preserves an empty error", () => {
  assert.equal(clearBootstrapDeviceIdentityError(""), "");
});

test("bootstrap retry delays increase and stay capped after repeated failures", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map(bootstrapRetryDelay),
    [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
  );
  assert.equal(bootstrapRetryDelay(Number.MAX_SAFE_INTEGER), 30_000);
});

test("bootstrap retry policy rejects invalid attempt indexes", () => {
  for (const attempt of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(bootstrapRetryDelay(attempt), null, `attempt ${String(attempt)} must be exhausted`);
  }
});

test("bootstrap retry policy retries network TypeErrors and server errors", () => {
  assert.equal(isRetryableBootstrapFailure(new TypeError("network unavailable")), true);
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(500, "server error")), true);
});

test("bootstrap retry policy retries request timeouts", () => {
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(408, "request timeout")), true);
});

test("bootstrap retry policy retries temporary rate limits but rejects deterministic client failures", () => {
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(429, "rate limited")), true);
  for (const status of [400, 401, 403, 404, 409]) {
    assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(status, "client error")), false, `HTTP ${status} must not retry`);
  }
});

test("bootstrap retry policy does not retry auth, client, or generic errors", () => {
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(401, "unauthorized")), false);
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(400, "bad request")), false);
  assert.equal(isRetryableBootstrapFailure(new Error("unexpected failure")), false);
});
