import assert from "node:assert/strict";
import test from "node:test";
import { listAudioInputChoices, microphoneConstraints } from "./microphoneDevices.ts";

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
