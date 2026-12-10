import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { AuthResult, Device, SignalingClient } from "./signaling";
import { HostPeer } from "./webrtc";
import { InputEventGate } from "./inputEvents";
import { dispatchCodeAssistHostMessage } from "./codeAssistHostSignals";
import { startNativeStream } from "./nativeCapture";
import type { CaptureTimingSummary } from "./captureTiming";
import { nativeDesktop } from "./platform";
import { createSessionRecorder } from "./sessionJournal";
import type { SessionSummary } from "./sessionJournal";
import {
  canClearCodeAssistSwitchRequest,
  canStartCodeAssistSession,
  finishCurrentSession,
  retryAfterCleanupFailure,
} from "./sessionLifecycle";

type CodeSession = { id: string; code: string; hostToken: string; expiresAt: string };
type RunningAssist = {
  code: CodeSession;
  requestId: string;
  activityOwner: symbol;
  socket: WebSocket;
  peer?: HostPeer;
  capture?: { stop: () => void };
  authorization?: Promise<{ controllerToken: string; expiresAt: string }>;
  captureStart?: ReturnType<typeof startNativeStream>;
  cleanup?: Promise<void>;
  cleanupRetry?: Promise<void>;
  stopped: boolean;
  activating: boolean;
  recorder?: ReturnType<typeof createSessionRecorder>;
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
  const running = useRef<RunningAssist | null>(null);
  const pendingCleanup = useRef<Promise<void> | null>(null);
  const [code, setCode] = useState<CodeSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [controllerName, setControllerName] = useState("");
  const [error, setError] = useState("");

  function finishStoppedSession(current: RunningAssist) {
    finishCurrentSession(running.current, current, () => {
      running.current = null;
      if (mounted.current) {
        setCode(null);
        setControllerName("");
        setBusy(false);
        setError("");
      }
      onSharing(current.activityOwner, false);
      onActivity(current.activityOwner, false);
      if (canClearCodeAssistSwitchRequest(serverSwitchStopInFlight.current, !!pendingCleanup.current)) {
        switchRequested.current = false;
      }
    });
  }

  function stop(reason = "Stopped by host"): Promise<void> {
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
    current.recorder?.finish(reason);
    current.peer?.close();
    current.capture?.stop();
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
      finishStoppedSession(current);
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

  async function activate(current: RunningAssist) {
    if (current.activating || current.stopped || running.current !== current) return;
    current.activating = true;
    try {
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
      current.captureStart = startNativeStream(accepted.controllerToken, () => { void stop("Capture stopped").catch(() => undefined); }, (summary: CaptureTimingSummary) => current.peer?.setCaptureTiming(summary));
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
      const peer = new HostPeer(current.code.id, current.code.hostToken, current.socket, [], {
        onCaptureFrameRate: capture.setFrameRate,
        onConnectionStatus: status => {
          if (status === "recovering" && !current.stopped && running.current === current) {
            setControllerName("协助者连接暂时中断，正在恢复");
          }
          if (status === "connected" && !current.stopped && running.current === current) {
            current.recorder?.connected();
            setControllerName("协助者已连接，本码已使用");
            onActivity(current.activityOwner, true);
          }
        },
        onFailure: () => { void stop("Connection lost").catch(() => undefined); }
      }, { gameInput: true, inputSessionToken: accepted.controllerToken, loadIceServers: () => signaling.iceServers(latestAuth.current.accessToken) });
      current.peer = peer;
      await peer.start(capture.stream, gate);
      if (mounted.current && !current.stopped && running.current === current) setBusy(false);
    } catch {
      if (running.current === current && !current.stopped) {
        setError("操控码连接准备失败，请重新生成操控码后再试。");
        void stop("Connection failed").catch(() => undefined);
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
    setBusy(true);
    setError("");
    const work = (async () => {
      try {
        const created = await signaling.createCodeSession(latestAuth.current.accessToken);
        if (!mounted.current || switchRequested.current) {
          await signaling.disconnect(created.id, created.hostToken).catch(() => undefined);
          return;
        }
        const socket = new WebSocket(signaling.wsURL(created.id, "host"));
        const current: RunningAssist = {
          code: created, requestId: crypto.randomUUID(), activityOwner: Symbol("code-assist-session"), socket,
          stopped: false, activating: false,
          recorder: createSessionRecorder("share", onRecord)
        };
        running.current = current;
        setCode(created);
        onSharing(current.activityOwner, true);
        socket.onopen = () => {
          if (running.current === current && !current.stopped) socket.send(JSON.stringify({ type: "authenticate", token: created.hostToken }));
        };
        socket.onmessage = event => {
          if (running.current !== current || current.stopped) return;
          dispatchCodeAssistHostMessage(event.data, created.id, current.peer, () => {
            setControllerName("协助者正在连接");
            void activate(current);
          }, reason => {
            const stopReason = reason === "invalid"
              ? "Invalid signaling message"
              : reason === "suspended"
                ? "Signaling connection interrupted"
                : "Stopped by controller";
            void stop(stopReason).catch(() => undefined);
          });
        };
        socket.onerror = () => {
          if (running.current === current) {
            setError("信令连接失败，请检查服务地址和网络。");
            void stop("Connection failed").catch(() => undefined);
          }
        };
        socket.onclose = () => { if (running.current === current) void stop("Connection lost").catch(() => undefined); };
        setBusy(false);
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

  async function stopForServerSwitch() {
    switchRequested.current = true;
    serverSwitchStopInFlight.current = true;
    try {
      await startFlight.current?.catch(() => undefined);
      const current = running.current;
      if (current) await stop("Server switching").catch(() => undefined);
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
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; void stop("Closed").catch(() => undefined); };
  }, []);
  return { code, busy, controllerName, error, start, stop, stopForServerSwitch };
}
