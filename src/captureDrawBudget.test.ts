import assert from "node:assert/strict";
import test from "node:test";
import { captureDrawPressureEvidence, CaptureDrawBudgetPolicy, DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET, PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET } from "./captureDrawBudget.ts";

const sample = (p50Ms: number, p95Ms: number) => ({ samples: 20, p50Ms, p95Ms });

test("CPU render-submit timing drives draw pressure without GPU image timing", () => {
  const evidence = captureDrawPressureEvidence({ samples: 20, renderSubmitP50Ms: 9, renderSubmitP95Ms: 12 });
  const policy = new CaptureDrawBudgetPolicy();
  assert.equal(policy.observe(evidence, 0), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(evidence, 500), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
});

test("CPU render-submit timing recovers the draw budget after healthy hysteresis", () => {
  const pressure = captureDrawPressureEvidence({ samples: 20, renderSubmitP50Ms: 9, renderSubmitP95Ms: 12 });
  const recovery = captureDrawPressureEvidence({ samples: 20, renderSubmitP50Ms: 2, renderSubmitP95Ms: 3 });
  const policy = new CaptureDrawBudgetPolicy();
  policy.observe(pressure, 0);
  policy.observe(pressure, 500);
  assert.equal(policy.observe(recovery, 1_000), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  for (let index = 1; index <= 4; index++) {
    assert.equal(policy.observe(recovery, 1_000 + index * 2_000), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  }
  assert.equal(policy.observe(recovery, 11_000), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
});

test("combined GPU and CPU evidence uses worst percentiles and the smaller sample count", () => {
  const evidence = captureDrawPressureEvidence({
    samples: 32,
    renderSubmitP50Ms: 9,
    renderSubmitP95Ms: 10,
    gpuImageTiming: { samples: 24, p50Ms: 4, p95Ms: 12 },
  });
  assert.equal(evidence?.samples, 24);
  assert.equal(evidence?.p50Ms, 9);
  assert.equal(evidence?.p95Ms, 12);
});

test("GPU image evidence remains usable without CPU render-submit timing", () => {
  const evidence = captureDrawPressureEvidence({ samples: 24, gpuImageTiming: sample(3, 9) });
  assert.equal(evidence?.samples, 20);
  assert.equal(evidence?.p50Ms, 3);
  assert.equal(evidence?.p95Ms, 9);
});

test("capture pressure evidence carries valid native reply latency to frame pacing", () => {
  const evidence = captureDrawPressureEvidence({ samples: 20, renderSubmitP50Ms: 2, renderSubmitP95Ms: 3, replyP95Ms: 30 });
  assert.equal(evidence?.replyP95Ms, 30);
});

test("capture pressure evidence carries bounded IPC failure rate without render timings", () => {
  const evidence = captureDrawPressureEvidence({
    samples: 0,
    capture: { windowMs: 500, requests: 20, pixelFrames: 18, fullFrames: 18, deltaFrames: 0, cursorPackets: 0, emptyResponses: 0, failedRequests: 2, deltaRectangles: 0 },
  });
  assert.equal(evidence?.samples, 20);
  assert.equal(evidence?.failedRequestPercent, 10);
});

test("invalid capture request counters cannot create pressure evidence", () => {
  assert.equal(captureDrawPressureEvidence({
    samples: 0,
    capture: { windowMs: 500, requests: Number.NaN, pixelFrames: 0, fullFrames: 0, deltaFrames: 0, cursorPackets: 0, emptyResponses: 0, failedRequests: 1, deltaRectangles: 0 },
  }), undefined);
  assert.equal(captureDrawPressureEvidence({
    samples: 0,
    capture: { windowMs: 500, requests: 20, pixelFrames: 0, fullFrames: 0, deltaFrames: 0, cursorPackets: 0, emptyResponses: 0, failedRequests: -1, deltaRectangles: 0 },
  }), undefined);
});

test("CPU-only evidence below the minimum sample count is rejected", () => {
  assert.equal(captureDrawPressureEvidence({ samples: 19, renderSubmitP50Ms: 9, renderSubmitP95Ms: 12 }), undefined);
});

test("GPU image pressure reduces the scissor draw budget after sustained samples", () => {
  const policy = new CaptureDrawBudgetPolicy();
  assert.equal(policy.observe(sample(9, 12), 0), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(sample(8, 10), 500), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
});

test("GPU draw budget recovery requires ten seconds of healthy timing hysteresis", () => {
  const policy = new CaptureDrawBudgetPolicy();
  policy.observe(sample(9, 12), 0);
  policy.observe(sample(8, 10), 500);
  assert.equal(policy.observe(sample(2, 3), 1_000), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  for (let index = 1; index <= 4; index++) {
    assert.equal(policy.observe(sample(2, 3), 1_000 + index * 2_000), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  }
  assert.equal(policy.observe(sample(2, 3), 11_000), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
});

test("missing, invalid and stale timing do not trigger or accelerate a budget change", () => {
  const policy = new CaptureDrawBudgetPolicy();
  policy.observe(sample(9, 12), 0);
  assert.equal(policy.observe(undefined, 400), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(sample(9, 12), 500), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(sample(9, 12), 6_000), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(sample(9, 12), 6_500), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe({ samples: 19, p50Ms: 1, p95Ms: 20 }, 7_000), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
});

test("idle draw timing expires a stale pressured budget after five seconds",()=>{
  const policy=new CaptureDrawBudgetPolicy();
  policy.observe(sample(9,12),0);
  policy.observe(sample(8,10),500);
  assert.equal(policy.target,PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(undefined,5_500),PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET,
    "the pressure budget remains within the five-second evidence freshness window");
  assert.equal(policy.observe(undefined,5_501),DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET,
    "lack of fresh draw evidence cannot leave the GPU budget permanently reduced");
});

test("out-of-order draw timing cannot advance pressure or recovery evidence", () => {
  const policy = new CaptureDrawBudgetPolicy();
  policy.observe(sample(9, 12), 0);
  assert.equal(policy.observe(sample(8, 10), 500), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(sample(2, 3), 1_000), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  assert.equal(policy.observe(sample(2, 3), 500), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  for (const time of [3_000, 5_000, 7_000, 9_000, 11_000]) {
    assert.equal(policy.observe(sample(2, 3), time), PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET);
  }
  assert.equal(policy.observe(sample(2, 3), 13_000), DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET);
});
