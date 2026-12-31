import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hasFreshSecondaryDisplayFrame, isSecondaryDisplayViewportVisible } from "./secondaryDisplayViewport.ts";

const wallSource = readFileSync(new URL("./RemoteDisplayWall.tsx", import.meta.url), "utf8");

test("counts only a meaningful intersecting tile as visible", () => {
  assert.equal(isSecondaryDisplayViewportVisible(true, 0.1), true);
  assert.equal(isSecondaryDisplayViewportVisible(true, 1), true);
  assert.equal(isSecondaryDisplayViewportVisible(false, 1), false);
  assert.equal(isSecondaryDisplayViewportVisible(true, 0.099), false);
  assert.equal(isSecondaryDisplayViewportVisible(true, Number.NaN), false);
  assert.equal(isSecondaryDisplayViewportVisible(1, 1), false);
});

test("gates offscreen host rates and requires frame evidence to resume", () => {
  assert.ok(wallSource.includes("new IntersectionObserver(entries =>"));
  assert.ok(wallSource.includes("isSecondaryDisplayViewportVisible(entry.isIntersecting, entry.intersectionRatio)"));
  assert.ok(wallSource.includes("presentationRateReporterRef.current?.(display.slotId, display.stream.id, 0, false)"));
  assert.ok(wallSource.includes("beginResumeFrameObservation(\"viewport\", attempt)"));
  assert.ok(wallSource.includes("viewportResumePendingRef.current = true"));
  assert.ok(wallSource.includes("viewportResumePendingRef.current && !manuallyPausedRef.current"));
  assert.ok(wallSource.includes("viewportResumePendingRef.current && viewportVisibleRef.current"));
  assert.ok(wallSource.includes("resumeFrameReasonRef.current = reason"));
  assert.ok(wallSource.includes("confirmResumeAfterFrame(attempt)"));
  assert.ok(wallSource.includes("if (!viewportVisibleRef.current)"));
  assert.ok(wallSource.includes("hasFreshSecondaryDisplayFrame("));
  assert.ok(wallSource.includes("metadata.presentedFrames"));
});

test("requires a fresh presented frame before restoring the secondary stream rate", () => {
  assert.equal(hasFreshSecondaryDisplayFrame(12, 12, 1, 1.04), false);
  assert.equal(hasFreshSecondaryDisplayFrame(12, 13, 1, 1), true);
  assert.equal(hasFreshSecondaryDisplayFrame(undefined, undefined, 1, 1.001), false);
  assert.equal(hasFreshSecondaryDisplayFrame(undefined, undefined, 1, 1.04), true);
});
