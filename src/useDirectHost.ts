import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthResult, Device, DirectPending, SignalingClient } from "./signaling";
import type { HostPeer, PeerCallbacks } from "./webrtc";
import { CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS } from "./clipboardTransfer";
import type { ClipboardTextDecision, ClipboardTextProposal } from "./clipboardTransfer";
import type { ManualFileOffer, ManualFileProgress, ManualReceivedFile } from "./manualFileTransfer";
import type { ManualFileRole } from "./manualFileTransfer";
import { cancelActiveManualFileProgress, manualFileTransferConnectionState } from "./manualFileQueue";
import { clipboardTextSupportAfterConnection } from "./clipboardSync";
import type { HostDisplayPickerList, HostDisplayPickerSelection } from "./HostDisplayPicker";
import type { HostSharedDisplaySlot } from "./hostDisplayPickerModel.ts";
import { normalizeHostSharedDisplayIdentity, normalizeHostSharedDisplaySlot } from "./hostDisplayPickerModel.ts";
import { switchHostDisplay } from "./hostDisplaySwitch";
import type { HostDisplayCapture } from "./hostDisplaySwitch";
import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload";
import type { IceServerPreload, PreloadedIceConfiguration } from "./iceServerPreload";
import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming";
import type { SignalMessage } from "./webrtc";
import { InputEventGate } from "./inputEvents";
import type { startNativeStream } from "./nativeCapture";
import type { CaptureTimingSummary } from "./captureTiming";
import type { VideoTelemetry } from "./videoTelemetry";
import { nativeDesktop } from "./platform";
import { DIRECT_HOST_AUTHENTICATION_REJECTED, waitForDirectHostReady } from "./sessionLifecycle";
import { markDirectHostInactive, stopDirectHostSession } from "./directHostCleanup";
import { directHostCleanupRetries } from "./directHostCleanupRetry";
import { nextDirectHostPollDelay } from "./directHostPolling";
import { DIRECT_HOST_SIGNALING_RECOVERY_MS, retrySignalingResume, waitForDirectHostResume } from "./directHostWebSocketRecovery";
import { registerHostVoicePeer, unregisterHostVoicePeer } from "./HostVoiceShare";

type RunningSession = {
  pending: DirectPending;
  requestId: string;
  socket: WebSocket;
  peer?: HostPeer;
  capture?: HostDisplayCapture;
  sharedCaptures?: Map<string, HostDisplayCapture>;
  captureTiming?: CaptureTimingSummary;
  authorization?: Promise<{ controllerToken: string; expiresAt: string }>;
  iceServerPreload?: IceServerPreload<PreloadedIceConfiguration>;
  captureStart?: ReturnType<typeof startNativeStream>;
  cleanup?: Promise<void>;
  cancelReady?: () => void;
  gate?: InputEventGate;
  hostInputPaused?: boolean;
  peerSignalingAvailable?: boolean;
  recoveryDeadline?: number;
  recoveryAttempted?: boolean;
  recoveryPromise?: Promise<void>;
  recoveryAbortController?: AbortController;
  recoverySocketAttached?: boolean;
  socketGeneration: number;
  stopped: boolean;
};

type ClipboardTextSender = {
  sendClipboardText: (text: string) => number | undefined;
  cancelClipboardTextRequest: (requestId: number) => unknown;
};

const CLIPBOARD_REQUEST_WAITING_STATUS = "文本已发送，等待对方处理。";
const CLIPBOARD_REQUEST_TIMEOUT_STATUS = "对方暂未确认复制或拒绝；请确认连接后再次点击“发送文本”重试。不会自动重发。";

function directHostInputStatusMessage(reason: "limited" | "rejected" | "paused"): string {
  if (reason === "paused") return "控制端输入暂时暂停，连接恢复后再继续；请勿重复操作。";
  if (reason === "limited") return "控制端输入频率较高，移动事件正在合并；稳定后会恢复。";
  return "部分控制输入未送达；请让控制端检查连接后手动重试。";
}

function clipboardStatusMessage(status: { delivered: boolean; decision?: ClipboardTextDecision }, recipient: string) {
  if (status.decision === "copied") return `${recipient}已确认文本复制到其本机剪贴板。`;
  if (status.decision === "declined") return `${recipient}拒绝了文本提案，未复制到剪贴板。`;
  if (status.decision === "copy_failed") return `${recipient}复制失败；请对方检查剪贴板权限后重试。`;
  if (status.decision === "superseded") return `该提案已被对方收到的新文本替代。`;
  if (status.decision === "expired") return `${recipient}未在 15 秒内处理文本；提案已过期，请手动重新发送。`;
  return status.delivered ? `文本已送达${recipient}，等待对方明确确认。` : `文本未能送达${recipient}；请确认连接后手动重试。`;
}

