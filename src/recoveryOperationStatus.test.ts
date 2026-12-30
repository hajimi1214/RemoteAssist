import assert from "node:assert/strict";
import test from "node:test";
import { MANUAL_RECOVERY_SAFETY_COPY, recoveryOperationLiveRegion } from "./recoveryOperationStatus.ts";

test("progress, completion, and cancellation use polite atomic status", () => {
  for (const phase of ["pending", "complete", "cancelled"] as const) {
    assert.deepEqual(recoveryOperationLiveRegion(phase), {
      role: "status",
      "aria-live": "polite",
      "aria-atomic": true,
    });
  }
});

test("recoverable operation failures are announced as atomic alerts", () => {
  assert.deepEqual(recoveryOperationLiveRegion("retryable"), {
    role: "alert",
    "aria-live": "assertive",
    "aria-atomic": true,
  });
});

test("manual recovery uses one fixed privacy-safe safety copy", () => {
  assert.equal(
    MANUAL_RECOVERY_SAFETY_COPY,
    "所有恢复动作都要你手动触发；不会自动导航、连接、播放或重发。提示与恢复摘要不包含操控码、服务地址、设备标识、文件名或文件内容。",
  );
});
