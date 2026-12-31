import assert from "node:assert/strict";
import test from "node:test";
import { sharedDisplayDropBudgetScale, sharedDisplayEncoding, sharedDisplayEncodingWeight } from "./sharedDisplayEncoding.ts";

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
  const totalEncodingWeight = sharedDisplayEncodingWeight(lowResolution, 1.5, 30) + sharedDisplayEncodingWeight(highResolution, 1.5, 30);
  const low = sharedDisplayEncoding({ maxBitrate: 2_000_000, maxFramerate: 30 }, 8_000_000, lowResolution, 2, false, 2, totalEncodingWeight);
  const high = sharedDisplayEncoding({ maxBitrate: 2_000_000, maxFramerate: 30 }, 8_000_000, highResolution, 2, false, 2, totalEncodingWeight);

  assert.ok(high.maxBitrate > low.maxBitrate);
  assert.ok(low.maxBitrate + high.maxBitrate <= Math.floor(8_000_000 * 0.35));
  assert.ok(low.maxBitrate + high.maxBitrate >= Math.floor(8_000_000 * 0.35) - 1);
});

test("weights active display bitrate by its target frame rate", () => {
  const source = { width: 1920, height: 1080 };
  const totalEncodingWeight = sharedDisplayEncodingWeight(source, 1.5, 15) + sharedDisplayEncodingWeight(source, 1.5, 30);
  const lowRate = sharedDisplayEncoding({ maxBitrate: 2_000_000, maxFramerate: 15 }, 8_000_000, source, 2, false, 2, totalEncodingWeight);
  const highRate = sharedDisplayEncoding({ maxBitrate: 2_000_000, maxFramerate: 30 }, 8_000_000, source, 2, false, 2, totalEncodingWeight);

  assert.ok(highRate.maxBitrate > lowRate.maxBitrate);
  assert.ok(lowRate.maxBitrate + highRate.maxBitrate <= Math.floor(8_000_000 * 0.35));
});

test("reduces and reallocates the secondary budget when receiver frames drop", () => {
  const source = { width: 1920, height: 1080 };
  const averageDrop = 20;
  const budgetScale = sharedDisplayDropBudgetScale(averageDrop);
  const lowDropWeight = sharedDisplayEncodingWeight(source, 1.5, 30, 0);
  const highDropWeight = sharedDisplayEncodingWeight(source, 1.5, 30, 40);
  const totalWeight = lowDropWeight + highDropWeight;
  const lowDrop = sharedDisplayEncoding({ maxBitrate: 2_000_000, maxFramerate: 30 }, 8_000_000, source, 2, false, 2, totalWeight, 0, budgetScale);
  const highDrop = sharedDisplayEncoding({ maxBitrate: 2_000_000, maxFramerate: 30 }, 8_000_000, source, 2, false, 2, totalWeight, 40, budgetScale);

  assert.ok(lowDrop.maxBitrate > highDrop.maxBitrate);
  assert.ok(lowDrop.maxBitrate + highDrop.maxBitrate <= Math.floor(8_000_000 * 0.35 * budgetScale));
  assert.equal(sharedDisplayDropBudgetScale(0), 1);
  assert.equal(sharedDisplayDropBudgetScale(100), 0.5);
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
