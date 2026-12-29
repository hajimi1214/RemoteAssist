import assert from "node:assert/strict";
import test from "node:test";
import { AUDIO_OUTPUT_PREFERENCE_KEY, clearPreferredAudioOutput, readPreferredAudioOutput, writePreferredAudioOutput } from "./audioOutputPreference.ts";

test("stores a bounded output choice and clears it explicitly", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  writePreferredAudioOutput(storage, { deviceId: "speaker-2", label: "  USB speakers  " });
  assert.deepEqual(readPreferredAudioOutput(storage), { deviceId: "speaker-2", label: "USB speakers" });
  clearPreferredAudioOutput(storage);
  assert.equal(readPreferredAudioOutput(storage), null);
  values.set(AUDIO_OUTPUT_PREFERENCE_KEY, JSON.stringify({ deviceId: "x".repeat(257), label: "speaker" }));
  assert.equal(readPreferredAudioOutput(storage), null);
});

test("rejects malformed or unavailable output preference storage", () => {
  const values = new Map<string, string>([[AUDIO_OUTPUT_PREFERENCE_KEY, "not-json"]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: () => { throw new Error("storage_denied"); },
    removeItem: () => { throw new Error("storage_denied"); },
  };
  assert.equal(readPreferredAudioOutput(storage), null);
  writePreferredAudioOutput(storage, { deviceId: "speaker-1", label: "speaker" });
  clearPreferredAudioOutput(storage);
});
