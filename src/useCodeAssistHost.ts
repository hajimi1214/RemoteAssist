import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthResult, Device, SignalingClient } from "./signaling";
import { HostPeer, type PeerCallbacks } from "./webrtc";
import { CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS } from "./clipboardTransfer.ts";
import type { ClipboardTextDecision, ClipboardTextProposal } from "./clipboardTransfer.ts";
import type { ManualFileOffer, ManualFileProgress, ManualFileRole, ManualReceivedFile } from "./manualFileTransfer";
import type { HostDisplayPickerList, HostDisplayPickerSelection } from "./HostDisplayPicker";
import type { HostSharedDisplaySlot } from "./hostDisplayPickerModel.ts";
import { normalizeHostSharedDisplayIdentity, normalizeHostSharedDisplaySlot } from "./hostDisplayPickerModel.ts";
import { switchHostDisplay } from "./hostDisplaySwitch";
import type { HostDisplayCapture } from "./hostDisplaySwitch";
import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload";
import type { IceServerPreload, PreloadedIceConfiguration } from "./iceServerPreload";
import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming";
import { InputEventGate } from "./inputEvents";
import { dispatchCodeAssistHostMessage, type CodeAssistHostSignalEndReason } from "./codeAssistHostSignals";
import {
  DIRECT_HOST_SIGNALING_RECOVERY_MS,
  retrySignalingResume,
  waitForDirectHostResume,
} from "./directHostWebSocketRecovery";
import type { startNativeStream } from "./nativeCapture";
import type { CaptureTimingSummary } from "./captureTiming";
import { nativeDesktop } from "./platform";
import { registerHostVoicePeer, unregisterHostVoicePeer } from "./HostVoiceShare";
import { createSessionRecorder } from "./sessionJournal";
import type { SessionSummary } from "./sessionJournal";
import {
  canClearCodeAssistSwitchRequest,
  canStartCodeAssistSession,
  finishCurrentSession,
  retryAfterCleanupFailure,
} from "./sessionLifecycle";
import { cancelActiveManualFileProgress, manualFileTransferConnectionState } from "./manualFileQueue";
import { clipboardTextSupportAfterConnection } from "./clipboardSync";

const serviceClosedNotice = "信令服务已关闭或正在重启。请等服务恢复后重新生成操控码。";
const connectionLostNotice = "协助连接已中断。请检查网络和服务状态，再重新生成操控码。";
const signalEndStates: Record<CodeAssistHostSignalEndReason, { reason: string; notice: string }> = {
  invalid: { reason: "Invalid signaling message", notice: connectionLostNotice },
  suspended: { reason: "Signaling connection interrupted", notice: connectionLostNotice },
  disconnect: { reason: "Stopped by controller", notice: "协助者已结束本次远程协助，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。" },
  rejected: { reason: "Rejected", notice: "本次远程协助请求已被拒绝，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。" },
  expired: { reason: "Session expired", notice: "本次操控码或远程协助授权已到期，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。" },
};

type ClipboardTextSender = {
  sendClipboardText: (text: string) => number | undefined;
  cancelClipboardTextRequest: (requestId: number) => unknown;
};

const CLIPBOARD_REQUEST_WAITING_STATUS = "文本已发送，等待对方处理。";
const CLIPBOARD_REQUEST_TIMEOUT_STATUS = "对方暂未确认复制或拒绝；请确认连接后再次点击“发送文本”重试。不会自动重发。";

function clipboardStatusMessage(status: { delivered: boolean; decision?: ClipboardTextDecision }, recipient: string) {
  if (status.decision === "copied") return `${recipient}已确认文本复制到其本机剪贴板。`;
  if (status.decision === "declined") return `${recipient}拒绝了文本提案，未复制到剪贴板。`;
  if (status.decision === "copy_failed") return `${recipient}复制失败；请对方检查剪贴板权限后重试。`;
  if (status.decision === "superseded") return `该提案已被对方收到的新文本替代。`;
  if (status.decision === "expired") return `${recipient}未在 15 秒内处理文本；提案已过期，请手动重新发送。`;
  return status.delivered ? `文本已送达${recipient}，等待对方明确确认。` : `文本未能送达${recipient}；请确认连接后手动重试。`;
}

