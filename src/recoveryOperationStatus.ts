export type RecoveryOperationPhase = "pending" | "complete" | "cancelled" | "retryable";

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
