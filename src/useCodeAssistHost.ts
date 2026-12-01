import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { AuthResult, Device, SignalingClient } from "./signaling";
import { HostPeer, type SignalMessage } from "./webrtc";
import { InputEventGate } from "./inputEvents";
import { startNativeStream } from "./nativeCapture";
import type { CaptureTimingSummary } from "./captureTiming";
import { nativeDesktop } from "./platform";
import { createSessionRecorder } from "./sessionJournal";
import type { SessionSummary } from "./sessionJournal";

type CodeSession = { id: string; code: string; hostToken: string; expiresAt: string };
type RunningAssist = {
  code: CodeSession;
  requestId: string;
  socket: WebSocket;
  peer?: HostPeer;
  capture?: { stop: () => void };
  authorization?: Promise<{ controllerToken: string; expiresAt: string }>;
  captureStart?: ReturnType<typeof startNativeStream>;
  cleanup?: Promise<void>;
  stopped: boolean;
  activating: boolean;
  recorder?: ReturnType<typeof createSessionRecorder>;
};

export function useCodeAssistHost(
  auth: AuthResult,
  device: Device,
  signaling: SignalingClient,
  onActivity: (active: boolean) => void,
  onSharing: (active: boolean) => void,
  onRecord: (record: SessionSummary) => void
) {
  const latestAuth = useRef(auth);
  latestAuth.current = auth;
  const mounted = useRef(true);
  const starting = useRef(false);
  const startFlight = useRef<Promise<void> | null>(null);
  const switchRequested = useRef(false);
  const running = useRef<RunningAssist | null>(null);
  const pendingCleanup = useRef<Promise<void> | null>(null);
  const [code, setCode] = useState<CodeSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [controllerName, setControllerName] = useState("");
  const [error, setError] = useState("");

  function finishStoppedSession(current: RunningAssist) {
    if (running.current === current) running.current = null;
    if (mounted.current) {
      setCode(null);
      setControllerName("");
      setBusy(false);
    }
    onSharing(false);
    onActivity(false);
  }

  function stop(reason = "Stopped by host"): Promise<void> {
    const current = running.current;
    if (!current) return pendingCleanup.current ?? Promise.resolve();
    if (current.stopped) return current.cleanup ?? Promise.resolve();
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
      if (mounted.current) setError("无法安全释放远程输入，请重试结束本次远程协助。");
      onActivity(false);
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
          if (status === "connected") {
            current.recorder?.connected();
            setControllerName("协助者已连接，本码已使用");
            onActivity(true);
          }
        },
        onFailure: () => { void stop("Connection lost").catch(() => undefined); }
      }, { gameInput: true, loadIceServers: () => signaling.iceServers(latestAuth.current.accessToken) });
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
    if (!nativeDesktop || running.current || starting.current || switchRequested.current) return;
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
          code: created, requestId: crypto.randomUUID(), socket,
          stopped: false, activating: false,
          recorder: createSessionRecorder("share", onRecord)
        };
        running.current = current;
        setCode(created);
        onSharing(true);
        socket.onopen = () => {
          if (running.current === current && !current.stopped) socket.send(JSON.stringify({ type: "authenticate", token: created.hostToken }));
        };
        socket.onmessage = event => {
          let message: SignalMessage;
          try { message = JSON.parse(event.data) as SignalMessage; } catch { void stop("Invalid signaling message").catch(() => undefined); return; }
          if (message.sessionId !== created.id || current.stopped) return;
          if (message.type === "ping") {
            setControllerName("协助者正在连接");
            void activate(current);
          } else if (["disconnect", "expired", "rejected"].includes(message.type)) {
            void stop(message.type === "expired" ? "Session expired" : "Stopped by controller").catch(() => undefined);
          }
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
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; void stop("Closed").catch(() => undefined); };
  }, []);
  return { code, busy, controllerName, error, start, stop, stopForServerSwitch };
}
