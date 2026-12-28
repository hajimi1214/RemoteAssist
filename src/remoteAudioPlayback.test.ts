import assert from "node:assert/strict";
import test from "node:test";
import { RemoteAudioPlayback } from "./remoteAudioPlayback.ts";

class FakeAudioElement {
  muted = false;
  srcObject: MediaProvider | null = null;
  paused = true;
  playCount = 0;
  pauseCount = 0;
  rejectPlay = false;
  pendingPlay?: () => void;

  play(): Promise<void> {
    this.playCount++;
    this.paused = false;
    if (this.pendingPlay) return new Promise(resolve => { this.pendingPlay = resolve; });
    if (this.rejectPlay) return Promise.reject(new Error("blocked"));
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
    this.pauseCount++;
  }
}

function audioStream(readyState: MediaStreamTrackState = "live") {
  const track = { kind: "audio", readyState } as MediaStreamTrack;
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

test("remote audio stays muted and paused until an explicit user action", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  const { stream } = audioStream();

  playback.attach(stream);
  assert.equal(element.srcObject, stream);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 0);

  assert.equal(await playback.enableFromUserAction(), true);
  assert.equal(element.muted, false);
  assert.equal(element.paused, false);
  assert.equal(element.playCount, 1);
});

test("a replacement stream never inherits playback without another user action", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  const first = audioStream().stream;
  const replacement = audioStream().stream;

  playback.attach(first);
  assert.equal(await playback.enableFromUserAction(), true);
  playback.attach(replacement);

  assert.equal(element.srcObject, replacement);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 1);
});

test("stale playback completion cannot reopen a replaced stream", async () => {
  const element = new FakeAudioElement();
  element.pendingPlay = () => {};
  let resolvePlay: (() => void) | undefined;
  element.play = () => new Promise<void>(resolve => { resolvePlay = resolve; });
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  const starting = playback.enableFromUserAction();
  playback.attach(audioStream().stream);
  resolvePlay?.();

  assert.equal(await starting, false);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});

test("play rejection remains muted and can be retried by the user", async () => {
  const element = new FakeAudioElement();
  element.rejectPlay = true;
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);

  assert.equal(await playback.enableFromUserAction(), false);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  element.rejectPlay = false;
  assert.equal(await playback.enableFromUserAction(), true);
});

test("ended audio tracks cannot start playback and dispose clears the source", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream("ended").stream);

  assert.equal(playback.hasLiveAudioTrack(), false);
  assert.equal(await playback.enableFromUserAction(), false);
  playback.dispose();

  assert.equal(element.srcObject, null);
  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
  assert.equal(element.playCount, 0);
});

test("disable immediately pauses and mutes remote audio", async () => {
  const element = new FakeAudioElement();
  const playback = new RemoteAudioPlayback(element);
  playback.attach(audioStream().stream);
  await playback.enableFromUserAction();

  playback.disable();

  assert.equal(element.muted, true);
  assert.equal(element.paused, true);
});
