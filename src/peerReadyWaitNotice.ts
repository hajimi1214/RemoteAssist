export const PEER_READY_WAIT_NOTICE_DELAY_MS = 7_000;

export function peerReadyWaitAttemptKey(
  sessionId: string | null | undefined,
  connectionGeneration: number,
  statusEpoch: number,
): string | null {
  return sessionId ? `${connectionGeneration}:${statusEpoch}:${sessionId}` : null;
}

export function shouldShowPeerReadyWaitNotice({
  status,
  sessionId,
  attemptKey,
  expiredAttemptKey,
}: {
  status: string;
  sessionId: string | null | undefined;
  attemptKey: string | null;
  expiredAttemptKey: string | null;
}): boolean {
  return status === "Waiting for device" && !!sessionId && attemptKey !== null &&
    expiredAttemptKey === attemptKey;
}
