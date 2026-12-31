import assert from "node:assert/strict";
import test from "node:test";
import { activeMicrophoneIsMissing, listAudioInputChoices, microphoneConstraints, MICROPHONE_INPUT_PREFERENCE_KEY, readPreferredMicrophoneId, writePreferredMicrophoneId } from "./microphoneDevices.ts";

test("lists only selectable audio inputs and substitutes labels hidden before permission", () => {
  const choices = listAudioInputChoices([
    { kind: "videoinput", deviceId: "camera-1", label: "Camera" },
    { kind: "audioinput", deviceId: "mic-1", label: "Desk microphone" },
    { kind: "audioinput", deviceId: "mic-2", label: "" },
    { kind: "audioinput", deviceId: "", label: "Unavailable ID" },
  ]);

  assert.deepEqual(choices, [
    { deviceId: "mic-1", label: "Desk microphone" },
    { deviceId: "mic-2", label: "麦克风 2" },
  ]);
});

test("uses the system default until a user selects a specific microphone", () => {
  assert.deepEqual(microphoneConstraints(""), { audio: true, video: false });
  assert.deepEqual(microphoneConstraints("mic-2"), { audio: { deviceId: { exact: "mic-2" } }, video: false });
});

test("detects an unplugged active microphone without treating the system default as missing",()=>{
  const choices=[{deviceId:"mic-1",label:"Built-in microphone"},{deviceId:"mic-2",label:"USB microphone"}];
  assert.equal(activeMicrophoneIsMissing("mic-2",choices),false);
  assert.equal(activeMicrophoneIsMissing("mic-3",choices),true);
  assert.equal(activeMicrophoneIsMissing("",choices),false);
});

test("remembers only a bounded microphone choice and tolerates unavailable storage", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  writePreferredMicrophoneId(storage, "mic-2");
  assert.equal(values.get(MICROPHONE_INPUT_PREFERENCE_KEY), "mic-2");
  assert.equal(readPreferredMicrophoneId(storage), "mic-2");
  writePreferredMicrophoneId(storage, "");
  assert.equal(readPreferredMicrophoneId(storage), "");
  values.set(MICROPHONE_INPUT_PREFERENCE_KEY, "x".repeat(257));
  assert.equal(readPreferredMicrophoneId(storage), "");
  const denied = { getItem: () => { throw new Error("storage_denied"); }, setItem: () => { throw new Error("storage_denied"); }, removeItem: () => { throw new Error("storage_denied"); } };
  assert.equal(readPreferredMicrophoneId(denied), "");
  writePreferredMicrophoneId(denied, "mic-1");
});
