import type { IceServer } from "./signaling.ts";
import { connectionRouteDetails } from "./connectionQuality.ts";

export type TurnRelayCheckStatus =
  | "passed"
  | "turn_not_configured"
  | "allocation_failed"
  | "relay_connectivity_failed"
  | "timeout"
  | "cancelled"
  | "unsupported";

export type TurnRelayCheckResult = {
  status: TurnRelayCheckStatus;
  relayProtocol?: "udp" | "tcp" | "tls";
};

export type TurnRelayCheckOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  createPeerConnection?: (configuration: RTCConfiguration) => RTCPeerConnection;
};

export const TURN_RELAY_CHECK_TIMEOUT_MS = 12_000;
const MAX_TURN_RELAY_CHECK_TIMEOUT_MS = 15_000;
const probeMessage = "REMOTEASSIST_TURN_PROBE_V1";
const probeReply = "REMOTEASSIST_TURN_ACK_V1";

class CheckAborted extends Error {}

function turnOnlyServers(servers: IceServer[]): IceServer[] {
  return servers.flatMap(server => {
    if (!server) return [];
    const rawUrls = Array.isArray(server.urls)
      ? server.urls
      : typeof (server as unknown as {urls?: unknown}).urls === "string"
        ? [(server as unknown as {urls: string}).urls]
        : [];
    const urls = [...new Set(rawUrls
      .filter((url): url is string => typeof url === "string")
      .map(url => url.trim())
      .filter(url => /^(?:turns?):/i.test(url)))];
    return urls.length ? [{ ...server, urls }] : [];
  });
}

function hasAllocatedRelayCandidate(peer: RTCPeerConnection): Promise<boolean> {
  return peer.getStats().then(stats => {
    let found = false;
    stats.forEach(report => {
      if (report.type === "local-candidate" && (report as RTCStats & { candidateType?: string }).candidateType === "relay") found = true;
    });
    return found;
  });
}

function waitForGathering(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      peer.removeEventListener("icegatheringstatechange", check);
      signal.removeEventListener("abort", abort);
    };
    const check = () => {
      if (peer.iceGatheringState !== "complete") return;
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(new CheckAborted());
    };
    peer.addEventListener("icegatheringstatechange", check);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else check();
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(new CheckAborted());
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

function ensureActive(signal: AbortSignal): void {
  if (signal.aborted) throw new CheckAborted();
}

async function waitForRelayPair(
  peers: [RTCPeerConnection, RTCPeerConnection],
  signal: AbortSignal,
): Promise<{ connected: boolean; relayProtocol?: TurnRelayCheckResult["relayProtocol"] }> {
  while (true) {
    ensureActive(signal);
    const details = await Promise.all(peers.map(async peer => connectionRouteDetails(await peer.getStats())));
    ensureActive(signal);
    const bothRelay = details.every(detail =>
      detail.route === "TURN Relay" &&
      detail.localCandidateType === "relay" &&
      detail.remoteCandidateType === "relay",
    );
    if (bothRelay) return { connected: true, relayProtocol: details[0].relayProtocol ?? details[1].relayProtocol };
    if (details.some(detail => detail.route === "P2P" ||
      (detail.localCandidateType != null && detail.remoteCandidateType != null))) {
      return { connected: false };
    }
    await delay(200, signal);
  }
}

