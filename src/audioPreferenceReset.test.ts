import assert from "node:assert/strict";
import test from "node:test";
import { AUDIO_PREFERENCE_KEYS, clearAudioPreferences } from "./audioPreferenceReset.ts";

test("clearing audio preferences removes every local audio preference key", () => {
  const removed: string[] = [];
  assert.equal(clearAudioPreferences({ removeItem: key => { removed.push(key); } }), true);
  assert.deepEqual(removed, [...AUDIO_PREFERENCE_KEYS]);
});

test("audio preference cleanup reports storage failure without throwing", () => {
  assert.equal(clearAudioPreferences({ removeItem: () => { throw new Error("storage denied"); } }), false);
  assert.equal(clearAudioPreferences(), true);
});
