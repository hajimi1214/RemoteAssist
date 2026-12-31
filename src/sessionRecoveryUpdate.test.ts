import assert from "node:assert/strict";
import test from "node:test";
import { applySessionScopedRecoveryUpdate } from "./sessionRecoveryUpdate.ts";

type Summary = { pendingCount: number; totalBytes: number; persisted: boolean; resendWaiting: boolean };

const summary = (pendingCount: number): Summary => ({
  pendingCount,
  totalBytes: pendingCount * 1024,
  persisted: pendingCount > 0,
  resendWaiting: false,
});

test("initial unscoped recovery snapshot is readable before any session starts", () => {
  assert.deepEqual(applySessionScopedRecoveryUpdate(null, summary(2), undefined, undefined, false), summary(2));
});

test("only matching active-session summaries replace recovery state", () => {
  const prior = summary(1);
  assert.deepEqual(applySessionScopedRecoveryUpdate(prior, summary(2), "session-b", "session-a", false), prior);
  assert.deepEqual(applySessionScopedRecoveryUpdate(prior, summary(3), "session-b", "session-b", true), summary(3));
  assert.deepEqual(applySessionScopedRecoveryUpdate(prior, summary(4), "session-b", undefined, false), prior);
});

test("late updates after disconnect cannot replace the final file summary", () => {
  const receivedFileSummary = summary(1);
  assert.deepEqual(applySessionScopedRecoveryUpdate(receivedFileSummary, summary(0), undefined, "old-session", true), receivedFileSummary);
  assert.deepEqual(applySessionScopedRecoveryUpdate(receivedFileSummary, summary(5), undefined, undefined, true), receivedFileSummary);
});
