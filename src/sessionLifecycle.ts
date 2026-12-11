export type RetryableCleanup = {
  cleanupRetry?: Promise<void>;
};

export type DirectHostSignalFailure = "close" | "error" | "signal" | "authentication_rejected";
export const DIRECT_HOST_AUTHENTICATION_REJECTED = "device_authentication_rejected";

export interface DirectHostReadyWait {
  ready: Promise<{ peerConnected: boolean }>;
  cancel: (error: Error) => void;
}

export type DirectHostPeerState = "ready" | "peer_ready" | "peer_suspended" | "peer_resumed";

export function waitForDirectHostReady(
  socket: WebSocket,
  sessionId: string,
  hostToken: string,
  isCurrent: () => boolean,
  onFailureAfterReady: (reason: DirectHostSignalFailure) => void,
  timeoutMs = 12_000,
  onPeerAvailability?: (available: boolean, eventType: DirectHostPeerState) => void,
): DirectHostReadyWait {
  let state: "waiting" | "ready" | "failed" | "cancelled" = "waiting";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveReady!: (value: { peerConnected: boolean }) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<{ peerConnected: boolean }>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const failBeforeReady = (error: Error) => {
    if (state !== "waiting") return;
    state = "failed";
    clearTimer();
    rejectReady(error);
  };
  const failAfterReady = (reason: DirectHostSignalFailure) => {
    if (state !== "ready" || !isCurrent()) return;
    state = "failed";
    onFailureAfterReady(reason);
  };
  const onSocketFailure = (reason: "close" | "error") => {
    if (state === "waiting") {
      failBeforeReady(new Error(reason === "close" ? "device_disconnected" : "device_communication_failed"));
    } else {
      failAfterReady(reason);
    }
  };

  timer = setTimeout(() => failBeforeReady(new Error("device_handshake_timeout")), timeoutMs);
  socket.onopen = () => {
    if (state !== "waiting" || !isCurrent()) return;
    try {
      socket.send(JSON.stringify({ type: "authenticate", token: hostToken }));
    } catch {
      failBeforeReady(new Error("device_communication_failed"));
    }
  };
  socket.onerror = () => onSocketFailure("error");
  socket.onclose = event => {
    if (event.code !== 1008) {
      onSocketFailure("close");
      return;
    }
    if (state === "waiting") failBeforeReady(new Error(DIRECT_HOST_AUTHENTICATION_REJECTED));
    else failAfterReady("authentication_rejected");
  };
  socket.onmessage = event => {
    let message: { sessionId?: unknown; type?: unknown; peerConnected?: unknown };
    try {
      message = JSON.parse(event.data) as { sessionId?: unknown; type?: unknown; peerConnected?: unknown };
    } catch {
      if (state === "waiting") failBeforeReady(new Error("invalid_device_message"));
      else failAfterReady("signal");
      return;
    }
    if (message.sessionId !== sessionId || typeof message.type !== "string") return;
    if (message.type === "ready" && state === "waiting") {
      state = "ready";
      clearTimer();
      const peerConnected = message.peerConnected === true;
      onPeerAvailability?.(peerConnected, "ready");
      resolveReady({ peerConnected });
      return;
    }
    if (state === "ready" && ["peer_ready", "peer_suspended", "peer_resumed"].includes(message.type)) {
      const eventType = message.type as DirectHostPeerState;
      const available = eventType === "peer_ready"
        ? message.peerConnected === true
        : eventType === "peer_resumed";
      onPeerAvailability?.(available, eventType);
      return;
    }
    if (["disconnect", "expired", "rejected"].includes(message.type)) {
      if (state === "waiting") failBeforeReady(new Error("device_disconnected"));
      else failAfterReady("signal");
    }
  };

  return {
    ready,
    cancel: error => {
      if (state !== "waiting" && state !== "ready") return;
      const wasWaiting = state === "waiting";
      state = "cancelled";
      clearTimer();
      if (wasWaiting) rejectReady(error);
    },
  };
}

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
