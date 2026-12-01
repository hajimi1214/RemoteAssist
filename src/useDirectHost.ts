import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { AuthResult, Device, DirectPending, SignalingClient } from "./signaling";
import { HostPeer } from "./webrtc";
import type { SignalMessage } from "./webrtc";
import { InputEventGate } from "./inputEvents";
import { startNativeStream } from "./nativeCapture";
import type { CaptureTimingSummary } from "./captureTiming";
import type { VideoTelemetry } from "./videoTelemetry";
import { nativeDesktop } from "./platform";

type RunningSession = {
  pending: DirectPending;
  requestId: string;
  socket: WebSocket;
  peer?: HostPeer;
  capture?: { stop: () => void };
  authorization?: Promise<{ controllerToken: string; expiresAt: string }>;
  captureStart?: ReturnType<typeof startNativeStream>;
  cleanup?: Promise<void>;
  cancelReady?: () => void;
  stopped: boolean;
};

/** Account/device authorization happens independently inside the native accept command. */
export function useDirectHost(auth: AuthResult | null, device: Device | null, signaling: SignalingClient, enabled = true) {
  const [state, setState] = useState({ active: false, name: "", error: "" });
  const [telemetry, setTelemetry] = useState<VideoTelemetry | null>(null);
  const latest = useRef(auth); latest.current = auth;
  const stopRef = useRef<() => Promise<void>>(async () => {});
  const activeRequestId = useRef<string | undefined>(undefined);
  const switchingRef = useRef(false);
  const nativeClearFailedRef = useRef(false);
  const nativeClearPendingRef = useRef(false);
  const pendingCleanupRef = useRef<Promise<void> | null>(null);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    setState({active:false,name:"",error:""});
    setTelemetry(null);
    if (!nativeDesktop || !enabled || !auth || !device || paused) return;
    switchingRef.current = false;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: RunningSession | undefined;
    let captureTiming: CaptureTimingSummary | undefined;
    const live = (session: RunningSession) => !disposed && !session.stopped && current === session;
    const stop = (session: RunningSession | undefined = current): Promise<void> => {
      if (!session) return Promise.resolve();
      if (session.stopped) return session.cleanup ?? Promise.resolve();
      session.stopped = true;
      nativeClearPendingRef.current = true;
      session.cancelReady?.(); session.cancelReady = undefined;
      session.peer?.close(); session.capture?.stop();
      session.socket.onclose = null; session.socket.onerror = null; session.socket.onmessage = null; session.socket.close();
      // Clear once immediately to invalidate in-flight authorization, then wait
      // for authorization/capture setup to settle and clear again.
      const clearNativeCapture = (async () => {
        await invoke<void>("clear_direct_capture", { requestId: session.requestId }).catch(() => undefined);
        await session.authorization?.catch(() => undefined);
        if (session.captureStart) {
          try { (await session.captureStart).stop(); } catch { /* Startup failure already stops its resources. */ }
        }
        await invoke<void>("clear_direct_capture", { requestId: session.requestId });
        if (activeRequestId.current === session.requestId) activeRequestId.current = undefined;
        nativeClearPendingRef.current = false;
        nativeClearFailedRef.current = false;
        if (!disposed) setState(previous => ({ ...previous, active: false, name: "" }));
      })().catch(error => {
        nativeClearFailedRef.current = true;
        if (!disposed) setState(previous => ({ ...previous, error: "无法安全释放远程输入，请重试结束连接。" }));
        throw error;
      });
      session.cleanup = clearNativeCapture;
      pendingCleanupRef.current = clearNativeCapture;
      void clearNativeCapture.then(() => {
        if (pendingCleanupRef.current === clearNativeCapture) pendingCleanupRef.current = null;
      }, () => undefined);
      void signaling.disconnect(session.pending.id, session.pending.hostToken).catch(() => {});
      if (current === session) {
        current = undefined;
        setTelemetry(null);
      }
      return clearNativeCapture;
    };
    stopRef.current = () => stop();
    const stopInBackground = (session?: RunningSession) => { void stop(session).catch(() => undefined); };
    const fail = (session: RunningSession, message: string) => {
      if (live(session)) setState(previous => ({ ...previous, error: message }));
      stopInBackground(session);
    };
    const begin = async (pending: DirectPending) => {
      if (disposed || switchingRef.current || nativeClearFailedRef.current || current) return;
      const socket = new WebSocket(signaling.wsURL(pending.id, "host"));
      const session: RunningSession = { pending, requestId: crypto.randomUUID(), socket, stopped: false };
      current = session;
      activeRequestId.current = session.requestId;
      setState({ active: true, name: pending.controllerDeviceName, error: "" });
      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("device_handshake_timeout")), 12_000);
          const settle = (error?: Error) => {
            clearTimeout(timeout); session.cancelReady = undefined;
            if (error) reject(error); else resolve();
          };
          session.cancelReady = () => settle(new Error("device_cancelled"));
          socket.onopen = () => { if (live(session)) socket.send(JSON.stringify({ type: "authenticate", token: pending.hostToken })); };
          socket.onerror = () => settle(new Error("device_communication_failed"));
          socket.onclose = () => settle(new Error("device_disconnected"));
          socket.onmessage = event => {
            try {
              const message = JSON.parse(event.data) as SignalMessage;
              if (message.sessionId !== pending.id) return;
              if (message.type === "ready") settle();
              else if (["disconnect", "expired", "rejected"].includes(message.type)) settle(new Error("device_disconnected"));
            } catch { settle(new Error("invalid_device_message")); }
          };
        });
        if (!live(session) || !latest.current) return;
        session.authorization = invoke<{ controllerToken: string; expiresAt: string }>("accept_direct_capture", {
          serverUrl: signaling.serviceURL(), accessToken: latest.current.accessToken,
          deviceId: device.id, sessionId: pending.id, hostToken: pending.hostToken, requestId: session.requestId
        });
        let result: { controllerToken: string; expiresAt: string };
        try { result = await session.authorization; }
        finally { session.authorization = undefined; }
        if (!live(session)) { await invoke<void>("clear_direct_capture", { requestId: session.requestId }); return; }
        let peer: HostPeer | undefined;
        session.captureStart = startNativeStream(result.controllerToken, () => fail(session, "屏幕采集已中断，请重新连接。"), (summary: CaptureTimingSummary) => {
          if (!live(session)) return;
          captureTiming = summary;
          peer?.setCaptureTiming(summary);
          setTelemetry(previous => previous ? { ...previous, captureTiming: summary } : previous);
        });
        let source: Awaited<ReturnType<typeof startNativeStream>>;
        try { source = await session.captureStart; }
        finally { session.captureStart = undefined; }
        if (!live(session)) { source.stop(); return; }
        session.capture = source;
        const gate = new InputEventGate(result.controllerToken, () => live(session));
        peer = new HostPeer(pending.id, pending.hostToken, socket, [], {
          onCaptureFrameRate: source.setFrameRate,
          onTelemetry: sample => { if (live(session)) setTelemetry({ ...sample, captureTiming }); },
          onFailure: () => fail(session, "连接已中断，可重新进入设备。")
        }, { preference: "auto", gameInput: device.osName === "Windows", loadIceServers: () => signaling.iceServers(latest.current!.accessToken) });
        session.peer = peer;
        socket.onclose = () => stopInBackground(session); socket.onerror = () => stopInBackground(session);
        socket.onmessage = event => {
          if (!live(session)) return;
          let message: SignalMessage;
          try { message = JSON.parse(event.data) as SignalMessage; } catch { stopInBackground(session); return; }
          if (message.sessionId !== pending.id) return;
          if (["disconnect", "expired", "rejected"].includes(message.type)) { stopInBackground(session); return; }
          void peer.handleSignal(message);
        };
        await peer.start(source.stream, gate);
      } catch {
        fail(session, "设备连接准备失败。请确认电脑桌面已解锁且新版服务在线。");
      }
    };
    const poll = async () => {
      try {
        if (!switchingRef.current && !nativeClearFailedRef.current && !nativeClearPendingRef.current && !current && latest.current) {
          const pending = await signaling.incomingDevices(latest.current.accessToken, device.id);
          if (!disposed && !switchingRef.current && !nativeClearFailedRef.current && !nativeClearPendingRef.current && !current && pending.length) void begin(pending[0]);
        }
      } catch { /* The native lease and session websocket remain fail-closed. */ }
      finally { if (!disposed) timer = setTimeout(() => void poll(), 2500); }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); stopInBackground(); };
  }, [auth?.user.id, device?.id, paused, signaling, enabled]);

  async function stopForServerSwitch() {
    switchingRef.current = true;
    setPaused(true);
    await stopRef.current().catch(() => undefined);
    await pendingCleanupRef.current?.catch(() => undefined);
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
    const requestId = activeRequestId.current;
    if ((nativeClearFailedRef.current || nativeClearPendingRef.current) && requestId) {
      try {
        await invoke<void>("clear_direct_capture", { requestId });
        if (activeRequestId.current === requestId) activeRequestId.current = undefined;
        nativeClearPendingRef.current = false;
        nativeClearFailedRef.current = false;
        switchingRef.current = false;
        setPaused(false);
      } catch {
        setState(previous => ({ ...previous, error: "无法安全释放远程输入，请重试。" }));
      }
      return;
    }
    if (nativeClearFailedRef.current || nativeClearPendingRef.current) {
      setState(previous => ({ ...previous, error: "无法确认远程输入已释放，请重新启动应用后再试。" }));
      return;
    }
    switchingRef.current = false;
    setPaused(false);
  }

  return {
    ...state,
    telemetry,
    paused,
    pause: () => {
      switchingRef.current = true;
      setPaused(true);
      void stopRef.current().catch(() => undefined);
    },
    resume,
    stopForServerSwitch,
  };
}
