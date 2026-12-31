import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { HostPeer, VoiceSource } from "./webrtc";
import { RemoteAudioPlayback, RemoteAudioPlaybackAttemptGate } from "./remoteAudioPlayback";
import { activeMicrophoneIsMissing, browserMicrophonePreferenceStorage, listAudioInputChoices, microphoneConstraints, readPreferredMicrophoneId, writePreferredMicrophoneId, type AudioInputChoice } from "./microphoneDevices";
import { activeAudioOutputIsMissing, browserAudioOutputPreferenceStorage, clearPreferredAudioOutput, describeCurrentAudioOutput, readPreferredAudioOutput, writePreferredAudioOutput, type AudioOutputPreference } from "./audioOutputPreference";
import { takeDisplayAudioTrack } from "./displayAudioSource";
import { startNativeSystemAudio, systemAudioFailureMessage, type NativeSystemAudioSession } from "./nativeSystemAudio";
import { nativeDesktop } from "./platform";
import { browserSystemAudioVolumeStorage, readSystemAudioVolume, writeSystemAudioVolume } from "./systemAudioVolume";
import { MANUAL_RECOVERY_SAFETY_COPY, recoveryOperationLiveRegion } from "./recoveryOperationStatus";

const REMOTE_AUDIO_VOLUME_KEY = "remoteassist.remoteAudioVolume";

function readRemoteAudioVolume(): number {
  try {
    const raw = window.localStorage.getItem(REMOTE_AUDIO_VOLUME_KEY);
    if (raw === null) return 1;
    if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(raw)) return 1;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
  } catch {
    return 1;
  }
}

function persistRemoteAudioVolume(value: number): void {
  try {
    window.localStorage.setItem(REMOTE_AUDIO_VOLUME_KEY, String(value));
  } catch {
  }
}

let hostVoicePeer: HostPeer | null = null;
const hostVoiceListeners = new Set<() => void>();

function subscribeHostVoicePeer(listener: () => void) {
  hostVoiceListeners.add(listener);
  return () => hostVoiceListeners.delete(listener);
}

function getHostVoicePeer() {
  return hostVoicePeer;
}

export function registerHostVoicePeer(peer: HostPeer) {
  hostVoicePeer = peer;
  for (const listener of hostVoiceListeners) listener();
}

export function unregisterHostVoicePeer(peer: HostPeer) {
  if (hostVoicePeer !== peer) return;
  hostVoicePeer = null;
  for (const listener of hostVoiceListeners) listener();
}

function microphoneFailure(error: unknown, hasSelectedDevice: boolean) {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "麦克风权限未获准或当前 WebView 不允许使用。请检查系统/WebView 权限后手动重试；应用不会自动批准权限或重试。";
  if (hasSelectedDevice && (name === "NotFoundError" || name === "OverconstrainedError"))
    return "所选麦克风当前不可用；请刷新输入设备列表或手动选择系统默认麦克风后重试。";
  if (name === "InvalidModificationError")
    return "浏览器拒绝在已协商的音频通道中启用此麦克风；未发起重协商。请结束会话并手动重新连接后再试。";
  return "无法开启麦克风语音分享。请检查麦克风设备与权限后手动重试。";
}

function displayAudioFailure(error: unknown) {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "未获准选择窗口或屏幕音频；请在浏览器/WebView 提示中手动允许后重试。应用不会自动批准或重试。";
  if (name === "InvalidModificationError")
    return "浏览器拒绝在已协商的音频通道中启用所选音频；未发起重协商。请结束会话并手动重新连接。";
  if (error instanceof Error && error.message === "display_audio_unavailable")
    return "当前浏览器/WebView 没有返回可用音频轨道；请重新点击并在选择器中启用共享音频。";
  return "无法开启所选窗口或屏幕音频。请检查 WebView 支持和系统音频选项后手动重试。";
}

function systemAudioFailure(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  return systemAudioFailureMessage(code);
}

function outputDeviceFailure(error: unknown) {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "系统或 WebView 未允许更换音频输出；当前输出不变，可在权限允许后手动重试。";
  if (name === "NotFoundError" || name === "AbortError")
    return "所选音频输出不可用或切换失败；当前输出不变，可手动重试。";
  return "无法选择音频输出设备；当前输出不变，可手动重试。";
}

type SelectAudioOutputMediaDevices = MediaDevices & {
  selectAudioOutput?: () => Promise<MediaDeviceInfo>;
};

