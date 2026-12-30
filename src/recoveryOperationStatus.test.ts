import assert from "node:assert/strict";
import test from "node:test";
import { recoveryOperationLiveRegion } from "./recoveryOperationStatus.ts";

test("progress, completion, and cancellation use polite atomic status", () => {
  for (const phase of ["pending", "complete", "cancelled"] as const) {
    assert.deepEqual(recoveryOperationLiveRegion(phase), {
      role: "status",
      "aria-live": "polite",
      "aria-atomic": true,
    });
  }
});

test("recoverable operation failures are announced as atomic alerts", () => {
  assert.deepEqual(recoveryOperationLiveRegion("retryable"), {
    role: "alert",
    "aria-live": "assertive",
    "aria-atomic": true,
  });
});
