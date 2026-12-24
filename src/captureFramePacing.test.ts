import assert from "node:assert/strict";
import test from "node:test";
import { CaptureFramePacingPolicy } from "./captureFramePacing.ts";

const sample = (p95Ms: number) => ({ samples: 20, p50Ms: Math.min(p95Ms, 3), p95Ms });

test("sustained high render pressure halves a fast requested capture rate", () => {
  const policy = new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(9), 90, 0, 1), 90);
  assert.equal(policy.observe(sample(9), 90, 500, 2), 45);
});

test("alternating ordinary and severe render pressure still reduces pacing and needs repeated severe evidence",()=>{
  const policy=new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(9),90,0,1),90);
  assert.equal(policy.observe(sample(24),90,500,2),45,"ordinary and severe windows both count toward moderate pressure");
  assert.equal(policy.observe(sample(9),90,1_000,3),45,"ordinary pressure cannot escalate the severe tier");
  assert.equal(policy.observe(sample(24),90,1_500,4),45,"one severe window after ordinary pressure does not escalate");
  assert.equal(policy.observe(sample(24),90,2_000,5),22.5,"consecutive severe windows tighten the capture ceiling");
});

test("severe pressure recovers one capture tier at a time after separate healthy windows", () => {
  const policy = new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(24), 90, 0, 1), 90);
  assert.equal(policy.observe(sample(24), 90, 500, 2), 22.5);
  for (let index = 0; index < 5; index++) {
    assert.equal(policy.observe(sample(3), 90, 1_000 + index * 2_000, 3 + index), 22.5);
  }
  assert.equal(policy.observe(sample(3), 90, 11_000, 8), 45);
  for (let index = 0; index < 5; index++) {
    assert.equal(policy.observe(sample(3), 90, 12_000 + index * 2_000, 9 + index), 45);
  }
  assert.equal(policy.observe(sample(3), 90, 22_000, 14), 90);
});

test("sustained slow native frame replies halve capture rate even when GPU draw is healthy", () => {
  const policy = new CaptureFramePacingPolicy();
  const evidence = { ...sample(3), replyP95Ms: 30 };
  assert.equal(policy.observe(evidence, 90, 0, 1), 90);
  assert.equal(policy.observe(evidence, 90, 500, 2), 45);
});

test("native reply pressure threshold follows the requested frame budget", () => {
  const fast = new CaptureFramePacingPolicy();
  assert.equal(fast.observe({ ...sample(3), replyP95Ms: 15 }, 90, 0, 1), 90);
  assert.equal(fast.observe({ ...sample(3), replyP95Ms: 15 }, 90, 500, 2), 45);

  const relaxed = new CaptureFramePacingPolicy();
  assert.equal(relaxed.observe({ ...sample(3), replyP95Ms: 30 }, 30, 0, 1), 30);
  assert.equal(relaxed.observe({ ...sample(3), replyP95Ms: 30 }, 30, 500, 2), 30);
});

test("capture pressure never widens its ceiling when the requested frame rate increases",()=>{
  const policy=new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(13),60,0,1),60);
  assert.equal(policy.observe(sample(13),60,500,2),30);
  assert.equal(policy.limit(90,600),30);
  assert.equal(policy.observe(sample(13),90,1_000,3),30);
  assert.equal(policy.observe(sample(24),30,1_500,4),15);
});

test("capture ceiling tightens on severe escalation and clears on reset or stale severe evidence",()=>{
  const policy=new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(24),90,0,1),90);
  assert.equal(policy.observe(sample(24),90,500,2),22.5);
  assert.equal(policy.observe(sample(24),120,1_000,3),22.5,"pressure escalation cannot widen the quarter-rate cap");
  policy.reset();
  assert.equal(policy.limit(120,1_001),120);
  assert.equal(policy.observe(sample(24),90,2_000,1),90);
  assert.equal(policy.observe(sample(24),90,2_500,2),22.5);
  assert.equal(policy.limit(90,7_501),90,"stale severe evidence clears the absolute cap");
});

test("sustained native IPC failures reduce capture and must clear before recovery", () => {
  const policy = new CaptureFramePacingPolicy();
  const failed = { ...sample(3), failedRequestPercent: 10 };
  assert.equal(policy.observe(failed, 60, 0, 1), 60);
  assert.equal(policy.observe(failed, 60, 500, 2), 30);
  const recovered = { ...sample(3), failedRequestPercent: 0 };
  for (let index = 0; index < 5; index++) {
    assert.equal(policy.observe(recovered, 60, 1_000 + index * 2_000, 3 + index), 30);
  }
  assert.equal(policy.observe(recovered, 60, 11_000, 8), 60);
});