export function HostVoiceShare() {
  const peer = useSyncExternalStore(subscribeHostVoicePeer, getHostVoicePeer, getHostVoicePeer);
  const peerRef = useRef(peer);
  peerRef.current = peer;
  const generation = useRef(0);
  const voiceTrackCleanup = useRef<(() => void) | null>(null);
  const systemVolumeControl = useRef<NativeSystemAudioSession["setGainPercent"] | null>(null);
  const [state, setState] = useState<"off" | "requesting" | "on" | "muted" | "stopping" | "error">("off");
  const [audioSource, setAudioSource] = useState<"microphone" | "display" | "system" | null>(null);
  const audioSourceRef = useRef(audioSource);
  audioSourceRef.current = audioSource;
  const [sourceTemporarilyMuted, setSourceTemporarilyMuted] = useState(false);
  const [requestedSource, setRequestedSource] = useState<"microphone" | "display" | "system">("microphone");
  const [message, setMessage] = useState("麦克风语音分享默认关闭。");
  const [systemVolumePercent, setSystemVolumePercent] = useState(() => readSystemAudioVolume(browserSystemAudioVolumeStorage()));
  const [microphoneInputs, setMicrophoneInputs] = useState<AudioInputChoice[]>([]);
  const [selectedMicrophoneId, setSelectedMicrophoneId] = useState(() =>
    readPreferredMicrophoneId(browserMicrophonePreferenceStorage()),
  );
  const [activeMicrophoneId, setActiveMicrophoneId] = useState("");
  const activeMicrophoneIdRef = useRef(activeMicrophoneId);
  activeMicrophoneIdRef.current = activeMicrophoneId;
  const [activeMicrophoneMissing, setActiveMicrophoneMissing] = useState(false);
  const [switchingMicrophone, setSwitchingMicrophone] = useState(false);
  const [microphoneListMessage, setMicrophoneListMessage] = useState("可手动刷新输入设备；麦克风权限只会在点击开启时请求。");
  const [refreshingMicrophones, setRefreshingMicrophones] = useState(false);
  const microphoneRefreshGeneration = useRef(0);

  function clearVoiceTrackListener() {
    voiceTrackCleanup.current?.();
    voiceTrackCleanup.current = null;
  }

  function disposeSystemSession(session: NativeSystemAudioSession | undefined) {
    if (!session) return;
    if (systemVolumeControl.current === session.setGainPercent) systemVolumeControl.current = null;
    void session.stop();
  }

  async function refreshMicrophoneInputs() {
    const operation = ++microphoneRefreshGeneration.current;
    const currentPeer = peerRef.current;
    if (!navigator.mediaDevices?.enumerateDevices) {
      setRefreshingMicrophones(false);
      setMicrophoneListMessage("当前运行环境不支持枚举麦克风；仍可尝试系统默认设备。");
      return;
    }
    setRefreshingMicrophones(true);
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (microphoneRefreshGeneration.current !== operation || peerRef.current !== currentPeer) return;
      const choices = listAudioInputChoices(devices);
      setMicrophoneInputs(choices);
      setActiveMicrophoneMissing(audioSourceRef.current === "microphone" && activeMicrophoneIsMissing(activeMicrophoneIdRef.current, choices));
      setMicrophoneListMessage(choices.length > 0
        ? `发现 ${choices.length} 个可选麦克风；设备名可能受系统权限影响。`
        : "未发现可列出的麦克风；可尝试系统默认设备或检查系统权限。");
    } catch {
      if (microphoneRefreshGeneration.current === operation && peerRef.current === currentPeer)
        setMicrophoneListMessage("无法读取麦克风列表；可尝试系统默认设备或手动重试刷新。");
    } finally {
      if (microphoneRefreshGeneration.current === operation && peerRef.current === currentPeer)
        setRefreshingMicrophones(false);
    }
  }

  useEffect(() => {
    generation.current++;
    setState("off");
    setAudioSource(null);
    setActiveMicrophoneMissing(false);
    setSourceTemporarilyMuted(false);
    setActiveMicrophoneMissing(false);
    setRequestedSource("microphone");
    setMicrophoneInputs([]);
    setSelectedMicrophoneId(readPreferredMicrophoneId(browserMicrophonePreferenceStorage()));
    setActiveMicrophoneId("");
    setSwitchingMicrophone(false);
    setMicrophoneListMessage("可手动刷新输入设备；上次选择仅在本机记住，仍需点击开启才会请求权限。");
    setRefreshingMicrophones(false);
    setMessage(peer ? "麦克风语音分享默认关闭。" : "");
    const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    const onDeviceChange = () => { void refreshMicrophoneInputs(); };
    mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      generation.current++;
      microphoneRefreshGeneration.current++;
      mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      clearVoiceTrackListener();
      void peer?.stopVoiceShare().catch(() => undefined);
    };
  }, [peer]);

  async function installVoiceTrack(track: MediaStreamTrack, operation: number, targetPeer: HostPeer, statusMessage: string, muted = false, dispose?: () => void, retrySource: "microphone" | "display" | "system" = "microphone") {
    if (generation.current !== operation || peerRef.current !== targetPeer) {
      track.stop();
      dispose?.();
      return false;
    }
    track.enabled = !muted;
    await targetPeer.replaceVoiceTrack(track);
    if (generation.current !== operation || peerRef.current !== targetPeer) {
      await targetPeer.stopVoiceShare().catch(() => undefined);
      dispose?.();
      return false;
    }
    if (track.readyState !== "live") {
      targetPeer.setVoiceSource(null);
      await targetPeer.stopVoiceShare().catch(() => undefined);
      dispose?.();
      if (generation.current === operation && peerRef.current === targetPeer) {
        setAudioSource(null);
        setActiveMicrophoneId("");
        setRequestedSource(retrySource);
        setState("error");
        setMessage("新音频轨道在安装期间结束；音频分享已停止。请检查设备后手动重试。");
      }
      return false;
    }
    clearVoiceTrackListener();
    setSourceTemporarilyMuted(false);
    const sourceName = retrySource === "display" ? "所选窗口/屏幕音频" : retrySource === "system" ? "本机系统声音" : "麦克风";
    const onEnded = () => {
      if (generation.current !== operation || peerRef.current !== targetPeer) return;
      const endedOperation = ++generation.current;
      setSourceTemporarilyMuted(false);
      setSwitchingMicrophone(false);
      clearVoiceTrackListener();
      targetPeer.setVoiceSource(null);
      void targetPeer.stopVoiceShare().catch(() => undefined).finally(() => {
        if (generation.current !== endedOperation || peerRef.current !== targetPeer) return;
        setAudioSource(null);
        setActiveMicrophoneId("");
        setRequestedSource(retrySource);
        setState("error");
        setMessage("音频轨道已结束；分享已停止。请检查设备或选择器后手动重试，不会自动重试。");
      });
    };
    const onMute = () => {
      if (generation.current !== operation || peerRef.current !== targetPeer) return;
      setSourceTemporarilyMuted(true);
      setMessage(`${sourceName}暂时没有输入；等待同一音频来源恢复，不会自动切换设备或来源。`);
    };
    const onUnmute = () => {
      if (generation.current !== operation || peerRef.current !== targetPeer) return;
      setSourceTemporarilyMuted(false);
      const resumedMessage = !track.enabled
        ? `${sourceName}已静音；点击取消静音即可恢复发送。`
        : retrySource === "display"
          ? "正在分享所选窗口/屏幕音频。"
          : retrySource === "system"
            ? "正在分享本机系统声音；可能包含通知音。"
            : "正在分享此主机麦克风。";
      setMessage(resumedMessage);
    };
    track.addEventListener("ended", onEnded, { once: true });
    track.addEventListener("mute", onMute);
    track.addEventListener("unmute", onUnmute);
    voiceTrackCleanup.current = () => {
      track.removeEventListener("ended", onEnded);
      track.removeEventListener("mute", onMute);
      track.removeEventListener("unmute", onUnmute);
      dispose?.();
    };
    setState(muted ? "muted" : "on");
    setMessage(statusMessage);
    return true;
  }

  async function start() {
    if (!peer || state === "requesting" || state === "stopping") return;
    const operation = ++generation.current;
    setRequestedSource("microphone");
    setAudioSource(null);
    setState("requesting");
    setMessage(selectedMicrophoneId ? "等待所选麦克风的系统权限…" : "等待系统默认麦克风权限…");
    let stream: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("microphone_unavailable");
      stream = await navigator.mediaDevices.getUserMedia(microphoneConstraints(selectedMicrophoneId));
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("microphone_track_unavailable");
      for (const extraTrack of stream.getTracks()) if (extraTrack !== track) extraTrack.stop();
      const installed = await installVoiceTrack(track, operation, peer, "正在分享此主机麦克风；这不是 WASAPI 系统/游戏音频。");
      if (!installed) return;
      peer.setVoiceSource("microphone");
      if (generation.current === operation && peerRef.current === peer) {
        setAudioSource("microphone");
        setActiveMicrophoneId(selectedMicrophoneId);
        setActiveMicrophoneMissing(false);
        setRequestedSource("microphone");
      }
      void refreshMicrophoneInputs();
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (generation.current === operation && peerRef.current === peer) {
        setState("error");
        setMessage(microphoneFailure(error, Boolean(selectedMicrophoneId)));
      }
    }
  }

  async function switchMicrophone() {
    if (!peer || (audioSource !== "microphone" && audioSource !== "display" && audioSource !== "system") || (state !== "on" && state !== "muted") || switchingMicrophone || (audioSource === "microphone" && selectedMicrophoneId === activeMicrophoneId)) return;
    const operation = ++generation.current;
    const preserveMuted = state === "muted";
    const selectedLabel = microphoneInputs.find(device => device.deviceId === selectedMicrophoneId)?.label ?? "所选麦克风";
    setSwitchingMicrophone(true);
    setMessage(`正在连接${selectedLabel}；当前音频暂时继续工作。`);
    let stream: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("microphone_unavailable");
      stream = await navigator.mediaDevices.getUserMedia(microphoneConstraints(selectedMicrophoneId));
      if (generation.current !== operation || peerRef.current !== peer) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("microphone_track_unavailable");
      for (const extraTrack of stream.getTracks()) if (extraTrack !== track) extraTrack.stop();
      const switchStatusMessage = preserveMuted
        ? `已切换到${selectedLabel}；麦克风仍保持静音。`
        : `正在分享${selectedLabel}；这不是 WASAPI 系统/游戏音频。`;
      const installed = await installVoiceTrack(track, operation, peer, switchStatusMessage, preserveMuted, undefined, "microphone");
      if (!installed) return;
      peer.setVoiceSource("microphone");
      if (generation.current === operation && peerRef.current === peer) {
        setAudioSource("microphone");
        setActiveMicrophoneId(selectedMicrophoneId);
        setRequestedSource("microphone");
        setActiveMicrophoneMissing(false);
      }
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (generation.current === operation && peerRef.current === peer)
        setMessage(`${microphoneFailure(error, Boolean(selectedMicrophoneId))} 当前音频仍继续工作；切换未完成。`);
    } finally {
      if (generation.current === operation) setSwitchingMicrophone(false);
    }
  }

  async function switchDisplayAudio() {
    if (!peer || (audioSource !== "microphone" && audioSource !== "display" && audioSource !== "system") || (state !== "on" && state !== "muted") || switchingMicrophone) return;
    const operation = ++generation.current;
    const preserveMuted = state === "muted";
    setSwitchingMicrophone(true);
    setMessage("正在选择窗口或屏幕；当前音频暂时继续工作…");
    let stream: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("display_audio_unavailable");
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (generation.current !== operation || peerRef.current !== peer) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const track = takeDisplayAudioTrack(stream);
      const switchStatusMessage = preserveMuted
        ? "已切换到你在选择器中明确选择的窗口/屏幕音频；仍保持静音。"
        : "正在分享你在选择器中明确选择的窗口/屏幕音频；浏览器可能只提供部分音频，不等同 WASAPI 系统音频。";
      const installed = await installVoiceTrack(track, operation, peer, switchStatusMessage, preserveMuted, undefined, "display");
      if (!installed) return;
      peer.setVoiceSource("display");
      if (generation.current === operation && peerRef.current === peer) {
        setAudioSource("display");
        setActiveMicrophoneId("");
        setRequestedSource("display");
      }
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (generation.current === operation && peerRef.current === peer)
        setMessage(`${displayAudioFailure(error)} 当前音频仍继续工作；切换未完成。`);
    } finally {
      if (generation.current === operation) setSwitchingMicrophone(false);
    }
  }

  async function startDisplayAudio() {
    if (!peer || state === "requesting" || state === "stopping") return;
    const operation = ++generation.current;
    setRequestedSource("display");
    setAudioSource(null);
    setState("requesting");
    setMessage("等待你选择窗口或屏幕，并在选择器中决定是否共享音频…");
    let stream: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("display_audio_unavailable");
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const track = takeDisplayAudioTrack(stream);
      const installed = await installVoiceTrack(track, operation, peer, "正在分享你在选择器中明确选择的窗口/屏幕音频；浏览器可能只提供部分音频，不等同 WASAPI 系统音频。", false, undefined, "display");
      if (!installed) return;
      peer.setVoiceSource("display");
      if (generation.current === operation && peerRef.current === peer) {
        setAudioSource("display");
        setActiveMicrophoneId("");
      }
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (generation.current === operation && peerRef.current === peer) {
        setState("error");
        setMessage(displayAudioFailure(error));
      }
    }
  }

  async function startSystemAudio() {
    if (!nativeDesktop || !peer || state === "requesting" || state === "stopping") return;
    const operation = ++generation.current;
    const targetPeer = peer;
    setRequestedSource("system");
    setAudioSource(null);
    setState("requesting");
    setMessage("正在准备本机默认播放设备的系统声音；点击启动后会分享系统输出（可能包含通知音）。");
    let systemSession: NativeSystemAudioSession | undefined;
    try {
      systemSession = await startNativeSystemAudio(code => {
        if (generation.current !== operation || peerRef.current !== targetPeer) return;
        generation.current++;
        clearVoiceTrackListener();
        targetPeer.setVoiceSource(null);
        void targetPeer.stopVoiceShare().catch(() => undefined);
        setAudioSource(null);
        setActiveMicrophoneId("");
        setState("error");
        setMessage(systemAudioFailure(new Error(code)) + " 捕获已停止；不会自动重试。");
      });
      if (generation.current !== operation || peerRef.current !== targetPeer) {
        await systemSession.stop();
        return;
      }
      const muted = state === "muted";
      const installed = await installVoiceTrack(
        systemSession.track,
        operation,
        targetPeer,
        muted ? "已分享本机默认播放设备的系统声音，但仍保持静音。" : "正在分享本机默认播放设备的系统声音；可能包含通知音，不会录制到文件。",
        muted,
        () => disposeSystemSession(systemSession),
        "system",
      );
      if (!installed) {
        await systemSession.stop();
        return;
      }
      systemVolumeControl.current = systemSession.setGainPercent;
      systemSession.setGainPercent(systemVolumePercent);
      targetPeer.setVoiceSource("system");
      if (generation.current === operation && peerRef.current === targetPeer) {
        setAudioSource("system");
        setActiveMicrophoneId("");
      }
    } catch (error) {
      await systemSession?.stop().catch(() => undefined);
      if (generation.current === operation && peerRef.current === targetPeer) {
        setState("error");
        setMessage(systemAudioFailure(error));
      }
    }
  }

  async function switchSystemAudio() {
    if (!nativeDesktop || !peer || (audioSource !== "microphone" && audioSource !== "display" && audioSource !== "system") ||
        (state !== "on" && state !== "muted") || switchingMicrophone) return;
    const operation = ++generation.current;
    const targetPeer = peer;
    const preserveMuted = state === "muted";
    setSwitchingMicrophone(true);
    setMessage("正在启动本机系统声音捕获；当前音频暂时继续工作。启动后将分享默认播放设备的输出。");
    let systemSession: NativeSystemAudioSession | undefined;
    let systemTrackInstalled = false;
    try {
      systemSession = await startNativeSystemAudio(code => {
        if (!systemTrackInstalled || generation.current !== operation || peerRef.current !== targetPeer) return;
        generation.current++;
        clearVoiceTrackListener();
        targetPeer.setVoiceSource(null);
        void targetPeer.stopVoiceShare().catch(() => undefined);
        setAudioSource(null);
        setRequestedSource("system");
        setState("error");
        setSwitchingMicrophone(false);
        setMessage(systemAudioFailure(new Error(code)) + " 捕获已停止；不会自动重试。");
      });
      if (generation.current !== operation || peerRef.current !== targetPeer) {
        await systemSession.stop();
        return;
      }
      const installed = await installVoiceTrack(
        systemSession.track,
        operation,
        targetPeer,
        preserveMuted ? "已切换到本机系统声音；仍保持静音。" : "正在分享本机默认播放设备的系统声音；可能包含通知音，不会录制到文件。",
        preserveMuted,
        () => disposeSystemSession(systemSession),
        "system",
      );
      if (!installed) {
        await systemSession.stop();
        return;
      }
      systemTrackInstalled = true;
      systemVolumeControl.current = systemSession.setGainPercent;
      systemSession.setGainPercent(systemVolumePercent);
      targetPeer.setVoiceSource("system");
      if (generation.current === operation && peerRef.current === targetPeer) {
        setAudioSource("system");
        setActiveMicrophoneId("");
        setRequestedSource("system");
      }
    } catch (error) {
      await systemSession?.stop().catch(() => undefined);
      if (generation.current === operation && peerRef.current === targetPeer)
        setMessage(systemAudioFailure(error) + " 当前音频仍继续工作；切换未完成。");
    } finally {
      if (generation.current === operation) setSwitchingMicrophone(false);
    }
  }

  async function stop() {
    if (!peer || state === "stopping") return;
    const operation = ++generation.current;
    setSwitchingMicrophone(false);
    setState("stopping");
    setSourceTemporarilyMuted(false);
    clearVoiceTrackListener();
    try {
      peer.setVoiceSource(null);
      await peer.stopVoiceShare();
      if (generation.current !== operation || peerRef.current !== peer) return;
      setState("off");
      setAudioSource(null);
      setActiveMicrophoneId("");
      setRequestedSource("microphone");
      setMessage("音频分享已停止。");
    } catch {
      if (generation.current !== operation || peerRef.current !== peer) return;
      setState("error");
      setMessage("音频轨道已本地停止，但发送器未能确认置空；请结束并手动重新连接。不会自动重试。");
    }
  }

  function toggleMute() {
    if (!peer || (state !== "on" && state !== "muted")) return;
    const muted = state === "on";
    if (!peer.setVoiceMuted(muted)) {
      setState("error");
      const selectedSource = audioSource ?? requestedSource;
      const sourceLabel = selectedSource === "display" ? "所选音频" : selectedSource === "system" ? "系统声音" : "麦克风";
      setMessage(`${sourceLabel}轨道已不可用；请停止后手动重新开启。不会自动重试。`);
      return;
    }
    setState(muted ? "muted" : "on");
    const sourceLabel = audioSource === "display" ? "所选音频" : audioSource === "system" ? "系统声音" : "麦克风";
    setMessage(muted ? sourceLabel + "已静音；点击取消静音即可恢复发送。" : audioSource === "display" ? "正在分享所选窗口/屏幕音频。" : audioSource === "system" ? "正在分享本机系统声音；可能包含通知音。" : "正在分享此主机麦克风。");
  }

  if (!peer) return null;
  const currentSource = audioSource ?? requestedSource;
  const sourceLabel = currentSource === "display" ? "所选窗口/屏幕音频" : currentSource === "system" ? "本机系统声音" : "麦克风";
  const activeMicrophoneLabel = audioSource === "microphone" && (state === "on" || state === "muted" || switchingMicrophone)
    ? activeMicrophoneId ? microphoneInputs.find(device => device.deviceId === activeMicrophoneId)?.label ?? "已选择的麦克风" : "系统默认麦克风"
    : "未分享";
  const retryLabel = requestedSource === "display" ? "手动重试开启所选音频" : requestedSource === "system" ? "手动重试开启本机系统声音" : "手动重试开启麦克风";
  return <section className="panel host-voice-share" aria-label="主机音频分享">
    <div className="panel-heading"><h2>{sourceLabel} voice chat</h2><span role="status">{sourceTemporarilyMuted ? "输入暂时中断" : switchingMicrophone ? "正在切换音频来源（当前轨道继续工作）" : state === "on" ? "正在分享" : state === "muted" ? "已静音" : state === "requesting" ? "等待权限" : state === "stopping" ? "正在停止" : "已关闭"}</span></div>
    <p className={state === "error" ? "field-hint" : "field-hint"} role={state === "error" ? "alert" : "status"}>{message}</p>
    <label className="field-hint">麦克风输入设备
      <select value={selectedMicrophoneId} disabled={state === "requesting" || state === "stopping" || switchingMicrophone} onChange={event => { const next = event.currentTarget.value; setSelectedMicrophoneId(next); writePreferredMicrophoneId(browserMicrophonePreferenceStorage(), next); }}>
        <option value="">系统默认麦克风</option>
        {selectedMicrophoneId && !microphoneInputs.some(device => device.deviceId === selectedMicrophoneId) && <option value={selectedMicrophoneId} disabled>上次选择的设备当前未列出</option>}
        {microphoneInputs.map(device => <option key={device.deviceId} value={device.deviceId}>{device.label}</option>)}
      </select>
    </label>
    <button type="button" className="secondary-action" disabled={refreshingMicrophones || state === "requesting" || state === "stopping" || switchingMicrophone} onClick={() => void refreshMicrophoneInputs()}>{refreshingMicrophones ? "正在刷新麦克风…" : "刷新麦克风列表"}</button>
    <small>{microphoneListMessage} 当前输入：{activeMicrophoneLabel}。{audioSource === "display" ? "可以手动切换回所选麦克风；应用不会自动切换音频来源。" : "选择不同设备后可手动切换；应用不会自动切换麦克风。"}</small>
    {activeMicrophoneMissing && <p className="field-hint" role="status" aria-live="polite">当前使用的麦克风已不在设备列表中；活动轨道可能继续工作或已静音。请选择仍可用的输入设备并点击“切换到所选麦克风”，不会自动切换。</p>}
    {audioSource === "system" && (state === "on" || state === "muted") && <label className="field-hint">系统声音发送音量：{systemVolumePercent}%
      <input type="range" min={0} max={200} step={5} value={systemVolumePercent} disabled={switchingMicrophone} onChange={event => {
        const next = Number(event.currentTarget.value);
        const normalized = writeSystemAudioVolume(browserSystemAudioVolumeStorage(), next);
        setSystemVolumePercent(normalized);
        systemVolumeControl.current?.(normalized);
        setMessage(`系统声音发送音量已调整为 ${normalized}%。`);
      }} />
    </label>}
    {audioSource === "system" && (state === "on" || state === "muted") && <small>0% 只会降低发送音量；静音会停止声音发送，停止分享才会停止本机捕获。</small>}
    {(audioSource === "microphone" || audioSource === "display" || audioSource === "system") && (state === "on" || state === "muted") && <div className="relay-preflight-actions">
      <button type="button" className="secondary-action" disabled={switchingMicrophone || (audioSource === "microphone" && selectedMicrophoneId === activeMicrophoneId)} onClick={() => void switchMicrophone()}>{switchingMicrophone ? "正在切换麦克风…" : "切换到所选麦克风"}</button>
      <button type="button" className="secondary-action" disabled={switchingMicrophone} onClick={() => void switchDisplayAudio()}>{switchingMicrophone ? "正在选择窗口/屏幕…" : "切换到窗口/屏幕音频（实验）"}</button>
      {nativeDesktop && <button type="button" className="secondary-action" disabled={switchingMicrophone} onClick={() => void switchSystemAudio()}>{switchingMicrophone ? "正在切换本机系统声音…" : "切换到本机系统声音"}</button>}
    </div>}
    {state === "on" || state === "muted"
      ? <><button type="button" className="secondary-action" disabled={switchingMicrophone} aria-pressed={state === "muted"} onClick={toggleMute}>{state === "muted" ? `取消${sourceLabel}静音` : `静音${sourceLabel}`}</button><button type="button" className="secondary-action" onClick={() => void stop()}>停止音频分享</button></>
      : <div className="relay-preflight-actions"><button type="button" className="secondary-action" disabled={state === "requesting" || state === "stopping"} onClick={() => void (state === "error" && requestedSource === "display" ? startDisplayAudio() : state === "error" && requestedSource === "system" ? startSystemAudio() : start())}>{state === "requesting" ? requestedSource === "display" ? "等待窗口/屏幕选择…" : requestedSource === "system" ? "启动本机系统声音…" : "等待麦克风权限…" : state === "error" ? retryLabel : "开启麦克风语音"}</button><button type="button" className="secondary-action" disabled={state === "requesting" || state === "stopping"} onClick={() => void startDisplayAudio()}>选择窗口/屏幕音频（实验）</button>{nativeDesktop && <button type="button" className="secondary-action" disabled={state === "requesting" || state === "stopping"} onClick={() => void startSystemAudio()}>分享本机系统声音（可能包含通知音）</button>}</div>}
    {state === "error" && requestedSource === "display" && <button type="button" className="secondary-action" onClick={() => void start()}>手动改用麦克风</button>}
    <small>系统声音仅在你点击后捕获本机默认播放设备输出，可能包含通知音，不录制文件；麦克风、窗口/屏幕音频和系统声音均可单独静音或停止，不会自动开启或切换。</small>
  </section>;
}

