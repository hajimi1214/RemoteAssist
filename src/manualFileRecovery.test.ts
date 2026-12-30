import assert from "node:assert/strict";
import test from "node:test";
import { createManualFileRecoverySnapshot, MANUAL_FILE_RECOVERY_MAX_AGE_MS, parseManualFileRecovery, readManualFileRecovery, serializeManualFileRecovery } from "./manualFileRecovery.ts";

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

test("stale recovery snapshots are not restored into a later session", () => {
  const capturedAt = 100_000;
  const snapshot = createManualFileRecoverySnapshot(1, 32, capturedAt);
  const storage = { getItem: () => serializeManualFileRecovery(snapshot) };
  assert.deepEqual(readManualFileRecovery(storage, capturedAt + MANUAL_FILE_RECOVERY_MAX_AGE_MS), snapshot);
  assert.equal(readManualFileRecovery(storage, capturedAt + MANUAL_FILE_RECOVERY_MAX_AGE_MS + 1), null);
  assert.equal(readManualFileRecovery(storage, capturedAt - 1), null);
});
