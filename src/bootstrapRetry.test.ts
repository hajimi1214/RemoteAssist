import assert from "node:assert/strict";
import test from "node:test";
import { SignalingHttpError } from "./signaling.ts";
import { bootstrapRetryDelay, isRetryableBootstrapFailure } from "./bootstrapRetry.ts";

test("bootstrap retry delays increase to the configured maximum", () => {
  assert.deepEqual(
    [0, 1, 2, 3].map(bootstrapRetryDelay),
    [1_000, 2_000, 4_000, 8_000],
  );
});

test("bootstrap retry policy returns null after its finite retry budget", () => {
  assert.equal(bootstrapRetryDelay(4), null);
  assert.equal(bootstrapRetryDelay(Number.MAX_SAFE_INTEGER), null);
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

test("bootstrap retry policy does not retry auth, client, or generic errors", () => {
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(401, "unauthorized")), false);
  assert.equal(isRetryableBootstrapFailure(new SignalingHttpError(400, "bad request")), false);
  assert.equal(isRetryableBootstrapFailure(new Error("unexpected failure")), false);
});
