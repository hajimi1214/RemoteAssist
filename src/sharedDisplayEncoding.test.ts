import assert from "node:assert/strict";
import test from "node:test";
import { sharedDisplayEncoding } from "./sharedDisplayEncoding.ts";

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

test("bounds malformed profile inputs without mutating the caller", () => {
  const base = { maxBitrate: Number.NaN, maxFramerate: Number.POSITIVE_INFINITY, scaleResolutionDownBy: Number.NaN };
  assert.deepEqual(sharedDisplayEncoding(base, Number.NaN), {
    maxBitrate: 50_000,
    maxFramerate: 30,
    scaleResolutionDownBy: 1.5,
  });
  assert.ok(Number.isNaN(base.maxBitrate));
});
