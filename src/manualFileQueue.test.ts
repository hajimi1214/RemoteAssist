import assert from "node:assert/strict";
import test from "node:test";
import { appendManualQueueEntries } from "./manualFileQueue.ts";

test("appends selected files to an existing queue in selection order", () => {
  const result = appendManualQueueEntries(["first", "second"], ["third", "fourth"], 8);

  assert.deepEqual(result.entries, ["first", "second", "third", "fourth"]);
  assert.equal(result.acceptedCount, 2);
  assert.equal(result.rejectedCount, 0);
});

test("fills remaining queue capacity without dropping existing entries", () => {
  const current = [...Array(7).keys()].map(index => `existing-${index}`);
  const result = appendManualQueueEntries(current, ["accepted", "rejected-one", "rejected-two"], 8);

  assert.deepEqual(result.entries, [...current, "accepted"]);
  assert.equal(result.acceptedCount, 1);
  assert.equal(result.rejectedCount, 2);
});

test("a full queue rejects additions and preserves every queued item", () => {
  const current = [...Array(8).keys()].map(index => `queued-${index}`);
  const result = appendManualQueueEntries(current, ["new-file"], 8);

  assert.deepEqual(result.entries, current);
  assert.equal(result.acceptedCount, 0);
  assert.equal(result.rejectedCount, 1);
});
