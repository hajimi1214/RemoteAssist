import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { floatSamplesFromRawSystemAudioPacket, nativeSystemAudioProcessorSource, normalizedSystemAudioGain, systemAudioFailureMessage } from "./nativeSystemAudio.ts";

test("raw system-audio packets become zero-copy float views", () => {
  const packet = new Float32Array([0.25, -0.5, 1]).buffer;
  const samples = floatSamplesFromRawSystemAudioPacket(packet);

  assert.ok(samples);
  assert.equal(samples.buffer, packet);
  assert.deepEqual([...samples], [0.25, -0.5, 1]);
  assert.equal(floatSamplesFromRawSystemAudioPacket(new ArrayBuffer(3)), null);
});

test("system-audio send gain remains within the user-visible range", () => {
  assert.equal(normalizedSystemAudioGain(0), 0);
  assert.equal(normalizedSystemAudioGain(100), 1);
  assert.equal(normalizedSystemAudioGain(200), 2);
  assert.equal(normalizedSystemAudioGain(Number.NaN), 1);
});

test("oversized system-audio packets provide a manual recovery explanation", () => {
  assert.match(systemAudioFailureMessage("system_audio_packet_too_large"), /手动重试或更换播放设备/);
});

test("unexpected native stop reports a manual-recovery failure without treating user stop as failure", async () => {
  const source = await import("node:fs/promises").then(fs => fs.readFile(new URL("./nativeSystemAudio.ts", import.meta.url), "utf8"));
  assert.match(source, /message\.type === "stopped" && !stopPromise/);
  assert.match(source, /onFailure\("native_system_audio_stopped"\)/);
  assert.match(source, /if \(code === "native_system_audio_stopped"\)/);
  assert.match(systemAudioFailureMessage("native_system_audio_stopped"), /不会自动重启/);
});

test("system audio worklet resets a partial packet cursor when dropping queued audio", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    mixedLeft: number;
    mixedRight: number;
    mixFrame(samples: Float32Array, base: number): void;
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 48_000,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 1 } });
  const sendPacket = (samples: number[]) => processor.port.onmessage?.({
    data: { type: "samples", samples: Float32Array.from(samples) },
  });
  sendPacket([0, 0.1, 0.2, 0.3]);
  const render = () => {
    const left = new Float32Array(1);
    const right = new Float32Array(1);
    processor.process([], [[left, right]]);
    return left[0];
  };

  assert.equal(render(), 0);
  sendPacket([0.4, 0.5, 0.6, 0.7]);
  sendPacket([0.2, 0.3, 0.4, 0.5]);
  sendPacket([0.1, 0.2, 0.3, 0.4]);
  sendPacket([0.3, 0.4, 0.5, 0.6]);

  assert.ok(Math.abs(render() - 0.4) < 0.00001, "the first retained packet starts at its first sample, not the discarded packet offset");
});

test("continuous system-audio packets keep the current cursor until queue overflow drops it", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 48_000,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 1, channelMask: 0 } });
  const sendPacket = (samples: number[]) => processor.port.onmessage?.({ data: { type: "samples", samples: Float32Array.from(samples) } });
  sendPacket([0, 0.1, 0.2, 0.3]);
  const render = () => {
    const left = new Float32Array(1);
    const right = new Float32Array(1);
    processor.process([], [[left, right]]);
    return left[0];
  };

  assert.equal(render(), 0);
  sendPacket([0.4, 0.5, 0.6, 0.7]);
  assert.ok(Math.abs(render() - 0.1) < 0.00001, "a normal packet arrival must not replay the old packet");
});

test("audio resampling restarts at phase zero after an underrun", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 44_100,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 96_000, channels: 1, channelMask: 0 } });
  const sendPacket = (samples: number[]) => processor.port.onmessage?.({ data: { type: "samples", samples: Float32Array.from(samples) } });
  const render = () => {
    const left = new Float32Array(1);
    const right = new Float32Array(1);
    processor.process([], [[left, right]]);
    return left[0];
  };

  sendPacket([0.1, 0.2]);
  assert.ok(Math.abs(render() - 0.1) < 0.00001);
  sendPacket([0.2, 0.3]);
  assert.ok(Math.abs(render() - 0.2) < 0.00001, "the first recovered frame does not extrapolate with the previous segment phase");
});

test("an oversized system-audio packet keeps only its newest bounded frame window", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 48_000,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 1, channelMask: 0 } });
  processor.port.onmessage?.({ data: { type: "samples", samples: Float32Array.from({ length: 8_200 }, (_, index) => index / 10_000) } });
  const left = new Float32Array(1);
  const right = new Float32Array(1);
  processor.process([], [[left, right]]);

  assert.ok(Math.abs(left[0] - 0.0008) < 0.00001, "the oldest 8 samples are dropped from the oversized packet");
});

test("the worklet bounds total queued audio frames instead of only packet count", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    packetOffset: number;
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 48_000,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 1, channelMask: 0 } });
  const sendPacket = (value: number) => processor.port.onmessage?.({ data: { type: "samples", samples: Float32Array.from({ length: 6_000 }, () => value) } });
  sendPacket(0.1);
  sendPacket(0.2);

  assert.equal(processor.packetOffset, 3_808, "the oldest 3,808 frames are removed from the 12,000-frame backlog");
});

test("system audio worklet downmixes a standard 5.1 speaker layout to stereo", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 48_000,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 6, channelMask: 0x3f } });
  const firstFrame = Float32Array.from([0.05, 0.1, 0.15, 0.2, 0.25, 0.3]);
  assert.equal(processor.mixFrame(firstFrame, 0), undefined);
  assert.ok(Math.abs(processor.mixedLeft - 0.4328427) < 0.0001);
  assert.ok(Math.abs(processor.mixedRight - 0.5181981) < 0.0001);
  processor.port.onmessage?.({
    data: { type: "samples", samples: Float32Array.from([
      0.05, 0.1, 0.15, 0.2, 0.25, 0.3,
      0.2, 0.1, 0, 0.3, 0.1, 0.05,
    ]) },
  });
  const left = new Float32Array(1);
  const right = new Float32Array(1);
  processor.process([], [[left, right]]);

  assert.ok(Math.abs(left[0] - 0.4328427) < 0.0001);
  assert.ok(Math.abs(right[0] - 0.5181981) < 0.0001);
});

test("a new system-audio format drops queued samples from the previous layout", () => {
  let registeredProcessor: (new () => {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  }) | undefined;
  class FakeAudioWorkletProcessor {
    port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  }

  runInNewContext(nativeSystemAudioProcessorSource, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (_name: string, processor: typeof FakeAudioWorkletProcessor) => {
      registeredProcessor = processor as unknown as typeof registeredProcessor;
    },
    sampleRate: 48_000,
    Float32Array,
  });

  assert.ok(registeredProcessor);
  const processor = new registeredProcessor();
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 1, channelMask: 0 } });
  processor.port.onmessage?.({ data: { type: "samples", samples: Float32Array.from([0.9, 0.9]) } });
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 2, channelMask: 0 } });
  processor.port.onmessage?.({ data: { type: "samples", samples: Float32Array.from([0.2, 0.4, 0.2, 0.4]) } });
  const left = new Float32Array(1);
  const right = new Float32Array(1);
  processor.process([], [[left, right]]);

  assert.ok(Math.abs(left[0] - 0.2) < 0.0001);
  assert.ok(Math.abs(right[0] - 0.4) < 0.0001);
});
