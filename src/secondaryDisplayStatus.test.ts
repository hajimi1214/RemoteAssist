import assert from "node:assert/strict";
import test from "node:test";
import { updateSecondaryDisplayStatus } from "./secondaryDisplayStatus.ts";

test("does not show an ended notice before a display has been shared", () => {
  assert.equal(updateSecondaryDisplayStatus("idle", 0), "idle");
});

test("retains an ended notice after the active display slot is removed", () => {
  assert.equal(updateSecondaryDisplayStatus("active", 0), "ended");
});

test("a newly shared display clears the stale ended notice", () => {
  assert.equal(updateSecondaryDisplayStatus("ended", 1), "active");
});

test("ignores invalid stream counts without changing status", () => {
  assert.equal(updateSecondaryDisplayStatus("active", -1), "active");
  assert.equal(updateSecondaryDisplayStatus("ended", Number.NaN), "ended");
});
