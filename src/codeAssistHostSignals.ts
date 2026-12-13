import type { HostPeer, SignalMessage } from "./webrtc.ts";

export type CodeAssistHostSignalEndReason = "invalid" | "suspended" | "disconnect" | "rejected" | "expired";

type SignalPeer = Pick<HostPeer, "handleSignal">;

/** Dispatch one-time-code host signaling without exposing untrusted payloads to cleanup callbacks. */
export function dispatchCodeAssistHostMessage(
  data: unknown,
  sessionId: string,
  peer: SignalPeer | undefined,
  onActivate: () => void,
  onEnd: (reason: CodeAssistHostSignalEndReason) => void,
  onPeerAvailability?: (available: boolean) => void,
  onReady?: () => void,
): void {
  let message: unknown = data;
  if (typeof data === "string") {
    try {
      message = JSON.parse(data) as unknown;
    } catch {
      onEnd("invalid");
      return;
    }
  }

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    onEnd("invalid");
    return;
  }

  const candidate = message as Record<string, unknown>;
  if (candidate.sessionId !== sessionId) return;
  if (typeof candidate.type !== "string") {
    onEnd("invalid");
    return;
  }

  if (candidate.type === "ready" || candidate.type === "peer_ready") {
    onPeerAvailability?.(candidate.peerConnected === true);
    if (candidate.type === "ready") onReady?.();
    if (candidate.type === "peer_ready" && peer) void peer.handleSignal(candidate as unknown as SignalMessage);
    return;
  }

  if (candidate.type === "ping") {
    if (!peer) onActivate();
    return;
  }
  if (candidate.type === "peer_suspended" || candidate.type === "peer_resumed") {
    if (peer) void peer.handleSignal(candidate as unknown as SignalMessage);
    else onEnd("suspended");
    return;
  }
  if (candidate.type === "disconnect" || candidate.type === "expired" || candidate.type === "rejected") {
    onEnd(candidate.type);
    return;
  }
  if (["offer", "answer", "ice"].includes(candidate.type)) {
    if (peer) void peer.handleSignal(candidate as unknown as SignalMessage);
  }
}