/** Account/device authorization happens independently inside the native accept command. */
export function useDirectHost(auth: AuthResult | null, device: Device | null, signaling: SignalingClient, enabled = true) {
  const initialCleanupIds = directHostCleanupRetries.getSnapshot();
  const hasInitialCleanup = initialCleanupIds.length > 0;
  const [state, setState] = useState({
    active: false,
    name: "",
    error: hasInitialCleanup ? "上次连接的屏幕清理仍未完成，请重试恢复访问。" : "",
  });
  const [recovering, setRecovering] = useState(false);
  const [telemetry, setTelemetry] = useState<VideoTelemetry | null>(null);
  const [clipboardProposal, setClipboardProposal] = useState<ClipboardTextProposal | null>(null);
  const [clipboardProposalNotice, setClipboardProposalNotice] = useState("");
  const [clipboardTextSupported, setClipboardTextSupported] = useState(false);
  const [clipboardResult, setClipboardResult] = useState("");
  const [fileTransferSupported, setFileTransferSupported] = useState(false);
  const [displayPickerSupported, setDisplayPickerSupported] = useState(false);
  const [displaySessionGeneration, setDisplaySessionGeneration] = useState(0);
  const displaySessionGenerationRef = useRef(0);
  const [fileOffer, setFileOffer] = useState<ManualFileOffer | null>(null);
  const [fileProgress, setFileProgress] = useState<ManualFileProgress[]>([]);
  const [fileResendRequest, setFileResendRequest] = useState<ManualFileOffer | null>(null);
  const [receivedFile, setReceivedFile] = useState<ManualReceivedFile | null>(null);
  const receivedFileRef = useRef<ManualReceivedFile | null>(null);
  const fileTransferSupportedRef = useRef(false);
  const displaySessionTokenRef = useRef<string | null>(null);
  const displaySessionRef = useRef<RunningSession | null>(null);
  const clipboardPeerRef = useRef<HostPeer | null>(null);
  const clipboardTextSupportedRef = useRef(false);
  const latestClipboardRequestIdRef = useRef<number | null>(null);
  const latestClipboardProposalIdRef = useRef<number | null>(null);
  const clipboardRequestTimerRef = useRef<number | undefined>(undefined);
  const latest = useRef(auth); latest.current = auth;
  const stopRef = useRef<() => Promise<void>>(async () => {});
  const activeRequestId = useRef<string | undefined>(initialCleanupIds[0]);
  const switchingRef = useRef(hasInitialCleanup);
  const nativeClearFailedRef = useRef(hasInitialCleanup);
  const nativeClearPendingRef = useRef(hasInitialCleanup);
  const pendingCleanupRef = useRef<Promise<void> | null>(null);
  const [paused, setPaused] = useState(hasInitialCleanup);
  const [hostInputPaused, setHostInputPaused] = useState(false);

  function clearClipboardRequestTimer() {
    window.clearTimeout(clipboardRequestTimerRef.current);
    clipboardRequestTimerRef.current = undefined;
  }

  function resetClipboardSendState() {
    clearClipboardRequestTimer();
    clipboardTextSupportedRef.current = false;
    latestClipboardRequestIdRef.current = null;
    setClipboardTextSupported(false);
    setClipboardResult("");
  }

  function sendClipboardText(text: string): number | undefined {
    if (!clipboardTextSupportedRef.current) return undefined;
    const peer = clipboardPeerRef.current as (HostPeer & ClipboardTextSender) | null;
    if (!peer) return undefined;
    const requestId = peer.sendClipboardText(text);
    if (requestId === undefined) {
      setClipboardResult("文本未能发送，请确认对端支持且连接正常后重试。");
      return undefined;
    }
    clearClipboardRequestTimer();
    latestClipboardRequestIdRef.current = requestId ?? null;
    setClipboardResult(CLIPBOARD_REQUEST_WAITING_STATUS);
    clipboardRequestTimerRef.current = window.setTimeout(() => {
      if (latestClipboardRequestIdRef.current !== requestId) return;
      clipboardRequestTimerRef.current = undefined;
      peer.cancelClipboardTextRequest(requestId);
      setClipboardResult(CLIPBOARD_REQUEST_TIMEOUT_STATUS);
    }, CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS);
    return requestId;
  }

  useEffect(() => {
    setState({
      active: false,
      name: "",
      error: directHostCleanupRetries.hasPending() ? "上次连接的屏幕清理仍未完成，请重试恢复访问。" : "",
    });
    setTelemetry(null);
    setClipboardProposal(null);
    setClipboardProposalNotice("");
    latestClipboardProposalIdRef.current = null;
    resetClipboardSendState();
    clearFileTransferState();
    if (!nativeDesktop || !enabled || !auth || !device || paused) return;
    switchingRef.current = false;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutivePollFailures = 0;
    let current: RunningSession | undefined;
    const live = (session: RunningSession) => !disposed && !session.stopped && current === session;
    const stop = async (session: RunningSession | undefined = current): Promise<void> => {
      if (session?.peer && clipboardPeerRef.current === session.peer) clipboardPeerRef.current = null;
      if (session && live(session)) {
        setRecovering(false);
        setClipboardProposal(null);
        setClipboardProposalNotice("");
        latestClipboardProposalIdRef.current = null;
        resetClipboardSendState();
        finishFileTransferState();
      }
      session?.iceServerPreload?.abort();
      if (session) session.iceServerPreload = undefined;
      session?.recoveryAbortController?.abort();
      if (session) session.recoveryAbortController = undefined;
      void session?.gate?.suspend().catch(() => undefined);
      if (session?.peer) unregisterHostVoicePeer(session.peer);
      return stopDirectHostSession(session, {
        markStopping: () => { nativeClearPendingRef.current = true; },
        clearNativeCapture: requestId => invoke<void>("clear_direct_capture", { requestId }),
        disconnectSession: (sessionId, hostToken) => signaling.disconnect(sessionId, hostToken).then(() => undefined),
        onCleanupPending: (requestId, cleanup) => {
          pendingCleanupRef.current = cleanup;
          void cleanup.then(() => {
            if (pendingCleanupRef.current === cleanup) pendingCleanupRef.current = null;
          }, () => undefined);
          directHostCleanupRetries.register(requestId, id => invoke<void>("clear_direct_capture", { requestId: id }), cleanup);
        },
        onCleanupSucceeded: () => {
          if (activeRequestId.current === session?.requestId) activeRequestId.current = undefined;
          if (displaySessionRef.current === session) displaySessionRef.current = null;
          if (!disposed) setHostInputPaused(false);
          nativeClearPendingRef.current = false;
          nativeClearFailedRef.current = false;
          if (!disposed) setState(previous => markDirectHostInactive(previous));
        },
        onCleanupFailed: () => {
          nativeClearFailedRef.current = true;
          nativeClearPendingRef.current = true;
          if (!disposed) {
            setPaused(true);
            setState(previous => ({ ...previous, error: "无法确认屏幕清理已完成。请重试恢复访问，清理完成前不会接受新连接。" }));
          }
        },
        onSessionDetached: () => {
          if (current === session) {
            current = undefined;
            setTelemetry(null);
            setClipboardProposal(null);
            setClipboardProposalNotice("");
            latestClipboardProposalIdRef.current = null;
            resetClipboardSendState();
          }
        },
      });
    };
    stopRef.current = () => stop();
    const stopInBackground = (session?: RunningSession) => { void stop(session).catch(() => undefined); };
    const fail = (session: RunningSession, message: string) => {
      if (live(session)) setState(previous => ({ ...previous, error: message }));
      stopInBackground(session);
    };
    const handleSocketMessage = (session: RunningSession, peer: HostPeer, event: MessageEvent) => {
      if (!live(session)) return;
      let message: SignalMessage;
      try { message = JSON.parse(event.data) as SignalMessage; } catch { stopInBackground(session); return; }
      if (message.sessionId !== session.pending.id) return;
      if (["disconnect", "expired", "rejected"].includes(message.type)) { stopInBackground(session); return; }
      void peer.handleSignal(message);
    };
    const bindSocket = (session: RunningSession, peer: HostPeer, socket: WebSocket) => {
      const generation = ++session.socketGeneration;
      const isCurrentSocket = () => live(session) && session.socket === socket && session.socketGeneration === generation;
      const onFailure = () => {
        if (!isCurrentSocket()) return;
        if (session.recoveryPromise) {
          if (session.recoverySocketAttached) fail(session, "信令连接恢复失败，已停止远程访问。");
          return;
        }
        void recoverSocket(session, peer);
      };
      socket.onclose = event => {
        if (!isCurrentSocket()) return;
        if (event.code === 1008) {
          fail(session, "设备连接授权已失效，已停止远程访问。请重新进入设备。");
          return;
        }
        if (event.code === 1001) {
          fail(session, "信令服务正在关闭，已停止远程访问。");
          return;
        }
        onFailure();
      };
      socket.onerror = onFailure;
      socket.onmessage = event => { if (isCurrentSocket()) handleSocketMessage(session, peer, event); };
    };
    const recoverSocket = (session: RunningSession, peer: HostPeer): Promise<void> => {
      if (!live(session)) return Promise.resolve();
      if (session.recoveryPromise) return session.recoveryPromise;
      if (session.recoveryAttempted) {
        fail(session, "信令连接恢复失败，可重新进入设备。");
        return Promise.resolve();
      }
      session.recoveryAttempted = true;
      session.recoverySocketAttached = false;
      const deadline = session.recoveryDeadline ?? (Date.now() + DIRECT_HOST_SIGNALING_RECOVERY_MS);
      session.recoveryDeadline = deadline;
      if (!peer.suspendSignaling()) {
        fail(session, "信令连接恢复失败，可重新进入设备。");
        return Promise.resolve();
      }
      setState(previous => ({ ...previous, error: "信令连接暂时中断，正在尝试恢复…" }));
      const recoveryAbortController = new AbortController();
      session.recoveryAbortController = recoveryAbortController;
      const attempt = (async () => {
        if (!await peer.waitForSignalingSuspension()) throw new Error("direct_host_input_release_failed");
        if (!live(session) || Date.now() >= deadline) throw new Error("direct_host_resume_expired");
        // Let the server retire the old role socket before claiming its one-shot resume lease.
        await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))));
        if (!live(session) || Date.now() >= deadline) throw new Error("direct_host_resume_expired");
        await retrySignalingResume(deadline, timeoutMs => {
          if (!live(session)) return Promise.reject(new Error("direct_host_resume_stale"));
          const socket = new WebSocket(signaling.wsURL(session.pending.id, "host"));
          session.socket = socket;
          return waitForDirectHostResume(socket, session.pending.id, session.pending.hostToken, timeoutMs, peerConnected => {
            peer.setPeerSignalingAvailable(peerConnected);
            if (!live(session) || Date.now() >= deadline || !peer.replaceSignalingSocket(socket)) return false;
            bindSocket(session, peer, socket);
            session.recoverySocketAttached = true;
            return true;
          }, recoveryAbortController.signal);
        }, 100, 1_000, () => live(session), recoveryAbortController.signal);
        const resumedSocket = session.socket;
        if (!live(session) || Date.now() >= deadline || resumedSocket.readyState !== WebSocket.OPEN) {
          throw new Error("direct_host_resume_expired");
        }
        peer.resumeSignaling();
        setState(previous => ({ ...previous, error: "" }));
      })();
      session.recoveryPromise = attempt;
      void attempt.catch(error => {
        if (!live(session)) return;
        const message = error instanceof Error && error.message === "direct_host_resume_rejected"
          ? "设备连接授权已失效，已停止远程访问。请重新进入设备。"
          : "信令连接恢复失败，已停止远程访问。";
        fail(session, message);
      }).finally(() => {
        if (session.recoveryPromise === attempt) session.recoveryPromise = undefined;
        if (session.recoveryAbortController === recoveryAbortController) session.recoveryAbortController = undefined;
        session.recoverySocketAttached = false;
      });
      return attempt;
    };
    const begin = async (pending: DirectPending) => {
      if (disposed || switchingRef.current || nativeClearFailedRef.current || current) return;
      const socket = new WebSocket(signaling.wsURL(pending.id, "host"));
      const session: RunningSession = { pending, requestId: crypto.randomUUID(), socket, socketGeneration: 0, stopped: false };
      current = session;
      displaySessionRef.current = session;
      displaySessionGenerationRef.current++;
      setDisplaySessionGeneration(displaySessionGenerationRef.current);
      activeRequestId.current = session.requestId;
      setRecovering(false);
      setState({ active: true, name: pending.controllerDeviceName, error: "" });
      try {
        const handshake = waitForDirectHostReady(socket, pending.id, pending.hostToken, () => live(session), reason => {
          const peer = session.peer;
          if (reason === "authentication_rejected") {
            fail(session, "设备连接授权已失效，已停止远程访问。请重新进入设备。");
            return;
          }
          if (peer && session.gate) {
            void recoverSocket(session, peer);
            return;
          }
          fail(session, reason === "error" ? "信令连接失败，请检查服务地址和网络。" : "设备信令已断开，已停止远程访问。");
        }, 12_000, (available, eventType) => {
          session.peerSignalingAvailable = available;
          if (session.peer) session.peer.setPeerSignalingAvailable(available);
          else if (eventType === "peer_suspended" || eventType === "peer_resumed") {
            fail(session, "对端信令状态异常，已停止远程访问。");
          }
        });
        session.cancelReady = () => handshake.cancel(new Error("device_cancelled"));
        try { await handshake.ready; }
        finally { session.cancelReady = undefined; }
        if (!live(session) || !latest.current) return;
        const iceServerPreload = preloadIceConfiguration(signal =>
          signaling.iceConfiguration(latest.current!.accessToken, signal));
        session.iceServerPreload = iceServerPreload;
        let initialIceServerLoad = true;
        session.authorization = invoke<{ controllerToken: string; expiresAt: string }>("accept_direct_capture", {
          serverUrl: signaling.serviceURL(), accessToken: latest.current.accessToken,
          deviceId: device.id, sessionId: pending.id, hostToken: pending.hostToken, requestId: session.requestId
        });
        const captureModulePromise = import("./nativeCapture");
        const peerModulePromise = import("./webrtc.ts");
        void captureModulePromise.catch(() => undefined);
        void peerModulePromise.catch(() => undefined);
        let result: { controllerToken: string; expiresAt: string };
        try { result = await session.authorization; }
        finally { session.authorization = undefined; }
        if (!live(session)) { await invoke<void>("clear_direct_capture", { requestId: session.requestId }); return; }
        displaySessionTokenRef.current = result.controllerToken;
        const { startNativeStream } = await captureModulePromise;
        if (!live(session)) { await invoke<void>("clear_direct_capture", { requestId: session.requestId }); return; }
        let peer: HostPeer | undefined;
        session.captureStart = startNativeStream(result.controllerToken, () => fail(session, "屏幕采集已中断，当前远程访问已停止且输入授权已撤销。请确认被控电脑桌面已解锁，再从设备列表手动重新连接；不会自动连接。"), (summary: CaptureTimingSummary) => {
          if (!live(session)) return;
          session.captureTiming = summary;
          peer?.setCaptureTiming(summary);
          setTelemetry(previous => previous ? { ...previous, captureTiming: summary } : previous);
        });
        let source: Awaited<ReturnType<typeof startNativeStream>>;
        try { source = await session.captureStart; }
        finally { session.captureStart = undefined; }
        if (!live(session)) { source.stop(); return; }
        const { HostPeer } = await peerModulePromise;
        if (!live(session)) { source.stop(); return; }
        session.capture = source;
        const gate = new InputEventGate(result.controllerToken, () => live(session));
        session.gate = gate;
        const callbacks: PeerCallbacks = {
          onCaptureFrameRate: fps => session.capture?.setFrameRate(fps),
          onSharedDisplayCaptureFrameRate: (slotId,fps) => session.sharedCaptures?.get(slotId)?.setFrameRate(fps),
          onDisplaySwitchSupport: supported => {
            if (live(session)) setDisplayPickerSupported(supported);
          },
          onDisplayPresented: async ({ epoch }) => {
            if (!live(session)) throw new Error("display_session_unavailable");
            await invoke<void>("confirm_display_switch", { sessionToken: result.controllerToken, inputEpoch: epoch });
          },
          onTelemetry: sample => { if (live(session)) setTelemetry(sample ? { ...sample, captureTiming: session.captureTiming } : null); },
          onClipboardText: (text, requestId) => {
            if (!live(session)) return;
            latestClipboardProposalIdRef.current = requestId;
            setClipboardProposal({ text, requestId });
            setClipboardProposalNotice("");
          },
          onClipboardTextSupport: supported => {
            if (!live(session)) return;
            clipboardTextSupportedRef.current = supported;
            setClipboardTextSupported(supported);
            if (!supported) {
              clearClipboardRequestTimer();
              latestClipboardRequestIdRef.current = null;
              setClipboardResult("");
            }
          },
          onClipboardTextStatus: status => {
            if (!live(session)) return;
            if (status.requester === "controller") {
              if (status.decision === "expired" && latestClipboardProposalIdRef.current === status.requestId) {
                latestClipboardProposalIdRef.current = null;
                setClipboardProposal(null);
                setClipboardProposalNotice("控制端发送的文本提案已超过 15 秒，已过期；请对方重新手动发送。");
              }
              return;
            }
            if (status.requester !== "host" || latestClipboardRequestIdRef.current !== status.requestId) return;
            if (status.decision === "copied" || status.decision === "declined" || status.decision === "superseded" || status.decision === "expired") clearClipboardRequestTimer();
            setClipboardResult(clipboardStatusMessage(status, "控制端"));
          },
          onFileTransferSupport: supported => {
            if (!live(session)) return;
            fileTransferSupportedRef.current = supported;
            setFileTransferSupported(supported);
          },
          onFileOffer: offer => {
            if (!live(session)) return;
            setFileOffer(offer);
            setFileProgress(previous => [...previous.filter(item => !(item.requestId === offer.requestId && item.requester === offer.requester)), { ...offer, direction: "incoming", status: "offered", transferredBytes: 0 }]);
          },
          onFileTransferProgress: progress => {
            if (!live(session)) return;
            setFileProgress(previous => [...previous.filter(item => !(item.requestId === progress.requestId && item.requester === progress.requester)), progress].slice(-8));
            if (["declined", "cancelled", "expired", "failed", "completed"].includes(progress.status))
              setFileOffer(current => current?.requestId === progress.requestId && current.requester === progress.requester ? null : current);
          },
          onFileReceived: file => {
            if (!live(session) || receivedFileRef.current) return false;
            receivedFileRef.current = file;
            setReceivedFile(file);
            return true;
          },
          onFileResendRequest: offer => {
            if (!live(session)) return;
            setFileResendRequest(offer);
          },
          onInputStatus: sample => {
            if (!live(session)) return;
            setState(previous => ({ ...previous, error: directHostInputStatusMessage(sample.reason) }));
          },
          onConnectionStatus: status => {
            if (!live(session)) return;
            clipboardTextSupportedRef.current = clipboardTextSupportAfterConnection(clipboardTextSupportedRef.current, status);
            setClipboardTextSupported(clipboardTextSupportedRef.current);
            const transferState = manualFileTransferConnectionState(fileTransferSupportedRef.current, status);
            fileTransferSupportedRef.current = transferState.supported;
            setFileTransferSupported(transferState.supported);
            setRecovering(transferState.recovering);
            if (status !== "connected") {
              clearClipboardRequestTimer();
              latestClipboardRequestIdRef.current = null;
              setClipboardResult("");
            }
            if (status === "connected") {
              session.recoveryDeadline = undefined;
              session.recoveryAttempted = false;
            }
            setState(previous => ({
              ...previous,
              error: status === "connected" ? "" : status === "recovering" ? "连接暂时中断，正在尝试恢复…" : previous.error === "连接暂时中断，正在尝试恢复…" ? "" : previous.error,
            }));
          },
          onFailure: () => fail(session, "连接已中断，可重新进入设备。")
        };
        peer = new HostPeer(pending.id, pending.hostToken, socket, [], callbacks, { preference: "auto", gameInput: device.osName === "Windows", inputSessionToken: result.controllerToken, loadIceServers: () => {
          const forceRefresh = !initialIceServerLoad;
          initialIceServerLoad = false;
          return loadIceServersWithinNegotiationWindow(iceServerPreload, NEGOTIATION_TIMEOUT_MS, forceRefresh);
        } });
        session.peer = peer;
        clipboardPeerRef.current = peer;
        peer.setPeerSignalingAvailable(session.peerSignalingAvailable === true);
        bindSocket(session, peer, socket);
        await peer.start(source.stream, gate);
        if (live(session)) registerHostVoicePeer(peer);
      } catch (error) {
        const message = error instanceof Error && error.message === DIRECT_HOST_AUTHENTICATION_REJECTED
          ? "设备连接授权已失效，已停止远程访问。请重新进入设备。"
          : "设备连接准备失败。请确认电脑桌面已解锁且新版服务在线。";
        fail(session, message);
      }
    };
    const poll = async () => {
      try {
        if (!switchingRef.current && !nativeClearFailedRef.current && !nativeClearPendingRef.current && !directHostCleanupRetries.hasPending() && !current && latest.current) {
          const pending = await signaling.incomingDevices(latest.current.accessToken, device.id);
          consecutivePollFailures = 0;
          if (!disposed && !switchingRef.current && !nativeClearFailedRef.current && !nativeClearPendingRef.current && !directHostCleanupRetries.hasPending() && !current && pending.length) void begin(pending[0]);
        }
      } catch {
        consecutivePollFailures++;
        /* The native lease and session websocket remain fail-closed. */
      } finally {
        if (!disposed) timer = setTimeout(() => void poll(), nextDirectHostPollDelay(consecutivePollFailures));
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearClipboardRequestTimer();
      clipboardTextSupportedRef.current = false;
      latestClipboardRequestIdRef.current = null;
      latestClipboardProposalIdRef.current = null;
      stopInBackground();
    };
  }, [auth?.user.id, device?.id, paused, signaling, enabled]);

  async function stopForServerSwitch() {
    switchingRef.current = true;
    setPaused(true);
    await stopRef.current().catch(() => undefined);
    await pendingCleanupRef.current?.catch(() => undefined);
    const deferredCleanupIds = directHostCleanupRetries.getSnapshot();
    if (deferredCleanupIds.length) {
      try {
        await directHostCleanupRetries.retryAll();
      } catch {
        throw new Error("native_capture_clear_failed");
      }
      if (activeRequestId.current && deferredCleanupIds.includes(activeRequestId.current)) activeRequestId.current = undefined;
      if (directHostCleanupRetries.hasPending()) throw new Error("native_capture_clear_failed");
      nativeClearPendingRef.current = false;
      nativeClearFailedRef.current = false;
    }
    const requestId = activeRequestId.current;
    if (requestId) {
      try {
        await invoke<void>("clear_direct_capture", { requestId });
      } catch {
        throw new Error("native_capture_clear_failed");
      }
      if (activeRequestId.current === requestId) activeRequestId.current = undefined;
      nativeClearPendingRef.current = false;
      nativeClearFailedRef.current = false;
    } else if (nativeClearFailedRef.current || nativeClearPendingRef.current) {
      throw new Error("native_capture_clear_failed");
    }
  }

  async function resume() {
    await pendingCleanupRef.current?.catch(() => undefined);
    const deferredCleanupIds = directHostCleanupRetries.getSnapshot();
    if (deferredCleanupIds.length) {
      try {
        await directHostCleanupRetries.retryAll();
      } catch {
        setState(previous => ({ ...previous, error: "无法安全释放远程输入，请稍后重试恢复访问。" }));
        return;
      }
      if (activeRequestId.current && deferredCleanupIds.includes(activeRequestId.current)) activeRequestId.current = undefined;
      if (directHostCleanupRetries.hasPending()) {
        setState(previous => ({ ...previous, error: "仍有屏幕清理未完成，请重试恢复访问。" }));
        return;
      }
      nativeClearPendingRef.current = false;
      nativeClearFailedRef.current = false;
      setState(previous => ({ ...previous, error: "" }));
    }
    const requestId = activeRequestId.current;
    if ((nativeClearFailedRef.current || nativeClearPendingRef.current) && requestId) {
      try {
        await invoke<void>("clear_direct_capture", { requestId });
        if (activeRequestId.current === requestId) activeRequestId.current = undefined;
        nativeClearPendingRef.current = false;
        nativeClearFailedRef.current = false;
        switchingRef.current = false;
        setState(previous => ({ ...previous, error: "" }));
        setPaused(false);
      } catch {
        setState(previous => ({ ...previous, error: "无法安全释放远程输入，请重试恢复访问。" }));
      }
      return;
    }
    if (nativeClearFailedRef.current || nativeClearPendingRef.current) {
      setState(previous => ({ ...previous, error: "无法确认远程输入已释放，请重新启动应用后再试。" }));
      return;
    }
    switchingRef.current = false;
    setState(previous => ({ ...previous, error: "" }));
    setPaused(false);
  }

  function clearClipboardProposal() {
    latestClipboardProposalIdRef.current = null;
    setClipboardProposal(null);
    setClipboardProposalNotice("");
  }

  function respondClipboardProposal(requestId: number, decision: ClipboardTextDecision) {
    return clipboardPeerRef.current?.respondToClipboardText(requestId, decision) ?? false;
  }

  function clearFileTransferState() {
    displaySessionGenerationRef.current++;
    setDisplaySessionGeneration(displaySessionGenerationRef.current);
    setRecovering(false);
    displaySessionTokenRef.current = null;
    displaySessionRef.current = null;
    setDisplayPickerSupported(false);
    fileTransferSupportedRef.current = false;
    setFileTransferSupported(false);
    setFileOffer(null);
    setFileProgress([]);
    setFileResendRequest(null);
  }

  function finishFileTransferState() {
    displaySessionGenerationRef.current++;
    setDisplaySessionGeneration(displaySessionGenerationRef.current);
    setRecovering(false);
    displaySessionTokenRef.current = null;
    displaySessionRef.current = null;
    setDisplayPickerSupported(false);
    fileTransferSupportedRef.current = false;
    setFileTransferSupported(false);
    setFileOffer(null);
    setFileProgress(previous => cancelActiveManualFileProgress(previous));
    setFileResendRequest(null);
  }

  async function setRemoteInputPaused(pausedInput: boolean): Promise<boolean> {
    const session = displaySessionRef.current;
    if (!session || session.stopped || !session.gate || !session.peer) return false;
    if (session.hostInputPaused === pausedInput) return true;
    if (pausedInput) {
      session.hostInputPaused = true;
      setHostInputPaused(true);
      try {
        await session.gate.setHostPaused(true);
      } catch {
        session.hostInputPaused = false;
        setHostInputPaused(false);
        return false;
      }
      if (session.stopped || displaySessionRef.current !== session) return false;
      session.peer.setHostInputPaused(true);
      return true;
    }
    try {
      await session.gate.setHostPaused(false);
    } catch {
      return false;
    }
    session.hostInputPaused = false;
    setHostInputPaused(false);
    if (!session.stopped && displaySessionRef.current === session) session.peer.setHostInputPaused(false);
    return true;
  }

  function sendFile(file: File) {
    if (!fileTransferSupportedRef.current) return undefined;
    return clipboardPeerRef.current?.sendFile(file);
  }

  const listDisplays = useCallback(async (): Promise<HostDisplayPickerList> => {
    const generation = displaySessionGeneration;
    const session = displaySessionRef.current;
    const sessionToken = displaySessionTokenRef.current;
    const isLive = () => displaySessionGenerationRef.current === generation && !!session &&
      displaySessionRef.current === session && !session.stopped;
    if (!nativeDesktop || !session || session.stopped || !sessionToken) throw new Error("display_session_unavailable");
    const result = await invoke<HostDisplayPickerList>("list_desktop_displays", { sessionToken });
    if (!isLive()) throw new Error("display_session_unavailable");
    return result;
  }, [displaySessionGeneration]);

  const selectDisplay = useCallback(async (displayId: string): Promise<HostDisplayPickerSelection> => {
    const generation = displaySessionGeneration;
    const session = displaySessionRef.current;
    const sessionToken = displaySessionTokenRef.current;
    const peer = session?.peer;
    if (!nativeDesktop || !session || session.stopped || !peer || !sessionToken) throw new Error("display_session_unavailable");
    const isLive = () => displaySessionGenerationRef.current === generation && displaySessionRef.current === session && !session.stopped;
    const result = await switchHostDisplay({
      peer,
      isLive,
      stopCapture: () => { session.capture?.stop(); session.capture = undefined; },
      selectDisplay: () => invoke<HostDisplayPickerSelection>("select_desktop_display", { sessionToken, displayId }),
      startCapture: async () => {
        const { startNativeStream } = await import("./nativeCapture");
        return startNativeStream(sessionToken,
          () => { void stopRef.current().catch(() => undefined); },
          summary => {
            if (!isLive()) return;
            session.captureTiming = summary;
            session.peer?.setCaptureTiming(summary);
            setTelemetry(previous => previous ? { ...previous, captureTiming: summary } : previous);
          });
      },
      adoptCapture: capture => { session.capture = capture; },
    });
    if (!isLive()) throw new Error("display_session_unavailable");
    return result;
  }, [displaySessionGeneration]);

  const shareAdditionalDisplay = useCallback(async (displayId: string): Promise<HostSharedDisplaySlot> => {
    const generation = displaySessionGeneration;
    const session = displaySessionRef.current;
    const sessionToken = displaySessionTokenRef.current;
    const peer = session?.peer;
    const isLive = () => displaySessionGenerationRef.current === generation && !!session &&
      displaySessionRef.current === session && !session.stopped;
    if (!nativeDesktop || !session || !peer || !sessionToken || !isLive()) throw new Error("display_session_unavailable");
    const rawSlot = await invoke<unknown>("add_shared_display", { sessionToken, requestId: session.requestId, displayId });
    const slot = normalizeHostSharedDisplaySlot(rawSlot, displayId);
    if (!slot) {
      const identity = normalizeHostSharedDisplayIdentity(rawSlot);
      if (identity) await invoke<boolean>("remove_shared_display", { sessionToken, requestId: session.requestId, ...identity }).catch(() => false);
      throw new Error("invalid_shared_display");
    }
    let capture: HostDisplayCapture | undefined;
    try {
      const { startNativeStream } = await import("./nativeCapture");
      capture = await startNativeStream(sessionToken,
        () => {
          if (!isLive()) return;
          void (async () => {
            const peerRemoved = await peer.removeSharedDisplay(slot.slotId, slot.displayEpoch);
            let nativeRemoved = false;
            try { nativeRemoved = await invoke<boolean>("remove_shared_display", { sessionToken, requestId: session.requestId, slotId: slot.slotId, displayEpoch: slot.displayEpoch }); }
            catch { nativeRemoved = false; }
            if (nativeRemoved && (peerRemoved || !peer.hasSharedDisplay(slot.slotId, slot.displayEpoch))) {
              session.sharedCaptures?.get(slot.slotId)?.stop();
              session.sharedCaptures?.delete(slot.slotId);
              return;
            }
            setState(current => ({ ...current, error: "副屏采集已停止，但资源清理尚未确认；主屏连接保持，结束会话可完成清理。" }));
          })().catch(() => setState(current => ({ ...current, error: "副屏资源清理尚未确认；主屏连接保持，结束会话可完成清理。" })));
        },
        undefined,
        { slotId: slot.slotId, displayEpoch: slot.displayEpoch, requestId: session.requestId });
      if (!isLive()) throw new Error("display_session_unavailable");
      capture.setFrameRate(30);
      session.sharedCaptures ??= new Map();
      session.sharedCaptures.set(slot.slotId, capture);
      await peer.addSharedDisplay(slot.slotId, slot.displayEpoch, capture.stream, { width: slot.display.width, height: slot.display.height });
      if (!isLive()) throw new Error("display_session_unavailable");
      return slot;
    } catch (error) {
      capture?.stop();
      session.sharedCaptures?.delete(slot.slotId);
      if (isLive()) await invoke<boolean>("remove_shared_display", { sessionToken, requestId: session.requestId, slotId: slot.slotId, displayEpoch: slot.displayEpoch }).catch(() => false);
      throw error;
    }
  }, [displaySessionGeneration]);

  const stopAdditionalDisplay = useCallback(async (slotId: string, displayEpoch: number): Promise<boolean> => {
    const generation = displaySessionGeneration;
    const session = displaySessionRef.current;
    const sessionToken = displaySessionTokenRef.current;
    if (!nativeDesktop || !session || !sessionToken || displaySessionGenerationRef.current !== generation ||
        displaySessionRef.current !== session || session.stopped) return false;
    const capture = session.sharedCaptures?.get(slotId);
    const peer = session.peer;
    const peerRemoved = peer ? await peer.removeSharedDisplay(slotId, displayEpoch) : false;
    if (peer && !peerRemoved && peer.hasSharedDisplay(slotId, displayEpoch)) return false;
    capture?.stop();
    try {
      await invoke<boolean>("remove_shared_display", { sessionToken, requestId: session.requestId, slotId, displayEpoch });
      session.sharedCaptures?.delete(slotId);
      return true;
    } catch {
      return false;
    }
  }, [displaySessionGeneration]);

  function acceptFileTransfer(requestId: number) { return clipboardPeerRef.current?.acceptFileTransfer(requestId) ?? false; }
  function declineFileTransfer(requestId: number) { return clipboardPeerRef.current?.declineFileTransfer(requestId) ?? false; }
  function cancelFileTransfer(requestId: number, requester: ManualFileRole) { return clipboardPeerRef.current?.cancelFileTransfer(requestId, requester) ?? false; }
  function requestFileResend(offer: ManualFileOffer) { return clipboardPeerRef.current?.requestFileResend(offer) ?? false; }
  function clearFileResendRequest() { setFileResendRequest(null); }
  function clearReceivedFile(requestId: number) {
    if (receivedFileRef.current?.requestId !== requestId) return;
    receivedFileRef.current = null;
    setReceivedFile(null);
  }

  return {
    ...state,
    recovering,
    telemetry,
    clipboardProposal,
    clipboardProposalNotice,
    clipboardTextSupported,
    clipboardResult,
    sendClipboardText,
    clearClipboardProposal,
    respondClipboardProposal,
    fileTransferSupported,
    fileOffer,
    fileProgress,
    fileResendRequest,
    receivedFile,
    displayPickerSupported,
    displaySessionGeneration,
    listDisplays,
    selectDisplay,
    shareAdditionalDisplay,
    stopAdditionalDisplay,
    sendFile,
    acceptFileTransfer,
    declineFileTransfer,
    cancelFileTransfer,
    requestFileResend,
    clearFileResendRequest,
    clearReceivedFile,
    paused,
    hostInputPaused,
    setRemoteInputPaused,
    pause: () => {
      switchingRef.current = true;
      setPaused(true);
      void stopRef.current().catch(() => undefined);
    },
    resume,
    stopForServerSwitch,
  };
}
