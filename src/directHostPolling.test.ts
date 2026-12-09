import assert from "node:assert/strict";
import test from "node:test";
import { nextDirectHostPollDelay } from "./directHostPolling.ts";

test("direct-host polling delay starts at 2.5 seconds and doubles after failures", () => {
  assert.deepEqual(
    [0, 1, 2, 3].map(nextDirectHostPollDelay),
    [2_500, 5_000, 10_000, 20_000]
  );
});

test("direct-host polling delay caps at 30 seconds", () => {
  assert.deepEqual(
    [4, 5, 10, 100].map(nextDirectHostPollDelay),
    [30_000, 30_000, 30_000, 30_000]
  );
});