type CodeSession = { id: string; code: string; hostToken: string; expiresAt: string };
type RunningAssist = {
  code: CodeSession;
  requestId: string;
  activityOwner: symbol;
  socket: WebSocket;
  peer?: HostPeer;
  inputGate?: InputEventGate;
  hostInputPaused?: boolean;
  capture?: HostDisplayCapture;
  sharedCaptures?: Map<string, HostDisplayCapture>;
  authorization?: Promise<{ controllerToken: string; expiresAt: string }>;
  iceServerPreload?: IceServerPreload<PreloadedIceConfiguration>;
  captureStart?: ReturnType<typeof startNativeStream>;
  cleanup?: Promise<void>;
  cleanupRetry?: Promise<void>;
  socketGeneration: number;
  recoveryDeadline?: number;
  recoveryAttempted?: boolean;
  recoveryPromise?: Promise<void>;
  recoveryAbortController?: AbortController;
  recoverySocketAttached?: boolean;
  peerConnected: boolean;
  stopped: boolean;
  activating: boolean;
  recorder?: ReturnType<typeof createSessionRecorder>;
  readyTimer?: ReturnType<typeof setTimeout>;
  signalingReady: boolean;
};

export function useCodeAssistHost(
  auth: AuthResult,
  device: Device,
  signaling: SignalingClient,
  onActivity: (owner: symbol, active: boolean) => void,
  onSharing: (owner: symbol, active: boolean) => void,
  onRecord: (record: SessionSummary) => void
) {
  const latestAuth = useRef(auth);
  latestAuth.current = auth;
  const mounted = useRef(true);
  const starting = useRef(false);
  const startFlight = useRef<Promise<void> | null>(null);
  const switchRequested = useRef(false);
  const serverSwitchStopInFlight = useRef(false);
  const stopRef = useRef<(reason?: string, notice?: string) => Promise<void>>(async () => {});
  const running = useRef<RunningAssist | null>(null);
  const pendingCleanup = useRef<Promise<void> | null>(null);
  const [code, setCode] = useState<CodeSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [controllerName, setControllerName] = useState("");
  const [error, setError] = useState("");
  const [waitingForReady, setWaitingForReady] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [hostInputPaused, setHostInputPaused] = useState(false);
  const [clipboardProposal, setClipboardProposal] = useState<ClipboardTextProposal | null>(null);
  const [clipboardProposalNotice, setClipboardProposalNotice] = useState("");
  const [clipboardTextSupported, setClipboardTextSupported] = useState(false);
  const [clipboardResult, setClipboardResult] = useState("");
  const [fileTransferSupported, setFileTransferSupported] = useState(false);
  const [fileOffer, setFileOffer] = useState<ManualFileOffer | null>(null);
  const [fileProgress, setFileProgress] = useState<ManualFileProgress[]>([]);
  const [fileResendRequest, setFileResendRequest] = useState<ManualFileOffer | null>(null);
  const [receivedFile, setReceivedFile] = useState<ManualReceivedFile | null>(null);
  const receivedFileRef = useRef<ManualReceivedFile | null>(null);
  const fileTransferSupportedRef = useRef(false);
  const [displayPickerSupported, setDisplayPickerSupported] = useState(false);
  const displaySessionTokenRef = useRef<string | null>(null);
  const clipboardTextSupportedRef = useRef(false);
  const latestClipboardRequestIdRef = useRef<number | null>(null);
  const latestClipboardProposalIdRef = useRef<number | null>(null);
  const clipboardRequestTimerRef = useRef<number | undefined>(undefined);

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
    const peer = running.current?.peer as (HostPeer & ClipboardTextSender) | undefined;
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

  function clearFileTransferState() {
    displaySessionTokenRef.current = null;
    setDisplayPickerSupported(false);
    fileTransferSupportedRef.current = false;
    setFileTransferSupported(false);
    setFileOffer(null);
    setFileProgress([]);
    setFileResendRequest(null);
  }

  function finishFileTransferState() {
    displaySessionTokenRef.current = null;
    setDisplayPickerSupported(false);
    fileTransferSupportedRef.current = false;
    setFileTransferSupported(false);
    setFileOffer(null);
    setFileProgress(previous => cancelActiveManualFileProgress(previous));
    setFileResendRequest(null);
  }

  function sendFile(file: File) {
    if (!fileTransferSupportedRef.current) return undefined;
    return running.current?.peer?.sendFile(file);
  }

  function acceptFileTransfer(requestId: number) { return running.current?.peer?.acceptFileTransfer(requestId) ?? false; }
  function declineFileTransfer(requestId: number) { return running.current?.peer?.declineFileTransfer(requestId) ?? false; }
  function cancelFileTransfer(requestId: number, requester: ManualFileRole) { return running.current?.peer?.cancelFileTransfer(requestId, requester) ?? false; }
  function requestFileResend(offer: ManualFileOffer) { return running.current?.peer?.requestFileResend(offer) ?? false; }
  function clearFileResendRequest() { setFileResendRequest(null); }
  function clearReceivedFile(requestId: number) {
    if (receivedFileRef.current?.requestId !== requestId) return;
    receivedFileRef.current = null;
    setReceivedFile(null);
  }

  function listDisplays(): Promise<HostDisplayPickerList> {
    const sessionToken = displaySessionTokenRef.current;
    if (!sessionToken) return Promise.reject(new Error("display_session_unavailable"));
    return invoke<HostDisplayPickerList>("list_desktop_displays", { sessionToken });
  }

  function selectDisplay(displayId: string): Promise<HostDisplayPickerSelection> {
    const current = running.current;
    const sessionToken = displaySessionTokenRef.current;
    const peer = current?.peer;
    if (!current || !isLive(current) || !peer || !sessionToken) return Promise.reject(new Error("display_session_unavailable"));
    return switchHostDisplay({
      peer,
      isLive: () => isLive(current),
      stopCapture: () => { current.capture?.stop(); current.capture = undefined; },
      selectDisplay: () => invoke<HostDisplayPickerSelection>("select_desktop_display", { sessionToken, displayId }),
      startCapture: async () => {
        const { startNativeStream } = await import("./nativeCapture.ts");
        return startNativeStream(sessionToken,
          () => { void stop("Capture stopped", connectionLostNotice).catch(() => undefined); },
          summary => current.peer?.setCaptureTiming(summary));
      },
      adoptCapture: capture => { current.capture = capture; },
    });
  }

  async function shareAdditionalDisplay(displayId: string): Promise<HostSharedDisplaySlot> {
    const current = running.current;
    const sessionToken = displaySessionTokenRef.current;
    const peer = current?.peer;
    if (!current || !isLive(current) || !peer || !sessionToken) throw new Error("display_session_unavailable");
    const rawSlot = await invoke<unknown>("add_shared_display", { sessionToken, requestId: current.requestId, displayId });
    const slot = normalizeHostSharedDisplaySlot(rawSlot, displayId);
    if (!slot) {
      const identity = normalizeHostSharedDisplayIdentity(rawSlot);
      if (identity) await invoke<boolean>("remove_shared_display", { sessionToken, requestId: current.requestId, ...identity }).catch(() => false);
      throw new Error("invalid_shared_display");
    }
    let capture: HostDisplayCapture | undefined;
    try {
      const { startNativeStream } = await import("./nativeCapture.ts");
      capture = await startNativeStream(sessionToken,
        () => {
          if (!isLive(current)) return;
          void (async () => {
            const peerRemoved = await peer.removeSharedDisplay(slot.slotId, slot.displayEpoch);
            let nativeRemoved = false;
            try { nativeRemoved = await invoke<boolean>("remove_shared_display", { sessionToken, requestId: current.requestId, slotId: slot.slotId, displayEpoch: slot.displayEpoch }); }
            catch { nativeRemoved = false; }
            if (nativeRemoved && (peerRemoved || !peer.hasSharedDisplay(slot.slotId, slot.displayEpoch))) {
              current.sharedCaptures?.get(slot.slotId)?.stop();
              current.sharedCaptures?.delete(slot.slotId);
              return;
            }
            if (mounted.current) setError("副屏采集已停止，但资源清理尚未确认；主屏连接保持，结束会话可完成清理。");
          })().catch(() => { if (mounted.current) setError("副屏资源清理尚未确认；主屏连接保持，结束会话可完成清理。"); });
        },
        undefined,
        { slotId: slot.slotId, displayEpoch: slot.displayEpoch, requestId: current.requestId });
      if (!isLive(current)) throw new Error("display_session_unavailable");
      capture.setFrameRate(30);
      current.sharedCaptures ??= new Map();
      current.sharedCaptures.set(slot.slotId, capture);
      await peer.addSharedDisplay(slot.slotId, slot.displayEpoch, capture.stream, { width: slot.display.width, height: slot.display.height });
      if (!isLive(current)) throw new Error("display_session_unavailable");
      return slot;
    } catch (error) {
      capture?.stop();
      current.sharedCaptures?.delete(slot.slotId);
      if (isLive(current)) await invoke<boolean>("remove_shared_display", { sessionToken, requestId: current.requestId, slotId: slot.slotId, displayEpoch: slot.displayEpoch }).catch(() => false);
      throw error;
    }
  }

  async function stopAdditionalDisplay(slotId: string, displayEpoch: number): Promise<boolean> {
    const current = running.current;
    const sessionToken = displaySessionTokenRef.current;
    if (!current || !isLive(current) || !sessionToken) return false;
    const peer = current.peer;
    const peerRemoved = peer ? await peer.removeSharedDisplay(slotId, displayEpoch) : false;
    if (peer && !peerRemoved && peer.hasSharedDisplay(slotId, displayEpoch)) return false;
    current.sharedCaptures?.get(slotId)?.stop();
    try {
      await invoke<boolean>("remove_shared_display", { sessionToken, requestId: current.requestId, slotId, displayEpoch });
      current.sharedCaptures?.delete(slotId);
      return true;
    } catch {
      return false;
    }
  }

  function finishStoppedSession(current: RunningAssist, notice = "") {
    finishCurrentSession(running.current, current, () => {
      running.current = null;
      if (mounted.current) {
        setCode(null);
        setControllerName("");
        setBusy(false);
        setWaitingForReady(false);
        setRecovering(false);
        setHostInputPaused(false);
        setClipboardProposal(null);
        setClipboardProposalNotice("");
        latestClipboardProposalIdRef.current = null;
        resetClipboardSendState();
        setError(switchRequested.current ? "" : notice);
      }
      onSharing(current.activityOwner, false);
      onActivity(current.activityOwner, false);
      if (canClearCodeAssistSwitchRequest(serverSwitchStopInFlight.current, !!pendingCleanup.current)) {
        switchRequested.current = false;
      }
    });
  }

  async function stop(reason = "Stopped by host", notice = ""): Promise<void> {
    const current = running.current;
    if (!current) return pendingCleanup.current ?? Promise.resolve();
    if (current.stopped) {
      const previousCleanup = current.cleanup;
      if (!previousCleanup) return Promise.resolve();
      return retryAfterCleanupFailure(current, previousCleanup, async () => {
        await invoke<void>("clear_direct_capture", { requestId: current.requestId });
      }, () => {
        if (pendingCleanup.current === previousCleanup) pendingCleanup.current = null;
        finishStoppedSession(current);
      });
    }
    current.stopped = true;
    setRecovering(false);
    current.recoveryAbortController?.abort();
    current.recoveryAbortController = undefined;
    if (mounted.current) {
      setClipboardProposal(null);
      setClipboardProposalNotice("");
      latestClipboardProposalIdRef.current = null;
      resetClipboardSendState();
      finishFileTransferState();
    }
    current.iceServerPreload?.abort();
    current.iceServerPreload = undefined;
    if (mounted.current) setWaitingForReady(false);
    if (current.readyTimer !== undefined) {
      clearTimeout(current.readyTimer);
      current.readyTimer = undefined;
    }
    current.recorder?.finish(reason);
    await current.peer?.stopVoiceShare().catch(() => undefined);
    if (current.peer) unregisterHostVoicePeer(current.peer);
    current.peer?.close();
    current.capture?.stop();
    for (const capture of current.sharedCaptures?.values() ?? []) capture.stop();
    current.sharedCaptures?.clear();
    if (current.socket.readyState === WebSocket.OPEN) {
      try {
        current.socket.send(JSON.stringify({ type: "disconnect", sessionId: current.code.id, sessionToken: current.code.hostToken, ts: Date.now() }));
      } catch { /* Native cleanup and the HTTP disconnect must still proceed. */ }
    }
    current.socket.onclose = null;
    current.socket.onerror = null;
    current.socket.onmessage = null;
    current.socket.close();
    const cleanup = (async () => {
      await invoke<void>("clear_direct_capture", { requestId: current.requestId }).catch(() => undefined);
      await current.authorization?.catch(() => undefined);
      if (current.captureStart) {
        try { (await current.captureStart).stop(); } catch { /* Failed stream setup already releases its resources. */ }
      }
      await invoke<void>("clear_direct_capture", { requestId: current.requestId });
    })().then(() => {
      if (pendingCleanup.current === cleanup) pendingCleanup.current = null;
      finishStoppedSession(current, notice);
    }).catch(error => {
      if (running.current === current) {
        if (mounted.current) setError("无法安全释放远程输入，请重试结束本次远程协助。");
        onActivity(current.activityOwner, false);
      }
      throw error;
    });
    current.cleanup = cleanup;
    pendingCleanup.current = cleanup;
    void signaling.disconnect(current.code.id, current.code.hostToken).catch(() => undefined);
    return cleanup;
  }

  stopRef.current = stop;

  function isLive(current: RunningAssist) {
    return running.current === current && !current.stopped;
  }

  function stopAfterAuthenticationRejection() {
    void stop("Connection lost", "本次操控码授权已失效，屏幕共享已停止。请重新生成操控码。").catch(() => undefined);
  }

  function bindSocket(current: RunningAssist, socket: WebSocket, authenticate: boolean) {
    const generation = ++current.socketGeneration;
    current.socket = socket;
    const ownsSocket = () => isLive(current) && current.socket === socket && current.socketGeneration === generation;
    const signalingFailed = (closeCode?: number) => {
      if (!ownsSocket()) return;
      if (closeCode === 1008) {
        stopAfterAuthenticationRejection();
        return;
      }
      if (closeCode === 1001) {
        void stop("Signaling service unavailable", serviceClosedNotice).catch(() => undefined);
        return;
      }
      if (current.recoveryPromise) {
        // Once the resumed socket owns the peer, another loss cannot acquire a
        // fresh lease until media reconnects and clears the original window.
        if (current.recoverySocketAttached) void stop("Connection lost", connectionLostNotice).catch(() => undefined);
        return;
      }
      void recoverSocket(current, socket, generation);
    };

    socket.onopen = authenticate ? () => {
      if (!ownsSocket()) return;
      try { socket.send(JSON.stringify({ type: "authenticate", token: current.code.hostToken })); }
      catch { signalingFailed(); }
    } : null;
    socket.onmessage = event => {
      if (!ownsSocket()) return;
      dispatchCodeAssistHostMessage(event.data, current.code.id, current.peer, () => {
        if (!current.signalingReady) return;
        setControllerName("协助者正在连接");
        void activate(current);
      }, reason => {
        const ended = signalEndStates[reason];
        void stop(ended.reason, ended.notice).catch(() => undefined);
      }, available => {
        current.peerConnected = available;
        current.peer?.setPeerSignalingAvailable(available);
      }, () => {
        if (!isLive(current) || current.signalingReady) return;
        current.signalingReady = true;
        if (current.readyTimer !== undefined) {
          clearTimeout(current.readyTimer);
          current.readyTimer = undefined;
        }
        if (mounted.current) {
          setCode(current.code);
          setBusy(false);
          setWaitingForReady(false);
        }
      });
    };
    socket.onerror = () => signalingFailed();
    socket.onclose = event => signalingFailed(event.code);
  }

  function recoverSocket(current: RunningAssist, failedSocket: WebSocket, generation: number): Promise<void> {
    if (!isLive(current) || current.socket !== failedSocket || current.socketGeneration !== generation) return Promise.resolve();
    if (current.recoveryPromise) return current.recoveryPromise;
    const peer = current.peer;
    if (current.recoveryAttempted || !peer) {
      void stop("Connection lost", connectionLostNotice).catch(() => undefined);
      return Promise.resolve();
    }

    current.recoveryAttempted = true;
    current.recoverySocketAttached = false;
    const deadline = Date.now() + DIRECT_HOST_SIGNALING_RECOVERY_MS;
    current.recoveryDeadline = deadline;

    // Ignore any late callbacks from the failed socket before closing it. The
    // server may still have this role in its hub; resume authenticates and
    // replaces that socket atomically without creating a second authorization.
    current.socketGeneration++;
    failedSocket.onopen = null;
    failedSocket.onclose = null;
    failedSocket.onerror = null;
    failedSocket.onmessage = null;
    try { failedSocket.close(); } catch { /* It may already be closing. */ }

    if (!peer.suspendSignaling()) {
      void stop("Connection lost", connectionLostNotice).catch(() => undefined);
      return Promise.resolve();
    }
    setControllerName("协助者连接暂时中断，正在恢复");
    const recoveryAbortController = new AbortController();
    current.recoveryAbortController = recoveryAbortController;

    const recovery = (async () => {
      if (!await peer.waitForSignalingSuspension()) throw new Error("code_assist_input_release_failed");
      if (!isLive(current) || switchRequested.current || Date.now() >= deadline) throw new Error("code_assist_resume_expired");

      await retrySignalingResume(deadline, timeoutMs => {
        if (!isLive(current) || switchRequested.current || Date.now() >= deadline) {
          throw new Error("code_assist_resume_expired");
        }
        const replacement = new WebSocket(signaling.wsURL(current.code.id, "host"));
        current.socket = replacement;
        current.socketGeneration++;
        return waitForDirectHostResume(replacement, current.code.id, current.code.hostToken, timeoutMs, peerConnected => {
          if (!isLive(current) || switchRequested.current || Date.now() >= deadline || current.socket !== replacement) return false;
          if (!peer.replaceSignalingSocket(replacement)) return false;
          peer.setPeerSignalingAvailable(peerConnected);
          current.recoverySocketAttached = true;
          bindSocket(current, replacement, false);
          return true;
        }, recoveryAbortController.signal);
      }, 100, 1_000, () => isLive(current) && !switchRequested.current, recoveryAbortController.signal);

      if (!isLive(current) || switchRequested.current || Date.now() >= deadline || current.socket.readyState !== WebSocket.OPEN) {
        throw new Error("code_assist_resume_expired");
      }
      peer.resumeSignaling();
    })();
    current.recoveryPromise = recovery;
    void recovery.catch(error => {
      if (!isLive(current)) return;
      if (error instanceof Error && error.message === "direct_host_resume_rejected") {
        stopAfterAuthenticationRejection();
        return;
      }
      const serviceClosed = error instanceof Error && error.message === "direct_host_resume_service_unavailable";
      void stop("Connection recovery failed", serviceClosed ? serviceClosedNotice : connectionLostNotice).catch(() => undefined);
    }).finally(() => {
      if (current.recoveryPromise === recovery) current.recoveryPromise = undefined;
      if (current.recoveryAbortController === recoveryAbortController) current.recoveryAbortController = undefined;
      current.recoverySocketAttached = false;
    });
    return recovery;
  }

  async function activate(current: RunningAssist) {
    if (current.activating || current.stopped || running.current !== current) return;
    current.activating = true;
    try {
      const captureModulePromise = import("./nativeCapture.ts");
      void captureModulePromise.catch(() => undefined);
      const iceServerPreload = preloadIceConfiguration(signal =>
        signaling.iceConfiguration(latestAuth.current.accessToken, signal));
      current.iceServerPreload = iceServerPreload;
      let initialIceServerLoad = true;
      current.authorization = invoke<{ controllerToken: string; expiresAt: string }>("accept_code_capture", {
        serverUrl: signaling.serviceURL(), sessionId: current.code.id,
        hostToken: current.code.hostToken, requestId: current.requestId
      });
      let accepted: { controllerToken: string; expiresAt: string };
      try { accepted = await current.authorization; }
      finally { current.authorization = undefined; }
      if (current.stopped || running.current !== current) {
        await invoke<void>("clear_direct_capture", { requestId: current.requestId });
        return;
      }
      displaySessionTokenRef.current = accepted.controllerToken;
      const { startNativeStream } = await captureModulePromise;
      if (current.stopped || running.current !== current) {
        await invoke<void>("clear_direct_capture", { requestId: current.requestId });
        return;
      }
      current.captureStart = startNativeStream(accepted.controllerToken, () => {
        void stop(
          "Capture stopped",
          "屏幕采集已中断，本次共享和远程输入已停止。请检查被控桌面状态，再重新生成操控码；不会自动重连。"
        ).catch(() => undefined);
      }, (summary: CaptureTimingSummary) => current.peer?.setCaptureTiming(summary));
      let capture: Awaited<ReturnType<typeof startNativeStream>>;
      try { capture = await current.captureStart; }
      finally { current.captureStart = undefined; }
      if (current.stopped || running.current !== current) {
        capture.stop();
        await invoke<void>("clear_direct_capture", { requestId: current.requestId });
        return;
      }
      current.capture = capture;
      const gate = new InputEventGate(accepted.controllerToken, () => !current.stopped && running.current === current);
      current.inputGate = gate;
      const callbacks: PeerCallbacks = {
        onCaptureFrameRate: fps => current.capture?.setFrameRate(fps),
        onSharedDisplayCaptureFrameRate: (slotId,fps) => current.sharedCaptures?.get(slotId)?.setFrameRate(fps),
        onDisplaySwitchSupport: supported => {
          if (isLive(current)) setDisplayPickerSupported(supported);
        },
        onDisplayPresented: async ({ epoch }) => {
          if (!isLive(current)) throw new Error("display_session_unavailable");
          await invoke<void>("confirm_display_switch", { sessionToken: accepted.controllerToken, inputEpoch: epoch });
        },
        onClipboardText: (text, requestId) => {
          if (!isLive(current)) return;
          latestClipboardProposalIdRef.current = requestId;
          setClipboardProposal({ text, requestId });
          setClipboardProposalNotice("");
        },
        onClipboardTextSupport: supported => {
          if (!isLive(current)) return;
          clipboardTextSupportedRef.current = supported;
          setClipboardTextSupported(supported);
          if (!supported) {
            clearClipboardRequestTimer();
            latestClipboardRequestIdRef.current = null;
            setClipboardResult("");
          }
        },
        onClipboardTextStatus: status => {
          if (!isLive(current)) return;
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
          setClipboardResult(clipboardStatusMessage(status, "协助者"));
        },
        onFileTransferSupport: supported => {
          if (!isLive(current)) return;
          fileTransferSupportedRef.current = supported;
          setFileTransferSupported(supported);
        },
        onFileOffer: offer => {
          if (!isLive(current)) return;
          setFileOffer(offer);
          setFileProgress(previous => [...previous.filter(item => !(item.requestId === offer.requestId && item.requester === offer.requester)), { ...offer, direction: "incoming", status: "offered", transferredBytes: 0 }]);
        },
        onFileTransferProgress: progress => {
          if (!isLive(current)) return;
          setFileProgress(previous => [...previous.filter(item => !(item.requestId === progress.requestId && item.requester === progress.requester)), progress].slice(-8));
          if (["declined", "cancelled", "expired", "failed", "completed"].includes(progress.status))
            setFileOffer(currentOffer => currentOffer?.requestId === progress.requestId && currentOffer.requester === progress.requester ? null : currentOffer);
        },
        onFileReceived: file => {
          if (!isLive(current) || receivedFileRef.current) return false;
          receivedFileRef.current = file;
          setReceivedFile(file);
          return true;
        },
        onFileResendRequest: offer => {
          if (!isLive(current)) return;
          setFileResendRequest(offer);
        },
        onConnectionStatus: status => {
          if (!isLive(current)) return;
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
          if (status === "recovering" && !current.stopped && running.current === current) {
            setControllerName("协助者连接暂时中断，正在恢复");
          }
          if (status === "connected" && !current.stopped && running.current === current) {
            current.recoveryDeadline = undefined;
            current.recoveryAttempted = false;
            current.recorder?.connected();
            setControllerName("协助者已连接，本码已使用");
            onActivity(current.activityOwner, true);
          }
        },
        onFailure: () => { if (isLive(current)) void stop("Connection lost", connectionLostNotice).catch(() => undefined); }
      };
      const peer = new HostPeer(current.code.id, current.code.hostToken, current.socket, [], callbacks, { gameInput: true, inputSessionToken: accepted.controllerToken, loadIceServers: () => {
        const forceRefresh = !initialIceServerLoad;
        initialIceServerLoad = false;
        return loadIceServersWithinNegotiationWindow(iceServerPreload, NEGOTIATION_TIMEOUT_MS, forceRefresh);
      } });
      current.peer = peer;
      peer.setPeerSignalingAvailable(current.peerConnected);
      await peer.start(capture.stream, gate);
      if (isLive(current)) registerHostVoicePeer(peer);
      if (mounted.current && !current.stopped && running.current === current) setBusy(false);
    } catch {
      if (isLive(current)) {
        void stop("Connection failed", "操控码连接准备失败，请重新生成操控码后再试。").catch(() => undefined);
      }
    }
  }

  async function start() {
    if (!canStartCodeAssistSession(
      nativeDesktop,
      running.current !== null,
      starting.current,
      switchRequested.current,
      pendingCleanup.current !== null,
    )) return;
    starting.current = true;
    clearFileTransferState();
    setClipboardProposal(null);
    setClipboardProposalNotice("");
    latestClipboardProposalIdRef.current = null;
    resetClipboardSendState();
    setBusy(true);
    setError("");
    const work = (async () => {
      try {
        const created = await signaling.createCodeSession(latestAuth.current.accessToken);
        if (!mounted.current || switchRequested.current) {
          await signaling.disconnect(created.id, created.hostToken).catch(() => undefined);
          return;
        }
        let socket: WebSocket;
        try {
          socket = new WebSocket(signaling.wsURL(created.id, "host"));
        } catch {
          await signaling.disconnect(created.id, created.hostToken).catch(() => undefined);
          throw new Error("host_signaling_socket_unavailable");
        }
        const current: RunningAssist = {
          code: created, requestId: crypto.randomUUID(), activityOwner: Symbol("code-assist-session"), socket,
          socketGeneration: 0, peerConnected: false, stopped: false, activating: false,
          signalingReady: false,
          recorder: createSessionRecorder("share", onRecord)
        };
        running.current = current;
        setWaitingForReady(true);
        onSharing(current.activityOwner, true);
        bindSocket(current, socket, true);
        current.readyTimer = setTimeout(() => {
          if (isLive(current) && !current.signalingReady) {
            void stop("Signaling readiness timed out", connectionLostNotice).catch(() => undefined);
          }
        }, DIRECT_HOST_SIGNALING_RECOVERY_MS);
      } catch {
        if (mounted.current) {
          setBusy(false);
          setError("无法生成操控码，请检查服务是否在线并重新登录。");
        }
      } finally {
        starting.current = false;
      }
    })();
    startFlight.current = work;
    try { await work; }
    finally { if (startFlight.current === work) startFlight.current = null; }
  }

  const stopForServerSwitch = useCallback(async () => {
    switchRequested.current = true;
    serverSwitchStopInFlight.current = true;
    try {
      await startFlight.current?.catch(() => undefined);
      const current = running.current;
      if (current) await stopRef.current("Server switching").catch(() => undefined);
      await pendingCleanup.current?.catch(() => undefined);

      const stopped = running.current;
      if (stopped?.stopped) {
        try {
          await invoke<void>("clear_direct_capture", { requestId: stopped.requestId });
        } catch {
          throw new Error("native_capture_clear_failed");
        }
        if (pendingCleanup.current === stopped.cleanup) pendingCleanup.current = null;
        finishStoppedSession(stopped);
      } else if (pendingCleanup.current) {
        throw new Error("native_capture_clear_failed");
      }
      switchRequested.current = false;
    } finally {
      serverSwitchStopInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearClipboardRequestTimer();
      clipboardTextSupportedRef.current = false;
      latestClipboardRequestIdRef.current = null;
      latestClipboardProposalIdRef.current = null;
      void stop("Closed").catch(() => undefined);
    };
  }, []);
  function clearClipboardProposal() {
    latestClipboardProposalIdRef.current = null;
    setClipboardProposal(null);
    setClipboardProposalNotice("");
  }

  function respondClipboardProposal(requestId: number, decision: ClipboardTextDecision) {
    return running.current?.peer?.respondToClipboardText(requestId, decision) ?? false;
  }

  async function setRemoteInputPaused(paused: boolean): Promise<boolean> {
    const current = running.current;
    if (!current || !isLive(current) || !current.inputGate || !current.peer) return false;
    if (current.hostInputPaused === paused) return true;
    if (paused) {
      current.hostInputPaused = true;
      setHostInputPaused(true);
      try {
        await current.inputGate.setHostPaused(true);
      } catch {
        current.hostInputPaused = false;
        if (mounted.current) setHostInputPaused(false);
        return false;
      }
      if (!isLive(current)) return false;
      current.peer.setHostInputPaused(true);
      return true;
    }
    try {
      await current.inputGate.setHostPaused(false);
    } catch {
      return false;
    }
    current.hostInputPaused = false;
    if (mounted.current) setHostInputPaused(false);
    if (isLive(current)) current.peer.setHostInputPaused(false);
    return true;
  }

  return { code, busy, waitingForReady, recovering, controllerName, error, hostInputPaused, setRemoteInputPaused, clipboardProposal, clipboardProposalNotice, clipboardTextSupported, clipboardResult, sendClipboardText, clearClipboardProposal, respondClipboardProposal, displayPickerSupported, listDisplays, selectDisplay, shareAdditionalDisplay, stopAdditionalDisplay, fileTransferSupported, fileOffer, fileProgress, fileResendRequest, receivedFile, sendFile, acceptFileTransfer, declineFileTransfer, cancelFileTransfer, requestFileResend, clearFileResendRequest, clearReceivedFile, start, stop, stopForServerSwitch };
}