export function RemoteVoicePlayback({ track, source, sessionKey, mutedByRemote = false, onRecoveryStateChange }: { track: MediaStreamTrack; source?: VoiceSource | null; sessionKey?: string; mutedByRemote?: boolean; onRecoveryStateChange?: (pending: boolean, sessionKey?: string) => void }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playbackActionRef = useRef<HTMLButtonElement | null>(null);
  const playbackRef = useRef<RemoteAudioPlayback | null>(null);
  const playbackAttemptGateRef = useRef<RemoteAudioPlaybackAttemptGate | null>(null);
  if (!playbackAttemptGateRef.current) playbackAttemptGateRef.current = new RemoteAudioPlaybackAttemptGate();
  const [volume, setVolume] = useState(readRemoteAudioVolume);
  const [state, setState] = useState<"muted" | "starting" | "playing" | "error" | "ended">("muted");
  const [trackRecoveryPending, setTrackRecoveryPending] = useState(false);
  const [preferredOutput, setPreferredOutput] = useState<AudioOutputPreference | null>(() => readPreferredAudioOutput(browserAudioOutputPreferenceStorage()));
  const [outputDeviceLabel, setOutputDeviceLabel] = useState(() => preferredOutput ? "上次选择：" + preferredOutput.label : "系统默认输出");
  const [outputDeviceMessage, setOutputDeviceMessage] = useState(() => preferredOutput ? "上次选择的输出不会自动切换；点击下方按钮后才会恢复。" : "对端声音默认使用系统输出；切换设备需要你手动选择。");
  const [outputDeviceUnavailable, setOutputDeviceUnavailable] = useState(false);
  const [selectingOutput, setSelectingOutput] = useState(false);
  const outputDeviceIdRef = useRef("");
  const outputSelectionGeneration = useRef(0);
  const outputDeviceRefreshGeneration = useRef(0);

  function updateTrackRecoveryPending(pending: boolean) {
    setTrackRecoveryPending(pending);
    onRecoveryStateChange?.(pending, sessionKey);
  }

  useEffect(() => {
    outputSelectionGeneration.current++;
    setSelectingOutput(false);
    const audio = audioRef.current;
    if (!audio) return;
    let sinkId: string | undefined;
    try { sinkId = (audio as HTMLAudioElement & { sinkId?: string }).sinkId; } catch { sinkId = undefined; }
    const outputRoute = describeCurrentAudioOutput(sinkId, preferredOutput);
    outputDeviceIdRef.current = outputRoute.deviceId;
    setOutputDeviceUnavailable(false);
    setOutputDeviceLabel(outputRoute.label);
    setOutputDeviceMessage(outputRoute.message);
    const playback = new RemoteAudioPlayback(audio);
    playbackRef.current = playback;
    audio.volume = volume;
    playback.attach(new MediaStream([track]));
    setState(track.readyState === "live" ? "muted" : "ended");
    updateTrackRecoveryPending(false);
    const onEnded = () => {
      if (playbackRef.current !== playback) return;
      playbackAttemptGateRef.current?.invalidate();
      playback.disable();
      updateTrackRecoveryPending(false);
      setState("ended");
    };
    const onMute = () => {
      if (playbackRef.current !== playback) return;
      playbackAttemptGateRef.current?.invalidate();
      updateTrackRecoveryPending(playback.suspendForTrackMute());
      setState("muted");
    };
    const onUnmute = () => {
      if (playbackRef.current !== playback) return;
      playbackAttemptGateRef.current?.invalidate();
      setState("muted");
    };
    const onVisibilityChange = () => {
      if (document.hidden && playbackRef.current === playback) {
        playbackAttemptGateRef.current?.invalidate();
        updateTrackRecoveryPending(playback.suspendForManualRecovery());
        setState("muted");
      }
    };
    const onPageHide = () => {
      if (playbackRef.current !== playback) return;
      playbackAttemptGateRef.current?.invalidate();
      updateTrackRecoveryPending(playback.suspendForManualRecovery());
      setState("muted");
    };
    const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    const onDeviceChange = () => {
      const selectedDeviceId = outputDeviceIdRef.current;
      if (!selectedDeviceId) {
        setOutputDeviceMessage("系统音频设备列表发生变化；默认路由未主动更改。");
        return;
      }
      const selectionAttempt = outputSelectionGeneration.current;
      const refreshAttempt = ++outputDeviceRefreshGeneration.current;
      void mediaDevices?.enumerateDevices().then(devices => {
        if (selectionAttempt !== outputSelectionGeneration.current || refreshAttempt !== outputDeviceRefreshGeneration.current ||
            outputDeviceIdRef.current !== selectedDeviceId || playbackRef.current !== playback) return;
        const unavailable = activeAudioOutputIsMissing(selectedDeviceId, devices);
        setOutputDeviceUnavailable(unavailable);
        setOutputDeviceMessage(unavailable
          ? "当前选择的输出不在浏览器设备列表中；声音可能不可用。请手动重新选择输出或恢复系统默认，不会自动改路由。"
          : "系统音频设备列表发生变化；如无声音，请手动重新选择输出。不会自动切换。");
      }).catch(() => {
        if (selectionAttempt === outputSelectionGeneration.current && refreshAttempt === outputDeviceRefreshGeneration.current &&
            outputDeviceIdRef.current === selectedDeviceId && playbackRef.current === playback)
          setOutputDeviceMessage("系统音频设备列表发生变化，但无法确认当前输出是否仍可用；请手动重新选择或恢复默认。不会自动切换。");
      });
    };
    track.addEventListener("ended", onEnded);
    track.addEventListener("mute", onMute);
    track.addEventListener("unmute", onUnmute);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      outputSelectionGeneration.current++;
      outputDeviceRefreshGeneration.current++;
      playbackAttemptGateRef.current?.invalidate();
      track.removeEventListener("ended", onEnded);
      track.removeEventListener("mute", onMute);
      track.removeEventListener("unmute", onUnmute);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      const isCurrentPlayback = playbackRef.current === playback;
      playback.dispose();
      if (isCurrentPlayback) {
        playbackRef.current = null;
        onRecoveryStateChange?.(false);
      }
    };
  }, [track, onRecoveryStateChange, sessionKey]);

  useEffect(() => {
    playbackRef.current?.setMutedByRemote(mutedByRemote);
  }, [mutedByRemote, track]);

  function focusPlaybackActionAfter(attempt: number, playback: RemoteAudioPlayback) {
    const gate = playbackAttemptGateRef.current;
    if (typeof window === "undefined" || !gate) return;
    window.setTimeout(() => {
      if (!gate.isCurrent(attempt) || playbackRef.current !== playback || document.hidden || !document.hasFocus()) return;
      const action = playbackActionRef.current;
      if (action?.isConnected && !action.disabled) action.focus({ preventScroll: true });
    }, 0);
  }

  async function enable() {
    const playback = playbackRef.current;
    const gate = playbackAttemptGateRef.current;
    if (mutedByRemote || !playback || !playback.hasLiveAudioTrack() || !gate) return;
    const attempt = gate.tryBegin();
    if (attempt === null) return;
    updateTrackRecoveryPending(false);
    setState("starting");
    const enabled = await playback.enableFromUserAction();
    if (!gate.isCurrent(attempt) || playbackRef.current !== playback || !gate.complete(attempt)) return;
    if (enabled) { updateTrackRecoveryPending(false); setState("playing"); }
    else { updateTrackRecoveryPending(false); playback.disable(); setState("error"); }
    focusPlaybackActionAfter(attempt, playback);
  }

  function disable() {
    const gate = playbackAttemptGateRef.current;
    const playback = playbackRef.current;
    gate?.invalidate();
    const focusAttempt = gate?.begin();
    playback?.disable();
    updateTrackRecoveryPending(false);
    setState("muted");
    if (playback && focusAttempt !== undefined) focusPlaybackActionAfter(focusAttempt, playback);
  }

  async function selectOutputDevice() {
    const mediaDevices = navigator.mediaDevices as SelectAudioOutputMediaDevices | undefined;
    const audioElement = audioRef.current as (HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> }) | null;
    const playback = playbackRef.current;
    if (selectingOutput || !playback || !audioElement) return;
    if (typeof mediaDevices?.selectAudioOutput !== "function" || typeof audioElement.setSinkId !== "function") {
      setOutputDeviceMessage("当前浏览器/WebView 不支持应用内选择音频输出；仍使用系统默认设备。");
      return;
    }
    const attempt = ++outputSelectionGeneration.current;
    setSelectingOutput(true);
    try {
      const selected = await mediaDevices.selectAudioOutput();
      if (attempt !== outputSelectionGeneration.current || playbackRef.current !== playback) return;
      if (!await playback.setOutputDevice(selected.deviceId)) {
        if (attempt === outputSelectionGeneration.current && playbackRef.current === playback)
          setOutputDeviceMessage("未能应用所选输出；当前输出不变，可手动重试。");
        return;
      }
      if (attempt !== outputSelectionGeneration.current || playbackRef.current !== playback) return;
      const label = selected.label.trim() || "所选输出设备";
      outputDeviceIdRef.current = selected.deviceId;
      setOutputDeviceUnavailable(false);
      setOutputDeviceLabel(label);
      const nextPreference = { deviceId: selected.deviceId, label };
      setPreferredOutput(nextPreference);
      writePreferredAudioOutput(browserAudioOutputPreferenceStorage(), nextPreference);
      setOutputDeviceMessage("只更改此对端音频的输出，不会自动开始播放。");
    } catch (error) {
      if (attempt === outputSelectionGeneration.current && playbackRef.current === playback)
        setOutputDeviceMessage(outputDeviceFailure(error));
    } finally {
      if (attempt === outputSelectionGeneration.current) setSelectingOutput(false);
    }
  }

  async function restorePreferredOutput() {
    const preference = preferredOutput;
    const playback = playbackRef.current;
    if (!preference || selectingOutput || !playback) return;
    const attempt = ++outputSelectionGeneration.current;
    setSelectingOutput(true);
    try {
      if (!await playback.setOutputDevice(preference.deviceId)) {
        if (attempt === outputSelectionGeneration.current && playbackRef.current === playback)
          setOutputDeviceMessage("未能恢复上次输出；当前输出不变，可重新选择设备。不会自动重试。");
        return;
      }
      if (attempt !== outputSelectionGeneration.current || playbackRef.current !== playback) return;
      outputDeviceIdRef.current = preference.deviceId;
      setOutputDeviceUnavailable(false);
      setOutputDeviceLabel(preference.label);
      setOutputDeviceMessage("已按你的点击恢复上次输出；不会自动开始播放。");
    } finally {
      if (attempt === outputSelectionGeneration.current) setSelectingOutput(false);
    }
  }

  async function restoreDefaultOutput() {
    const audioElement = audioRef.current as (HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> }) | null;
    const playback = playbackRef.current;
    if (selectingOutput || !playback || !audioElement || typeof audioElement.setSinkId !== "function") {
      if (playback && (!audioElement || typeof audioElement.setSinkId !== "function"))
        setOutputDeviceMessage("当前浏览器/WebView 不支持应用内选择音频输出；仍使用系统默认设备。");
      return;
    }
    const attempt = ++outputSelectionGeneration.current;
    setSelectingOutput(true);
    try {
      if (!await playback.setOutputDevice("")) {
        if (attempt === outputSelectionGeneration.current && playbackRef.current === playback)
          setOutputDeviceMessage("未能恢复系统默认输出；当前输出不变，可手动重试。");
        return;
      }
      if (attempt !== outputSelectionGeneration.current || playbackRef.current !== playback) return;
      outputDeviceIdRef.current = "";
      setOutputDeviceUnavailable(false);
      setOutputDeviceLabel("系统默认输出");
      setPreferredOutput(null);
      clearPreferredAudioOutput(browserAudioOutputPreferenceStorage());
      setOutputDeviceMessage("已恢复系统默认输出；不会自动开始播放。");
    } finally {
      if (attempt === outputSelectionGeneration.current) setSelectingOutput(false);
    }
  }

  const playing = state === "playing";
  const sourceLabel = source === "display" ? "所选窗口/屏幕音频" : source === "system" ? "对端系统声音" : source === "microphone" ? "对端麦克风" : "对端音频";
  const remoteMuteMessage = mutedByRemote ? "主机已手动静音；控制端不会自动恢复声音。" + MANUAL_RECOVERY_SAFETY_COPY : undefined;
  const trackRecoveryMessage = trackRecoveryPending ? "对端声音曾在播放，因页面隐藏或音轨中断已安全暂停。请点击“手动恢复对端声音”。" + MANUAL_RECOVERY_SAFETY_COPY : undefined;
  return <section className="panel remote-voice-playback" aria-label={sourceLabel}>
    <audio ref={audioRef} hidden />
    <div className="panel-heading"><h2>{sourceLabel} voice chat</h2><span role="status" aria-live="polite" aria-atomic="true">{mutedByRemote ? "对端已静音" : playing ? "正在播放" : state === "ended" ? "音轨已结束" : state === "error" ? "播放未开启" : state === "starting" ? "正在开启声音" : trackRecoveryPending ? "等待手动恢复" : "已静音"}</span></div>
    <p className="field-hint" {...recoveryOperationLiveRegion(state === "error" ? "retryable" : state === "starting" ? "pending" : trackRecoveryPending ? "cancelled" : "complete")}>{remoteMuteMessage ?? trackRecoveryMessage ?? (state === "error" ? "浏览器未能开启对端声音。请检查 WebView 音频输出后手动重试。" + MANUAL_RECOVERY_SAFETY_COPY : state === "starting" ? "正在按你的请求开启对端声音。" : state === "ended" ? `${sourceLabel}音轨已结束。` : playing ? `${sourceLabel}正在播放；停止会立即静音。` : `收到${sourceLabel}音轨，声音默认关闭；需单独点击开启，不会自动播放。`)}</p>
    <label className="field-hint"><span>{sourceLabel}音量 {Math.round(volume * 100)}%</span><input aria-label={`${sourceLabel}音量`} type="range" min="0" max="1" step="0.05" value={volume} onChange={event => { const next = Number(event.target.value); setVolume(next); persistRemoteAudioVolume(next); if (audioRef.current) audioRef.current.volume = next; }} /></label>
    <button type="button" className="secondary-action" disabled={selectingOutput} onClick={() => void selectOutputDevice()}>{selectingOutput ? "等待输出设备选择…" : `选择音频输出（当前：${outputDeviceLabel}）`}</button>
    {preferredOutput && <button type="button" className="secondary-action" disabled={selectingOutput || outputDeviceIdRef.current === preferredOutput.deviceId} onClick={() => void restorePreferredOutput()}>{selectingOutput ? "正在恢复输出…" : "手动恢复上次输出（" + preferredOutput.label + "）"}</button>}
    <button type="button" className="secondary-action" disabled={selectingOutput || outputDeviceLabel === "系统默认输出"} onClick={() => void restoreDefaultOutput()}>恢复系统默认输出</button>
    {outputDeviceUnavailable && <p className="field-hint" role="status" aria-live="polite">当前选择的音频输出未出现在可用列表中；请手动重新选择输出或恢复系统默认，不会自动切换。</p>}
    <p className="field-hint" {...recoveryOperationLiveRegion(selectingOutput ? "pending" : "complete")}>{outputDeviceMessage}</p>
    {playing
      ? <button ref={playbackActionRef} type="button" className="secondary-action" onClick={disable}>停止对端声音</button>
      : <button ref={playbackActionRef} type="button" className="secondary-action" disabled={mutedByRemote || state === "starting" || track.readyState !== "live"} aria-busy={state === "starting"} onClick={() => void enable()}>{mutedByRemote ? "等待对端取消静音" : state === "starting" ? "正在开启声音…" : state === "error" ? "手动重试开启对端声音" : trackRecoveryPending ? "手动恢复对端声音" : "开启对端声音"}</button>}
  </section>;
}
