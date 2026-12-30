import assert from "node:assert/strict";
import test from "node:test";
import { createManualFileRecoverySnapshot, parseManualFileRecovery, serializeManualFileRecovery } from "./manualFileRecovery.ts";

test("recovery snapshots preserve only bounded transfer counters", () => {
  const snapshot = createManualFileRecoverySnapshot(2, 1234, 5000);
  assert.deepEqual(snapshot, { pendingCount: 2, totalBytes: 1234, capturedAt: 5000 });
  assert.deepEqual(parseManualFileRecovery(serializeManualFileRecovery(snapshot)), snapshot);
});

test("invalid or oversized recovery snapshots are discarded", () => {
  assert.equal(createManualFileRecoverySnapshot(0, 1, 1), null);
  assert.equal(createManualFileRecoverySnapshot(9, 1, 1), null);
  assert.equal(createManualFileRecoverySnapshot(1, -1, 1), null);
  assert.equal(parseManualFileRecovery(JSON.stringify({ pendingCount: 1, totalBytes: 1, capturedAt: -1 })), null);
  assert.equal(parseManualFileRecovery("not-json"), null);
});
