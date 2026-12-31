import assert from "node:assert/strict";
import test from "node:test";
import { activeAudioOutputIsMissing, AUDIO_OUTPUT_PREFERENCE_KEY, clearPreferredAudioOutput, describeCurrentAudioOutput, readPreferredAudioOutput, writePreferredAudioOutput } from "./audioOutputPreference.ts";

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

test("describes the actual output route after a remote track replacement without changing it", () => {
  const preference = { deviceId: "speaker-2", label: "USB speakers" };
  assert.deepEqual(describeCurrentAudioOutput("", preference), {
    deviceId: "", label: "系统默认输出",
    message: "当前音轨使用系统默认输出；上次选择不会自动恢复，可在下方手动恢复。",
  });
  assert.deepEqual(describeCurrentAudioOutput("speaker-2", preference), {
    deviceId: "speaker-2", label: "USB speakers",
    message: "当前音轨继续使用你先前选择的输出；切换音轨不会自动开始播放。",
  });
  const other = describeCurrentAudioOutput("speaker-9", preference);
  assert.equal(other.deviceId, "speaker-9");
  assert.equal(other.label, "当前已选择的输出设备", "device IDs are not shown in the interface");
});

test("detects an output route missing from enumeration without confusing inputs or the default route",()=>{
  const devices=[{kind:"audiooutput",deviceId:"speaker-1"},{kind:"audioinput",deviceId:"mic-1"}];
  assert.equal(activeAudioOutputIsMissing("speaker-1",devices),false);
  assert.equal(activeAudioOutputIsMissing("speaker-2",devices),true);
  assert.equal(activeAudioOutputIsMissing("",devices),false);
});
