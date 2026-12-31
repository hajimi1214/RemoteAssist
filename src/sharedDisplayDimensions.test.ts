import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSharedDisplayDimensions } from "./sharedDisplayDimensions.ts";

test("accepts bounded positive integer dimensions without retaining extra fields", () => {
  assert.deepEqual(normalizeSharedDisplayDimensions({ width: 2560, height: 1440, name: "private monitor name" }), { width: 2560, height: 1440 });
});

test("rejects incomplete, fractional, unsafe, or out-of-range dimensions", () => {
  for (const value of [null, [], {}, { width: 0, height: 720 }, { width: 1920, height: 65_536 },
    { width: 1280.5, height: 720 }, { width: Number.MAX_SAFE_INTEGER + 1, height: 720 }]) {
    assert.equal(normalizeSharedDisplayDimensions(value), undefined);
  }
});
