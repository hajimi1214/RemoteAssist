import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT, normalizeSystemAudioVolume, readSystemAudioVolume, writeSystemAudioVolume } from "./systemAudioVolume.ts";

function storage(initial: string | null = null) {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => { value = next; },
    value: () => value,
  };
}

test("system audio volume is bounded to the 0-200 percent slider in five-point steps", () => {
  assert.equal(normalizeSystemAudioVolume(-1), 0);
  assert.equal(normalizeSystemAudioVolume(102), 100);
  assert.equal(normalizeSystemAudioVolume(103), 105);
  assert.equal(normalizeSystemAudioVolume(999), 200);
});

test("invalid system audio volume falls back to the safe default", () => {
  assert.equal(normalizeSystemAudioVolume("not-a-number"), DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT);
  assert.equal(readSystemAudioVolume(storage("invalid")), DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT);
  assert.equal(readSystemAudioVolume(), DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT);
});

test("system audio volume preference round-trips the normalized value", () => {
  const saved = storage();
  assert.equal(writeSystemAudioVolume(saved, 137), 135);
  assert.equal(saved.value(), "135");
  assert.equal(readSystemAudioVolume(saved), 135);
});
