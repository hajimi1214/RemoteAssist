export type RecoveryOperationPhase = "pending" | "complete" | "cancelled" | "retryable";

export const MANUAL_RECOVERY_SAFETY_COPY = "所有恢复动作都要你手动触发；不会自动导航、连接、播放或重发。提示与恢复摘要不包含操控码、服务地址、设备标识、文件名或文件内容。";

export function recoveryOperationLiveRegion(phase: RecoveryOperationPhase) {
  if (phase === "retryable") {
    return {
      role: "alert" as const,
      "aria-live": "assertive" as const,
      "aria-atomic": true,
    };
  }

  return {
    role: "status" as const,
    "aria-live": "polite" as const,
    "aria-atomic": true,
  };
}
