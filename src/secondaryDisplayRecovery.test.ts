import assert from "node:assert/strict";
import test from "node:test";
import { isCurrentLiveDisplayTrack } from "./secondaryDisplayRecovery.ts";

function streamWith(tracks: MediaStreamTrack[], active = true): MediaStream {
  return { active, getVideoTracks: () => tracks } as unknown as MediaStream;
}

test("accepts only the same still-live track for an outstanding display observation", () => {
  const requested = { readyState: "live" } as MediaStreamTrack;
  const replacement = { readyState: "live" } as MediaStreamTrack;
  assert.equal(isCurrentLiveDisplayTrack(streamWith([requested]), requested), true);
  assert.equal(isCurrentLiveDisplayTrack(streamWith([replacement]), requested), false);
  assert.equal(isCurrentLiveDisplayTrack(streamWith([], false), requested), false);
});

test("rejects ended tracks and stream inspection failures", () => {
  const ended = { readyState: "ended" } as MediaStreamTrack;
  const live = { readyState: "live" } as MediaStreamTrack;
  assert.equal(isCurrentLiveDisplayTrack(streamWith([ended]), ended), false);
  assert.equal(isCurrentLiveDisplayTrack({ active: true, getVideoTracks: () => { throw new Error("closed"); } } as unknown as MediaStream, live), false);
});
