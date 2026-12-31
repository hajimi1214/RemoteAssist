import { Channel, invoke, isTauri } from "@tauri-apps/api/core";

export type NativeSystemAudioMessage =
  | { type: "started"; sampleRate: number; channels: number; channelMask: number }
  | { type: "stopped" }
  | { type: "failed"; code: string };

export interface NativeSystemAudioSession {
  track: MediaStreamTrack;
  setGainPercent(percent: number): void;
  stop(): Promise<void>;
}

const STARTUP_TIMEOUT_MS = 5_000;

export function normalizedSystemAudioGain(percent: number) {
  const normalizedPercent = Number.isFinite(percent) ? percent : 100;
  return Math.max(0, Math.min(2, normalizedPercent / 100));
}

export function floatSamplesFromRawSystemAudioPacket(packet: ArrayBuffer): Float32Array | null {
  if (packet.byteLength === 0 || packet.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return null;
  return new Float32Array(packet);
}

export function systemAudioFailureMessage(code: string) {
  if (code === "native_system_audio_unsupported") return "当前 WebView 不支持本机系统声音轨道；没有开启捕获。可改用麦克风或手动选择窗口/屏幕音频。";
  if (code === "system_audio_format_unsupported" || code === "native_system_audio_format_unsupported") return "当前默认播放设备的音频格式暂不支持；没有发送系统声音。请手动切换输出设备后重试。";
  if (code === "system_audio_device_unavailable") return "当前没有可用的默认播放设备；请连接或选择系统播放设备后手动重试。";
  if (code === "system_audio_busy") return "已有本机系统声音捕获仍在清理；请稍后手动重试。";
  if (code === "system_audio_packet_too_large") return "播放设备返回的单个音频数据包超过安全上限；系统声音捕获已停止。请手动重试或更换播放设备。";
  if (code === "native_system_audio_stopped") return "本机系统声音捕获意外停止；当前不会自动重启，请手动重试或改用其他音频来源。";
  return "无法捕获本机系统声音；没有自动切换设备或重试。请确认播放设备后手动重试。";
}

export const nativeSystemAudioProcessorSource = [
  'class RemoteAssistLoopbackProcessor extends AudioWorkletProcessor {',
  '  constructor() {',
  '    super();',
  '    this.inputChannels = 2;',
  '    this.inputChannelMask = 0;',
  '    this.channelMix = [];',
  '    this.inputRate = 48000;',
  '    this.queue = [];',
  '    this.packetIndex = 0;',
  '    this.packetOffset = 0;',
  '    this.phase = 0;',
  '    this.step = 1;',
  '    this.hasPair = false;',
  '    this.previousLeft = 0;',
  '    this.previousRight = 0;',
  '    this.currentLeft = 0;',
  '    this.currentRight = 0;',
  '    this.mixedLeft = 0;',
  '    this.mixedRight = 0;',
  '    this.port.onmessage = event => {',
  '      if (event.data?.type === "format") {',
  '        this.inputChannels = event.data.channels;',
  '        this.inputChannelMask = event.data.channelMask >>> 0;',
  '        this.configureMix();',
  '        this.inputRate = event.data.sampleRate;',
  '        this.step = this.inputRate / sampleRate;',
  '        this.queue = [];',
  '        this.packetIndex = 0;',
  '        this.packetOffset = 0;',
  '        this.hasPair = false;',
  '        this.phase = 0;',
  '      } else if (event.data?.type === "samples" && event.data.samples instanceof Float32Array) {',
  '        let frames = Math.floor(event.data.samples.length / this.inputChannels);',
  '        if (frames > 0) {',
  '          const maxPacketFrames = Math.max(1, Math.ceil(8192 * this.inputRate / sampleRate));',
  '          if (frames > maxPacketFrames) {',
  '            event.data.samples = event.data.samples.subarray((frames - maxPacketFrames) * this.inputChannels);',
  '            frames = maxPacketFrames;',
  '          }',
  '          const previousPacketIndex = this.packetIndex;',
  '          let droppedPackets = 0;',
  '          this.queue.push({ samples: event.data.samples, frames });',
  '          while (this.queue.length > 4) { this.queue.shift(); droppedPackets++; }',
  '          if (droppedPackets > 0) {',
  '            if (droppedPackets > previousPacketIndex) { this.packetIndex = 0; this.packetOffset = 0; this.phase = 0; this.hasPair = false; }',
  '            else this.packetIndex = previousPacketIndex - droppedPackets;',
  '          }',
  '          this.trimQueueToFrameBudget();',
  '        }',
  '      }',
  '    };',
  '  }',
  '  trimQueueToFrameBudget() {',
  '    let pendingFrames = 0;',
  '    for (let index = this.packetIndex; index < this.queue.length; index++) pendingFrames += index === this.packetIndex ? this.queue[index].frames - this.packetOffset : this.queue[index].frames;',
  '    let framesToDrop = pendingFrames - Math.max(1, Math.ceil(8192 * this.inputRate / sampleRate));',
  '    if (framesToDrop <= 0) return;',
  '    this.phase = 0;',
  '    this.hasPair = false;',
  '    while (framesToDrop > 0 && this.packetIndex < this.queue.length) {',
  '      const available = this.queue[this.packetIndex].frames - this.packetOffset;',
  '      if (framesToDrop < available) { this.packetOffset += framesToDrop; framesToDrop = 0; }',
  '      else { framesToDrop -= available; this.packetIndex++; this.packetOffset = 0; }',
  '    }',
  '    if (this.packetIndex >= this.queue.length) { this.queue = []; this.packetIndex = 0; this.packetOffset = 0; }',
  '  }',
  '  configureMix() {',
  '    const layout = [[1,1,0],[2,0,1],[4,0.70710678,0.70710678],[8,0.5,0.5],[16,0.70710678,0],[32,0,0.70710678],[64,0.70710678,0],[128,0,0.70710678],[256,0.5,0.5],[512,0.70710678,0],[1024,0,0.70710678],[2048,0.5,0.5],[4096,0.5,0],[8192,0.5,0.5],[16384,0,0.5],[32768,0.5,0],[65536,0.5,0.5],[131072,0,0.5]];',
  '    if (this.inputChannels <= 2) {',
  '      this.channelMix = this.inputChannels === 1 ? [[0,1,1]] : [[0,1,0],[1,0,1]];',
  '      return;',
  '    }',
  '    let knownMask = 0;',
  '    for (const speaker of layout) knownMask |= speaker[0];',
  '    let bitCount = 0;',
  '    for (let bits = this.inputChannelMask; bits; bits = (bits & (bits - 1)) >>> 0) bitCount++;',
  '    if (!this.inputChannelMask || (this.inputChannelMask & ~knownMask) !== 0 || bitCount !== this.inputChannels) {',
  '      const weight = 1 / this.inputChannels;',
  '      this.channelMix = Array.from({length:this.inputChannels},(_,channel)=>[channel,weight,weight]);',
  '      return;',
  '    }',
  '    let channel = 0;',
  '    this.channelMix = [];',
  '    for (const [speaker,left,right] of layout) if (this.inputChannelMask & speaker) this.channelMix.push([channel++,left,right]);',
  '  }',
  '  mixFrame(samples, base) {',
  '    let left = 0;',
  '    let right = 0;',
  '    for (const [channel,leftWeight,rightWeight] of this.channelMix) {',
  '      const value = samples[base + channel] ?? 0;',
  '      left += value * leftWeight;',
  '      right += value * rightWeight;',
  '    }',
  '    this.mixedLeft = Math.max(-1,Math.min(1,left));',
  '    this.mixedRight = Math.max(-1,Math.min(1,right));',
  '  }',
  '  advanceFrame() {',
  '    while (this.packetIndex < this.queue.length && this.packetOffset >= this.queue[this.packetIndex].frames) {',
  '      this.packetIndex++;',
  '      this.packetOffset = 0;',
  '    }',
  '    if (this.packetIndex >= this.queue.length) {',
  '      this.queue = [];',
  '      this.packetIndex = 0;',
  '      this.packetOffset = 0;',
  '      return false;',
  '    }',
  '    const packet = this.queue[this.packetIndex];',
  '    const base = this.packetOffset * this.inputChannels;',
  '    this.mixFrame(packet.samples,base);',
  '    const left = this.mixedLeft;',
  '    const right = this.mixedRight;',
  '    this.packetOffset++;',
  '    if (!this.hasPair) {',
  '      this.previousLeft = left;',
  '      this.previousRight = right;',
  '      this.currentLeft = left;',
  '      this.currentRight = right;',
  '      this.hasPair = true;',
  '    } else {',
  '      this.previousLeft = this.currentLeft;',
  '      this.previousRight = this.currentRight;',
  '      this.currentLeft = left;',
  '      this.currentRight = right;',
  '    }',
  '    return true;',
  '  }',
  '  process(_inputs, outputs) {',
  '    const output = outputs[0];',
  '    if (!output?.length) return true;',
  '    const left = output[0];',
  '    const right = output[1] ?? left;',
  '    for (let frame = 0; frame < left.length; frame++) {',
  '      if (!this.hasPair) {',
  '        if (!this.advanceFrame() || !this.advanceFrame()) {',
  '          this.hasPair = false;',
  '          this.phase = 0;',
  '          left[frame] = 0;',
  '          if (right !== left) right[frame] = 0;',
  '          continue;',
  '        }',
  '      }',
  '      left[frame] = this.previousLeft + (this.currentLeft - this.previousLeft) * this.phase;',
  '      if (right !== left) right[frame] = this.previousRight + (this.currentRight - this.previousRight) * this.phase;',
  '      this.phase += this.step;',
  '      while (this.phase >= 1) {',
  '        this.phase -= 1;',
  '        if (!this.advanceFrame()) { this.hasPair = false; this.phase = 0; break; }',
  '      }',
  '    }',
  '    return true;',
  '  }',
  '}',
  'registerProcessor("remoteassist-system-loopback", RemoteAssistLoopbackProcessor);',
].join("\n");

export async function startNativeSystemAudio(onFailure: (code: string) => void): Promise<NativeSystemAudioSession> {
  if (!isTauri()) throw new Error("native_system_audio_unavailable");
  if (typeof AudioWorkletNode === "undefined" || !AudioContext.prototype.audioWorklet) {
    throw new Error("native_system_audio_unsupported");
  }

  const context = new AudioContext();
  let node: AudioWorkletNode | undefined;
  let gainNode: GainNode | undefined;
  let captureId: string | undefined;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveStarted!: () => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject; });
  const channel = new Channel<NativeSystemAudioMessage | ArrayBuffer>();
  const destination = context.createMediaStreamDestination();
  const track = destination.stream.getAudioTracks()[0];
  if (!track) {
    await context.close();
    throw new Error("native_system_audio_unavailable");
  }

  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    channel.onmessage = () => undefined;
    try { node?.port.close(); } catch { }
    try { node?.disconnect(); } catch { }
    try { gainNode?.disconnect(); } catch { }
    if (track.readyState === "live") track.stop();
    try { destination.disconnect(); } catch { }
    if (context.state !== "closed") await context.close().catch(() => undefined);
  };

  const sessionStop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (captureId) await invoke("stop_system_audio_capture", { captureId }).catch(() => undefined);
      await cleanup();
    })();
    return stopPromise;
  };

  channel.onmessage = message => {
    if (stopped) return;
    if (message instanceof ArrayBuffer) {
      if (!node) return;
      const samples = floatSamplesFromRawSystemAudioPacket(message);
      if (!samples) return;
      node.port.postMessage({ type: "samples", samples }, [message]);
      return;
    }
    if (message.type === "started") {
      if (!Number.isSafeInteger(message.sampleRate) || message.sampleRate < 8_000 || message.sampleRate > 192_000 ||
          !Number.isSafeInteger(message.channels) || message.channels < 1 || message.channels > 8 ||
          !Number.isSafeInteger(message.channelMask) || message.channelMask < 0 || message.channelMask > 0xffff_ffff) {
        rejectStarted(new Error("native_system_audio_format_unsupported"));
        void sessionStop();
        return;
      }
      node?.port.postMessage({ type: "format", sampleRate: message.sampleRate, channels: message.channels, channelMask: message.channelMask });
      resolveStarted();
      return;
    }
    if (message.type === "failed") {
      rejectStarted(new Error(message.code));
      void sessionStop();
      try { onFailure(message.code); } catch { }
      return;
    }
    if (message.type === "stopped" && !stopPromise) {
      rejectStarted(new Error("native_system_audio_stopped"));
      void sessionStop();
      try { onFailure("native_system_audio_stopped"); } catch { }
    }
  };

  try {
    const moduleUrl = URL.createObjectURL(new Blob([nativeSystemAudioProcessorSource], { type: "text/javascript" }));
    try { await context.audioWorklet.addModule(moduleUrl); }
    finally { URL.revokeObjectURL(moduleUrl); }
    node = new AudioWorkletNode(context, "remoteassist-system-loopback", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    gainNode = context.createGain();
    gainNode.gain.value = 1;
    node.connect(gainNode);
    gainNode.connect(destination);
    await context.resume();
    captureId = await invoke<string>("start_system_audio_capture", { onAudio: channel });
    startupTimer = setTimeout(() => rejectStarted(new Error("native_system_audio_start_timeout")), STARTUP_TIMEOUT_MS);
    await started;
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    return {
      track,
      stop: sessionStop,
      setGainPercent: percent => {
        if (stopped || !gainNode) return;
        gainNode.gain.setTargetAtTime(normalizedSystemAudioGain(percent), context.currentTime, 0.025);
      },
    };
  } catch (error) {
    await sessionStop();
    throw error;
  }
}
