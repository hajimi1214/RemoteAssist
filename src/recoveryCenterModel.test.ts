import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRecoveryCenterFileSummary, shouldClearRecoveryOnSessionEnd } from "./recoveryCenterModel.ts";

test("recovery center accepts only bounded state, count, and size fields", () => {
  const summary = { pendingCount: 2, totalBytes: 1024, persisted: true, resendWaiting: false };
  assert.deepEqual(normalizeRecoveryCenterFileSummary(summary), summary);
  for (const sensitiveField of ["fileName", "path", "serviceAddress", "token", "deviceId", "contents"]) {
    assert.equal(normalizeRecoveryCenterFileSummary({ ...summary, [sensitiveField]: "secret" }), null, sensitiveField);
  }
  assert.equal(normalizeRecoveryCenterFileSummary({ pendingCount: 9, totalBytes: 1, persisted: false, resendWaiting: false }), null);
  assert.equal(normalizeRecoveryCenterFileSummary({ pendingCount: 1, totalBytes: 8 * 32 * 1024 * 1024 + 1, persisted: false, resendWaiting: false }), null);
});

test("recovery state clears only when an established session ends", () => {
  assert.equal(shouldClearRecoveryOnSessionEnd(null, null), false);
  assert.equal(shouldClearRecoveryOnSessionEnd(null, "session-1"), false);
  assert.equal(shouldClearRecoveryOnSessionEnd("session-1", "session-2"), false);
  assert.equal(shouldClearRecoveryOnSessionEnd("session-1", null), true);
});
