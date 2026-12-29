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
