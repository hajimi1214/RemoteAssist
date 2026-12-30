export const MANUAL_FILE_RECOVERY_STORAGE_KEY = "remoteassist.manualFileTransferRecovery";
export const MANUAL_FILE_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MANUAL_FILE_RECOVERY_CLEARED_EVENT = "remoteassist:manual-file-recovery-cleared";

export type ManualFileRecoverySnapshot = {
  pendingCount: number;
  totalBytes: number;
  capturedAt: number;
};

const MAX_RECOVERY_PENDING_COUNT = 8;
const MAX_RECOVERY_TOTAL_BYTES = 8 * 32 * 1024 * 1024;

export function createManualFileRecoverySnapshot(
  pendingCount: number,
  totalBytes: number,
  capturedAt = Date.now(),
): ManualFileRecoverySnapshot | null {
  if (!Number.isSafeInteger(pendingCount) || pendingCount < 1 || pendingCount > MAX_RECOVERY_PENDING_COUNT ||
      !Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_RECOVERY_TOTAL_BYTES ||
      !Number.isSafeInteger(capturedAt) || capturedAt < 0) return null;
  return { pendingCount, totalBytes, capturedAt };
}

export function serializeManualFileRecovery(snapshot: ManualFileRecoverySnapshot | null): string | null {
  if (!snapshot) return null;
  const valid = createManualFileRecoverySnapshot(snapshot.pendingCount, snapshot.totalBytes, snapshot.capturedAt);
  return valid ? JSON.stringify(valid) : null;
}

export function clearManualFileRecovery(storage: Pick<Storage, "removeItem"> | null, eventTarget?: Pick<Window, "dispatchEvent">): boolean {
  if (!storage) return true;
  try {
    storage.removeItem(MANUAL_FILE_RECOVERY_STORAGE_KEY);
    eventTarget?.dispatchEvent(new Event(MANUAL_FILE_RECOVERY_CLEARED_EVENT));
    return true;
  } catch {
    return false;
  }
}

export function parseManualFileRecovery(value: string | null): ManualFileRecoverySnapshot | null {
  if (!value || value.length > 512) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    return createManualFileRecoverySnapshot(record.pendingCount as number, record.totalBytes as number, record.capturedAt as number);
  } catch {
    return null;
  }
}

type ManualFileRecoveryStorage = Pick<Storage, "getItem"> & Partial<Pick<Storage, "removeItem">>;

export function readManualFileRecovery(storage: ManualFileRecoveryStorage | null, now = Date.now()): ManualFileRecoverySnapshot | null {
  try {
    const raw = storage?.getItem(MANUAL_FILE_RECOVERY_STORAGE_KEY) ?? null;
    const snapshot = parseManualFileRecovery(raw);
    if (!snapshot || !Number.isSafeInteger(now) || now < snapshot.capturedAt || now - snapshot.capturedAt > MANUAL_FILE_RECOVERY_MAX_AGE_MS) {
      if (raw !== null) {
        try { storage?.removeItem?.(MANUAL_FILE_RECOVERY_STORAGE_KEY); } catch {}
      }
      return null;
    }
    return snapshot;
  } catch {
    return null;
  }
}
