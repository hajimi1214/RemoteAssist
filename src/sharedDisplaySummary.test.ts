import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSharedDisplaySummary } from "./sharedDisplaySummary.ts";

test("normalizes display identity without exposing the native display id", () => {
  assert.deepEqual(normalizeSharedDisplaySummary({
    id: "\\.\\DISPLAY2", name: "  Office\nScreen  ", width: 2560, height: 1440, isPrimary: false, inputEpoch: 8,
  }), { name: "Office Screen", width: 2560, height: 1440, isPrimary: false });
});

test("rejects malformed display summaries and out-of-range dimensions", () => {
  for (const value of [
    null, [], { name: "display", width: 0, height: 1080, isPrimary: true },
    { name: "display", width: 1920.5, height: 1080, isPrimary: true },
    { name: "display", width: 1920, height: 65_536, isPrimary: true },
    { name: "display", width: 1920, height: 1080, isPrimary: 1 },
    { name: "x".repeat(257), width: 1920, height: 1080, isPrimary: true },
  ]) assert.equal(normalizeSharedDisplaySummary(value), undefined);
});
