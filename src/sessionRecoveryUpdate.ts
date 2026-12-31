export function applySessionScopedRecoveryUpdate<T>(
  current: T | null,
  next: T,
  currentSessionKey: string | undefined,
  sourceSessionKey: string | undefined,
  sessionEnded: boolean,
): T | null {
  if (sourceSessionKey !== undefined) {
    return currentSessionKey === sourceSessionKey ? next : current;
  }
  if (currentSessionKey !== undefined || sessionEnded) return current;
  return next;
}
