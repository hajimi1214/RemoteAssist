export interface DirectHostCleanupSession {
  pending: { id: string; hostToken: string };
  requestId: string;
  socket: Pick<WebSocket, "onclose" | "onerror" | "onmessage" | "close" | "readyState" | "send">;
  peer?: { close: () => void };
  capture?: { stop: () => void };
  sharedCaptures?: Map<string, { stop: () => void }>;
  authorization?: Promise<unknown>;
  captureStart?: Promise<{ stop: () => void }>;
  cleanup?: Promise<void>;
  cancelReady?: () => void;
  stopped: boolean;
}

export interface DirectHostCleanupDependencies {
  markStopping: () => void;
  clearNativeCapture: (requestId: string) => Promise<void>;
  disconnectSession: (sessionId: string, hostToken: string) => Promise<void>;
  onCleanupPending: (requestId: string, cleanup: Promise<void>) => void;
  onCleanupSucceeded: () => void;
  onCleanupFailed: (error: unknown) => void;
  onSessionDetached: () => void;
}

export function markDirectHostInactive<T extends { active: boolean; name: string }>(state: T): T {
  return { ...state, active: false, name: "" };
}

export function stopDirectHostSession(
  session: DirectHostCleanupSession | undefined,
  dependencies: DirectHostCleanupDependencies,
): Promise<void> {
  if (!session) return Promise.resolve();
  if (session.stopped) return session.cleanup ?? Promise.resolve();

  session.stopped = true;
  dependencies.markStopping();
  session.cancelReady?.();
  session.cancelReady = undefined;
  session.peer?.close();
  session.capture?.stop();
  for (const capture of session.sharedCaptures?.values() ?? []) capture.stop();
  session.sharedCaptures?.clear();
  if (session.socket.readyState === WebSocket.OPEN) {
    try {
      session.socket.send(JSON.stringify({ type: "disconnect", sessionId: session.pending.id, sessionToken: session.pending.hostToken, ts: Date.now() }));
    } catch { /* Native cleanup and the HTTP disconnect must still proceed. */ }
  }
  session.socket.onclose = null;
  session.socket.onerror = null;
  session.socket.onmessage = null;
  session.socket.close();

  let firstClear: Promise<void>;
  try {
    firstClear = dependencies.clearNativeCapture(session.requestId);
  } catch (error) {
    firstClear = Promise.reject(error);
  }
  const cleanup = (async () => {
    await firstClear.catch(() => undefined);
    await session.authorization?.catch(() => undefined);
    if (session.captureStart) {
      try {
        (await session.captureStart).stop();
      } catch {
        // Startup failure already stops its partially created resources.
      }
    }
    await dependencies.clearNativeCapture(session.requestId);
    dependencies.onCleanupSucceeded();
  })().catch(error => {
    dependencies.onCleanupFailed(error);
    throw error;
  });

  session.cleanup = cleanup;
  dependencies.onCleanupPending(session.requestId, cleanup);
  void dependencies.disconnectSession(session.pending.id, session.pending.hostToken).catch(() => undefined);
  dependencies.onSessionDetached();
  return cleanup;
}
