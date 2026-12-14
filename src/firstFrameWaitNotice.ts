export const FIRST_FRAME_WAIT_NOTICE_DELAY_MS = 8_000;

export function firstFrameWaitAttemptKey(
  sessionId: string | null | undefined,
  connectionGeneration: number,
  statusEpoch: number,
): string | null {
  return sessionId ? `${connectionGeneration}:${statusEpoch}:${sessionId}` : null;
}

export function shouldShowFirstFrameWaitNotice({
  status,
  sessionId,
  frameReady,
  attemptKey,
  expiredAttemptKey,
}: {
  status: string;
  sessionId: string | null | undefined;
  frameReady: boolean;
  attemptKey: string | null;
  expiredAttemptKey: string | null;
}): boolean {
  return status === "connected" && !!sessionId && !frameReady && attemptKey !== null &&
    expiredAttemptKey === attemptKey;
}
