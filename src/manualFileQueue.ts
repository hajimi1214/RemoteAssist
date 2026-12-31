import type { ManualFileProgress } from "./manualFileTransfer.ts";

export type ManualQueueAppendResult<T> = {
  entries: T[];
  acceptedCount: number;
  rejectedCount: number;
};

export function appendManualQueueEntries<T>(
  currentEntries: readonly T[],
  incomingEntries: readonly T[],
  maximumEntries: number,
): ManualQueueAppendResult<T> {
  const availableCount = Math.max(0, maximumEntries - currentEntries.length);
  const acceptedEntries = incomingEntries.slice(0, availableCount);
  return {
    entries: [...currentEntries, ...acceptedEntries],
    acceptedCount: acceptedEntries.length,
    rejectedCount: incomingEntries.length - acceptedEntries.length,
  };
}

export function shouldReturnManualFileToRetryQueue(
  supported: boolean,
  recovering: boolean,
  activeRequestId: number | undefined,
): boolean {
  return !supported && !recovering && activeRequestId !== undefined;
}

export function shouldDiscardManualFileSelectionOnSessionChange(
  previousSessionKey: string | undefined,
  currentSessionKey: string | undefined,
): boolean {
  return previousSessionKey !== currentSessionKey;
}

export function manualFileTransferConnectionState(
  supported: boolean,
  status: string,
): { supported: boolean; recovering: boolean } {
  if (status === "recovering") return { supported, recovering: true };
  if (status === "connected") return { supported, recovering: false };
  return { supported: false, recovering: false };
}

export function cancelActiveManualFileProgress(progress: readonly ManualFileProgress[]): ManualFileProgress[] {
  return progress.map(item => item.status === "offered" || item.status === "accepted" || item.status === "sending"
    ? { ...item, status: "cancelled" }
    : { ...item });
}