async function performCheck(
  servers: IceServer[],
  signal: AbortSignal,
  createPeerConnection: (configuration: RTCConfiguration) => RTCPeerConnection,
  resources: { peers: RTCPeerConnection[]; channels: RTCDataChannel[] },
  setPhase: (phase: "allocation" | "connectivity") => void,
): Promise<TurnRelayCheckResult> {
  const configuration: RTCConfiguration = { iceServers: servers, iceTransportPolicy: "relay", bundlePolicy: "max-bundle" };
  const sender = createPeerConnection(configuration);
  resources.peers.push(sender);
  const receiver = createPeerConnection(configuration);
  resources.peers.push(receiver);
  const peers: [RTCPeerConnection, RTCPeerConnection] = [sender, receiver];
  const channel = sender.createDataChannel("turn-connectivity-check");
  resources.channels.push(channel);
  let resolveProbe!: (received: boolean) => void;
  let probeSettled = false;
  const probe = new Promise<boolean>(resolve => { resolveProbe = resolve; });
  const settleProbe = (received: boolean) => {
    if (probeSettled) return;
    probeSettled = true;
    resolveProbe(received);
  };

  channel.onerror = () => settleProbe(false);
  channel.onopen = () => {
    try { channel.send(probeMessage); } catch { settleProbe(false); }
  };
  channel.onmessage = event => {
    if (event.data !== probeReply || probeSettled) return;
    settleProbe(true);
  };
  receiver.ondatachannel = event => {
    const replyChannel = event.channel;
    resources.channels.push(replyChannel);
    replyChannel.onmessage = message => {
      if (message.data === probeMessage && replyChannel.readyState === "open") {
        try { replyChannel.send(probeReply); } catch { settleProbe(false); }
      }
    };
    replyChannel.onerror = () => settleProbe(false);
  };

  ensureActive(signal);
  const offer = await sender.createOffer();
  ensureActive(signal);
  await sender.setLocalDescription(offer);
  await waitForGathering(sender, signal);
  ensureActive(signal);
  if (!(await hasAllocatedRelayCandidate(sender))) return { status: "allocation_failed" };

  await receiver.setRemoteDescription(sender.localDescription!);
  ensureActive(signal);
  const answer = await receiver.createAnswer();
  ensureActive(signal);
  await receiver.setLocalDescription(answer);
  await waitForGathering(receiver, signal);
  ensureActive(signal);
  if (!(await hasAllocatedRelayCandidate(receiver))) return { status: "allocation_failed" };

  setPhase("connectivity");
  await sender.setRemoteDescription(receiver.localDescription!);
  if (!(await probe)) return { status: "relay_connectivity_failed" };
  const relayPair = await waitForRelayPair(peers, signal);
  if (!relayPair.connected) return { status: "relay_connectivity_failed" };
  return { status: "passed", ...(relayPair.relayProtocol ? { relayProtocol: relayPair.relayProtocol } : {}) };
}

/** Performs an explicit, local relay-only ICE/data-channel check without a RemoteAssist session. */
export async function testTurnRelay(
  iceServers: IceServer[],
  options: TurnRelayCheckOptions = {},
): Promise<TurnRelayCheckResult> {
  const turnServers = turnOnlyServers(iceServers);
  if (!turnServers.length) return { status: "turn_not_configured" };

  const createPeerConnection = options.createPeerConnection ?? (configuration => new RTCPeerConnection(configuration));
  if (!options.createPeerConnection && typeof RTCPeerConnection === "undefined") return { status: "unsupported" };
  if (options.signal?.aborted) return { status: "cancelled" };

  const requestedTimeoutMs = options.timeoutMs ?? TURN_RELAY_CHECK_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(requestedTimeoutMs)
    ? Math.min(MAX_TURN_RELAY_CHECK_TIMEOUT_MS, Math.max(1, requestedTimeoutMs))
    : TURN_RELAY_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  const peers: RTCPeerConnection[] = [];
  const channels: RTCDataChannel[] = [];
  let timedOut = false;
  let cancelled = false;
  let phase: "allocation" | "connectivity" = "allocation";
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new CheckAborted()), { once: true });
  });
  try {
    if (options.signal) {
      onExternalAbort = () => {
        cancelled = true;
        controller.abort();
      };
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
      if (options.signal.aborted) onExternalAbort();
    }
    timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const work = performCheck(turnServers, controller.signal, createPeerConnection, { peers, channels }, nextPhase => { phase = nextPhase; });
    return await Promise.race([work, aborted]);
  } catch {
    if (cancelled) return { status: "cancelled" };
    if (timedOut) return { status: "timeout" };
    return { status: phase === "allocation" ? "allocation_failed" : "relay_connectivity_failed" };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (onExternalAbort) options.signal?.removeEventListener("abort", onExternalAbort);
    if (!controller.signal.aborted) controller.abort();
    for (const channel of channels) {
      try { channel.close(); } catch { /* Continue closing remaining channels. */ }
    }
    for (const peer of peers) {
      try {
        peer.ondatachannel = null;
        peer.close();
      } catch { /* Closing one peer must not prevent closing the other. */ }
    }
  }
}
