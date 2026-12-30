export type RecoveryCenterFileSummary = {
  pendingCount: number;
  totalBytes: number;
  persisted: boolean;
  resendWaiting: boolean;
};

const recoveryFields = ["pendingCount", "persisted", "resendWaiting", "totalBytes"] as const;
const MAX_PENDING_COUNT = 8;
const MAX_TOTAL_BYTES = 8 * 32 * 1024 * 1024;

export function normalizeRecoveryCenterFileSummary(value: unknown): RecoveryCenterFileSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== recoveryFields.length || keys.some((key, index) => key !== recoveryFields[index])) return null;
  if (!Number.isSafeInteger(record.pendingCount) || (record.pendingCount as number) < 0 || (record.pendingCount as number) > MAX_PENDING_COUNT ||
      !Number.isSafeInteger(record.totalBytes) || (record.totalBytes as number) < 0 || (record.totalBytes as number) > MAX_TOTAL_BYTES ||
      typeof record.persisted !== "boolean" || typeof record.resendWaiting !== "boolean") return null;
  return {
    pendingCount: record.pendingCount as number,
    totalBytes: record.totalBytes as number,
    persisted: record.persisted as boolean,
    resendWaiting: record.resendWaiting as boolean,
  };
}

export function shouldClearRecoveryOnSessionEnd(previousSessionId: string | null, currentSessionId: string | null): boolean {
  return previousSessionId !== null && currentSessionId === null;
}
