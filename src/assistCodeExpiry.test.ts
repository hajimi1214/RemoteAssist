import assert from "node:assert/strict";
import test from "node:test";
import { remainingAssistCodeSeconds } from "./assistCodeExpiry.ts";

test("rounds a positive remaining duration up to whole seconds", () => {
  assert.equal(remainingAssistCodeSeconds("1970-01-01T00:00:02.001Z", 0), 3);
});

test("reports zero at the exact expiry time", () => {
  assert.equal(remainingAssistCodeSeconds("1970-01-01T00:00:02.000Z", 2000), 0);
});

test("reports zero after expiry", () => {
  assert.equal(remainingAssistCodeSeconds("1970-01-01T00:00:01.000Z", 2000), 0);
});

test("represents invalid expiry timestamps distinctly", () => {
  assert.equal(remainingAssistCodeSeconds("not a timestamp", 0), null);
});
