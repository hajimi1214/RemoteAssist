import assert from "node:assert/strict";
import test from "node:test";
import { appendManualQueueEntries, cancelActiveManualFileProgress, manualFileTransferConnectionState, shouldReturnManualFileToRetryQueue } from "./manualFileQueue.ts";
import type { ManualFileProgress } from "./manualFileTransfer.ts";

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

test("a transfer stays attached to its request during recovery but becomes manually retryable when the session ends", () => {
  assert.equal(shouldReturnManualFileToRetryQueue(false, true, 7), false, "temporary transport recovery preserves the active request association");
  assert.equal(shouldReturnManualFileToRetryQueue(true, false, 7), false, "an available transfer remains active");
  assert.equal(shouldReturnManualFileToRetryQueue(false, false, 7), true, "a terminal loss moves the retained file back to manual retry");
  assert.equal(shouldReturnManualFileToRetryQueue(false, true, undefined), false);
});

test("file capability survives recoverable status transitions without sticking after resume", () => {
  const recovering = manualFileTransferConnectionState(true, "recovering");
  assert.deepEqual(recovering, { supported: true, recovering: true }, "recovery temporarily gates UI use but preserves the negotiated capability");
  assert.deepEqual(manualFileTransferConnectionState(recovering.supported, "connected"), { supported: true, recovering: false },
    "connected clears recovery even when no duplicate capability report arrives");
  assert.deepEqual(manualFileTransferConnectionState(recovering.supported, "failed"), { supported: false, recovering: false },
    "terminal loss drops the stale capability and makes the retained file manually retryable");
});

test("session teardown marks only active file transfers cancelled for manual retry", () => {
  const progress: ManualFileProgress[] = [
    { requestId: 1, requester: "host", name: "active.txt", mimeType: "text/plain", size: 10, direction: "outgoing", status: "sending", transferredBytes: 4 },
    { requestId: 2, requester: "controller", name: "offer.txt", mimeType: "text/plain", size: 10, direction: "incoming", status: "offered", transferredBytes: 0 },
    { requestId: 3, requester: "host", name: "done.txt", mimeType: "text/plain", size: 10, direction: "outgoing", status: "completed", transferredBytes: 10 },
    { requestId: 4, requester: "host", name: "failed.txt", mimeType: "text/plain", size: 10, direction: "outgoing", status: "failed", transferredBytes: 2 },
  ];

  assert.deepEqual(cancelActiveManualFileProgress(progress).map(item => item.status), ["cancelled", "cancelled", "completed", "failed"]);
});
