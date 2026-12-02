export type RetryableCleanup = {
  cleanupRetry?: Promise<void>;
};

export function finishCurrentSession<T>(
  current: T | null,
  completed: T,
  finish: () => void,
): boolean {
  if (current !== completed) return false;
  finish();
  return true;
}

export function runIfCurrentGeneration(
  currentGeneration: number,
  callbackGeneration: number,
  callback: () => void,
): boolean {
  if (currentGeneration !== callbackGeneration) return false;
  callback();
  return true;
}

export function canStartCodeAssistSession(
  supported: boolean,
  hasRunningSession: boolean,
  isStarting: boolean,
  switchRequested: boolean,
  hasPendingCleanup: boolean,
): boolean {
  return supported && !hasRunningSession && !isStarting && !switchRequested && !hasPendingCleanup;
}

export function canClearCodeAssistSwitchRequest(
  serverSwitchStopInFlight: boolean,
  hasPendingCleanup: boolean,
): boolean {
  return !serverSwitchStopInFlight && !hasPendingCleanup;
}

export function retryAfterCleanupFailure(
  session: RetryableCleanup,
  cleanup: Promise<void>,
  retryCleanup: () => Promise<void>,
  onRecovered: () => void,
): Promise<void> {
  if (session.cleanupRetry) return session.cleanupRetry;

  const retry = cleanup.catch(async () => {
    await retryCleanup();
    onRecovered();
  });
  session.cleanupRetry = retry;

  const clearRetry = () => {
    if (session.cleanupRetry === retry) session.cleanupRetry = undefined;
  };
  void retry.then(clearRetry, clearRetry);

  return retry;
}
