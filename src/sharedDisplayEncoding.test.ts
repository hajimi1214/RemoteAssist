import assert from "node:assert/strict";
import test from "node:test";
import { sharedDisplayEncoding, sharedDisplayPixelWeight } from "./sharedDisplayEncoding.ts";

test("caps secondary display bitrate and frame rate below the interactive primary", () => {
  assert.deepEqual(sharedDisplayEncoding({ maxBitrate: 8_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 }, 8_000_000), {
    maxBitrate: 2_000_000,
    maxFramerate: 30,
    scaleResolutionDownBy: 1.5,
  });
});

test("tracks the primary bitrate ceiling and source resolution for a secondary stream", () => {
  assert.deepEqual(sharedDisplayEncoding({ maxBitrate: 5_000_000, maxFramerate: 24 }, 1_000_000, { width: 3840, height: 2160 }), {
    maxBitrate: 350_000,
    maxFramerate: 24,
    scaleResolutionDownBy: 2,
  });
});

test("divides one 35 percent primary bitrate budget across two shared displays", () => {
  const first = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 8_000_000, {}, 2);
  const second = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 8_000_000, {}, 2);

  assert.equal(first.maxBitrate, 1_400_000);
  assert.equal(second.maxBitrate, 1_400_000);
  assert.ok(first.maxBitrate + second.maxBitrate <= Math.floor(8_000_000 * 0.35));
});

test("weights active display bitrate by effective output pixels", () => {
  const lowResolution = { width: 1280, height: 720 };
  const highResolution = { width: 1920, height: 1080 };
  const totalPixelWeight = sharedDisplayPixelWeight(lowResolution, 1.5) + sharedDisplayPixelWeight(highResolution, 1.5);
  const low = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 8_000_000, lowResolution, 2, false, 2, totalPixelWeight);
  const high = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 8_000_000, highResolution, 2, false, 2, totalPixelWeight);

  assert.ok(high.maxBitrate > low.maxBitrate);
  assert.ok(low.maxBitrate + high.maxBitrate <= Math.floor(8_000_000 * 0.35));
  assert.ok(low.maxBitrate + high.maxBitrate >= Math.floor(8_000_000 * 0.35) - 1);
});

test("keeps the total secondary budget proportional at low primary bitrates", () => {
  const first = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 64_000, {}, 2);
  const second = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 64_000, {}, 2);

  assert.equal(first.maxBitrate, 11_200);
  assert.equal(first.maxBitrate + second.maxBitrate, Math.floor(64_000 * 0.35));
});

test("reallocates a paused display's unused bitrate to the active display within the shared budget", () => {
  const active = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 5_000_000, {}, 2, false, 1);
  const paused = sharedDisplayEncoding({ maxBitrate: 2_000_000 }, 5_000_000, {}, 2, true, 1);

  assert.equal(active.maxBitrate, 1_600_000);
  assert.equal(paused.maxBitrate, 150_000);
  assert.equal(active.maxBitrate + paused.maxBitrate, Math.floor(5_000_000 * 0.35));
});

test("bounds malformed profile inputs without mutating the caller", () => {
  const base = { maxBitrate: Number.NaN, maxFramerate: Number.POSITIVE_INFINITY, scaleResolutionDownBy: Number.NaN };
  assert.deepEqual(sharedDisplayEncoding(base, Number.NaN), {
    maxBitrate: 17_500,
    maxFramerate: 30,
    scaleResolutionDownBy: 1.5,
  });
  assert.ok(Number.isNaN(base.maxBitrate));
});

test("manually paused secondary displays keep a low bitrate and one-fps recovery probe", () => {
  assert.deepEqual(sharedDisplayEncoding({ maxBitrate: 8_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 }, 8_000_000, {}, 2, true), {
    maxBitrate: 150_000,
    maxFramerate: 1,
    scaleResolutionDownBy: 1.5,
  });
});
