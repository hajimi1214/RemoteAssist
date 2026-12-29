import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { nativeSystemAudioProcessorSource } from "./nativeSystemAudio.ts";

test("system audio worklet resets a partial packet cursor when dropping queued audio", () => {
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
  processor.port.onmessage?.({ data: { type: "format", sampleRate: 48_000, channels: 1 } });
  const sendPacket = (samples: number[]) => processor.port.onmessage?.({
    data: { type: "samples", samples: Float32Array.from(samples) },
  });
  sendPacket([0, 1, 2, 3]);
  const render = () => {
    const left = new Float32Array(1);
    const right = new Float32Array(1);
    processor.process([], [[left, right]]);
    return left[0];
  };

  assert.equal(render(), 0);
  sendPacket([10, 11, 12, 13]);
  sendPacket([20, 21, 22, 23]);
  sendPacket([30, 31, 32, 33]);
  sendPacket([40, 41, 42, 43]);

  assert.equal(render(), 10, "the first retained packet starts at its first sample, not the discarded packet offset");
});
