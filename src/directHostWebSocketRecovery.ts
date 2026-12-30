export const DIRECT_HOST_SIGNALING_RECOVERY_MS = 5_000;

type ResumeSocket = Pick<WebSocket, "onopen" | "onerror" | "onclose" | "onmessage" | "readyState" | "send" | "close">;

export class RetryableSignalingResumeError extends Error {
  constructor(message = "direct_host_resume_retryable") {
    super(message);
    this.name = "RetryableSignalingResumeError";
  }
}

function waitForRetryDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("direct_host_resume_stale"));
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new Error("direct_host_resume_stale"));
    const timer = setTimeout(() => finish(), delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export async function retrySignalingResume<T>(
  deadlineAt: number,
  attempt: (timeoutMs: number) => Promise<T>,
  retryDelayMs = 100,
  maxAttemptMs = 1_000,
  shouldContinue: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<T> {
  const effectiveMaxAttemptMs = Number.isFinite(maxAttemptMs) && maxAttemptMs > 0 ? maxAttemptMs : 1;
  const effectiveRetryDelayMs = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 0;
  if (!Number.isFinite(deadlineAt)) throw new Error("direct_host_resume_timeout");
  for (;;) {
    if (!shouldContinue() || signal?.aborted) throw new Error("direct_host_resume_stale");
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error("direct_host_resume_timeout");
    try {
      const result = await attempt(Math.min(remaining, effectiveMaxAttemptMs));
      if (!shouldContinue() || signal?.aborted) throw new Error("direct_host_resume_stale");
      if (deadlineAt - Date.now() <= 0) throw new Error("direct_host_resume_timeout");
      return result;
    } catch (error) {
      if (!(error instanceof RetryableSignalingResumeError)) throw error;
      const nextRemaining = deadlineAt - Date.now();
      if (nextRemaining <= 0) throw new Error("direct_host_resume_timeout");
      if (!shouldContinue() || signal?.aborted) throw new Error("direct_host_resume_stale");
      await waitForRetryDelay(Math.min(effectiveRetryDelayMs, nextRemaining), signal);
    }
  }
}

export function waitForDirectHostResume(
  socket: ResumeSocket,
  sessionId: string,
  hostToken: string,
  timeoutMs: number,
  onResumed?: (peerConnected: boolean) => boolean,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let opened = (socket as WebSocket).readyState === WebSocket.OPEN;
    let resumeSent = false;
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0;
    const timer = setTimeout(() => finish(
      opened
        ? new Error("direct_host_resume_attempt_timeout")
        : new RetryableSignalingResumeError("direct_host_resume_attempt_timeout"),
    ), effectiveTimeoutMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (socket.onopen === onOpen) socket.onopen = null;
      if (socket.onerror === onError) socket.onerror = null;
      if (socket.onclose === onClose) socket.onclose = null;
      if (socket.onmessage === onMessage) socket.onmessage = null;
      if (error && (socket as WebSocket).readyState !== WebSocket.CLOSED) {
        try { socket.close(); } catch { /* The connection may already be closing. */ }
      }
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new Error("direct_host_resume_stale"));
    const onOpen = () => {
      if (settled || resumeSent) return;
      opened = true;
      resumeSent = true;
      try {
        socket.send(JSON.stringify({ type: "resume", token: hostToken }));
      } catch {
        finish(new RetryableSignalingResumeError());
      }
    };
    // Browser WebSocket hides the HTTP status for 409/503 upgrades. Those
    // failures never open the socket, so retry them only within the fixed lease.
    const onError = () => finish(new RetryableSignalingResumeError());
    const onClose = (event: CloseEvent) => {
      if (event.code === 1008 || event.code === 1001) {
        finish(new Error(event.code === 1008 ? "direct_host_resume_rejected" : "direct_host_resume_service_unavailable"));
        return;
      }
      finish(new RetryableSignalingResumeError());
    };
    const onMessage = (event: MessageEvent) => {
      let message: { sessionId?: unknown; type?: unknown; resumed?: unknown; peerConnected?: unknown };
      try {
        message = JSON.parse(event.data) as { sessionId?: unknown; type?: unknown; resumed?: unknown; peerConnected?: unknown };
      } catch {
        finish(new Error("invalid_direct_host_resume_message"));
        return;
      }
      if (message.sessionId !== sessionId) return;
      if (message.type === "ready" && message.resumed === true) {
        const peerConnected = message.peerConnected === true;
        if (onResumed) {
          try {
            if (!onResumed(peerConnected)) {
              finish(new Error("direct_host_resume_stale"));
              return;
            }
          } catch {
            finish(new Error("direct_host_resume_stale"));
            return;
          }
        }
        finish();
        return;
      }
      if (["disconnect", "expired", "rejected", "error"].includes(String(message.type))) {
        finish(new Error("direct_host_resume_rejected"));
      }
    };

    socket.onopen = onOpen;
    socket.onerror = onError;
    socket.onclose = onClose;
    socket.onmessage = onMessage;
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (opened) onOpen();
  });
}
