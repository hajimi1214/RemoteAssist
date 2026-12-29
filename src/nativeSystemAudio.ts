import { Channel, invoke, isTauri } from "@tauri-apps/api/core";

export type NativeSystemAudioMessage =
  | { type: "started"; sampleRate: number; channels: number }
  | { type: "samples"; sampleRate: number; channels: number; samples: number[] }
  | { type: "stopped" }
  | { type: "failed"; code: string };

export interface NativeSystemAudioSession {
  track: MediaStreamTrack;
  stop(): Promise<void>;
}

const STARTUP_TIMEOUT_MS = 5_000;

export const nativeSystemAudioProcessorSource = [
  'class RemoteAssistLoopbackProcessor extends AudioWorkletProcessor {',
  '  constructor() {',
  '    super();',
  '    this.inputChannels = 2;',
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
  '    this.port.onmessage = event => {',
  '      if (event.data?.type === "format") {',
  '        this.inputChannels = event.data.channels;',
  '        this.inputRate = event.data.sampleRate;',
  '        this.step = this.inputRate / sampleRate;',
  '        this.hasPair = false;',
  '        this.phase = 0;',
  '      } else if (event.data?.type === "samples" && event.data.samples instanceof Float32Array) {',
  '        const frames = Math.floor(event.data.samples.length / this.inputChannels);',
  '        if (frames > 0) {',
  '          this.queue.push({ samples: event.data.samples, frames });',
  '          while (this.queue.length > 4) this.queue.shift();',
  '          if (this.packetIndex > 0 || this.packetOffset > 0) { this.packetIndex = 0; this.packetOffset = 0; this.phase = 0; this.hasPair = false; }',
  '        }',
  '      }',
  '    };',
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
  '    const left = packet.samples[base] ?? 0;',
  '    const right = this.inputChannels > 1 ? packet.samples[base + 1] ?? left : left;',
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
  '        if (!this.advanceFrame()) { this.hasPair = false; break; }',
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
  let captureId: string | undefined;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveStarted!: () => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject; });
  const channel = new Channel<NativeSystemAudioMessage>();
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
    if (message.type === "started") {
      if (!Number.isSafeInteger(message.sampleRate) || message.sampleRate < 8_000 || message.sampleRate > 192_000 ||
          !Number.isSafeInteger(message.channels) || message.channels < 1 || message.channels > 8) {
        rejectStarted(new Error("native_system_audio_format_unsupported"));
        void sessionStop();
        return;
      }
      node?.port.postMessage({ type: "format", sampleRate: message.sampleRate, channels: message.channels });
      resolveStarted();
      return;
    }
    if (message.type === "samples") {
      if (!node || !Number.isSafeInteger(message.channels) || message.channels < 1 || message.channels > 8 ||
          message.samples.length % message.channels !== 0) return;
      const samples = Float32Array.from(message.samples);
      node.port.postMessage({ type: "samples", samples }, [samples.buffer]);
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
    node.connect(destination);
    await context.resume();
    captureId = await invoke<string>("start_system_audio_capture", { onAudio: channel });
    startupTimer = setTimeout(() => rejectStarted(new Error("native_system_audio_start_timeout")), STARTUP_TIMEOUT_MS);
    await started;
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    return { track, stop: sessionStop };
  } catch (error) {
    await sessionStop();
    throw error;
  }
}