test("native reply pressure must recover before the capture ceiling is released", () => {
  const policy = new CaptureFramePacingPolicy();
  policy.observe({ ...sample(9), replyP95Ms: 30 }, 90, 0, 1);
  policy.observe({ ...sample(9), replyP95Ms: 30 }, 90, 500, 2);
  assert.equal(policy.observe({ ...sample(3), replyP95Ms: 30 }, 90, 1_000, 3), 45);
  const healthy = { ...sample(3), replyP95Ms: 8 };
  for (let index = 0; index < 5; index++) {
    assert.equal(policy.observe(healthy, 90, 2_000 + index * 2_000, 4 + index), 45);
  }
  assert.equal(policy.observe(healthy, 90, 13_500, 9), 90);
});

test("pressure does not reduce a request whose frame budget is already healthy", () => {
  const policy = new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(8), 30, 0, 1), 30);
  assert.equal(policy.observe(sample(8), 30, 500, 2), 30);
});

test("recovery needs six fresh samples and ten seconds of healthy timing", () => {
  const policy = new CaptureFramePacingPolicy();
  policy.observe(sample(9), 90, 0, 1);
  assert.equal(policy.observe(sample(9), 90, 500, 2), 45);
  for (let index = 0; index < 5; index++) {
    assert.equal(policy.observe(sample(3), 90, 1_000 + index * 2_000, 3 + index), 45);
  }
  assert.equal(policy.observe(sample(3), 90, 12_500, 8), 90);
});

test("low requests are never raised while pressure is active", () => {
  const policy = new CaptureFramePacingPolicy();
  policy.observe(sample(9), 90, 0, 1);
  policy.observe(sample(9), 90, 500, 2);
  assert.equal(policy.limit(10), 10);
  assert.equal(policy.limit(20), 15);
});

test("invalid, stale and out-of-order evidence cannot create a pressure state", () => {
  const policy = new CaptureFramePacingPolicy();
  assert.equal(policy.observe(undefined, 90, 0, 1), 90);
  assert.equal(policy.observe(sample(9), 90, 6_000, 2), 90);
  assert.equal(policy.observe(sample(9), 90, 5_000, 3), 90);
  assert.equal(policy.observe({ samples: 19, p50Ms: 9, p95Ms: 9 }, 90, 6_500, 4), 90);

  const pressured = new CaptureFramePacingPolicy();
  pressured.observe(sample(9), 90, 0, 1);
  assert.equal(pressured.observe(sample(9), 90, 500, 2), 45);
  assert.equal(pressured.observe(undefined, 90, 1_000, 3), 45);
  assert.equal(pressured.observe(sample(9), 90, 7_000, 4), 90,"expired render evidence clears the stale pressure ceiling");
});

test("repeated pressure summaries do not count as new measurement windows", () => {
  const policy = new CaptureFramePacingPolicy();
  assert.equal(policy.observe(sample(9), 90, 0, 1), 90);
  assert.equal(policy.observe(sample(9), 90, 500, 1), 90);
  assert.equal(policy.observe(sample(9), 90, 1_000, 2), 45);
});

test("repeated recovery summaries do not advance the recovery hysteresis", () => {
  const policy = new CaptureFramePacingPolicy();
  policy.observe(sample(9), 90, 0, 1);
  policy.observe(sample(9), 90, 500, 2);
  assert.equal(policy.observe(sample(3), 90, 1_000, 3), 45);
  assert.equal(policy.observe(sample(3), 90, 1_200, 3), 45,"a repeated summary does not refresh stale-pressure evidence");
  for (let index = 0; index < 4; index++) {
    assert.equal(policy.observe(sample(3), 90, 3_000 + index * 2_000, 4 + index), 45);
  }
  assert.equal(policy.observe(sample(3), 90, 11_000, 8), 90);
});

test("stale render-pressure evidence releases the capture ceiling after five seconds",()=>{
  const policy=new CaptureFramePacingPolicy();
  policy.observe(sample(9),90,0,1);
  assert.equal(policy.observe(sample(9),90,500,2),45);
  assert.equal(policy.limit(90,5_500),45,"the pressure ceiling remains active through the five-second evidence freshness window");
  assert.equal(policy.limit(90,5_501),90,"an idle interval without fresh draw evidence cannot keep capture throttled indefinitely");
});
