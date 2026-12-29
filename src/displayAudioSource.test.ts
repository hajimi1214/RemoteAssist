import assert from "node:assert/strict";
import test from "node:test";
import { takeDisplayAudioTrack } from "./displayAudioSource.ts";

function fakeTrack(kind: "audio" | "video") {
  return { kind, stopCount: 0, stop() { this.stopCount += 1; } } as unknown as MediaStreamTrack & { stopCount: number };
}

function fakeStream(audioTracks: MediaStreamTrack[], videoTracks: MediaStreamTrack[], extraTracks = [...videoTracks, ...audioTracks]) {
  return {
    getAudioTracks: () => audioTracks,
    getTracks: () => extraTracks,
  } as unknown as MediaStream;
}

test("keeps the selected display audio track and stops video plus extra tracks", () => {
  const audio = fakeTrack("audio");
  const video = fakeTrack("video");
  const extraAudio = fakeTrack("audio");
  const selected = takeDisplayAudioTrack(fakeStream([audio], [video], [video, audio, extraAudio]));

  assert.equal(selected, audio);
  assert.equal(video.stopCount, 1);
  assert.equal(extraAudio.stopCount, 1);
  assert.equal(audio.stopCount, 0);
});

test("rejects a display selection without audio after stopping its video track", () => {
  const video = fakeTrack("video");
  assert.throws(() => takeDisplayAudioTrack(fakeStream([], [video])), /display_audio_unavailable/);
  assert.equal(video.stopCount, 1);
});
