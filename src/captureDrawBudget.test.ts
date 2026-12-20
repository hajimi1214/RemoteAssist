import assert from "node:assert/strict";
import test from "node:test";
import { CaptureDrawBudgetPolicy, DEFAULT_CAPTURE_DAMAGE_DRAW_BUDGET, PRESSURED_CAPTURE_DAMAGE_DRAW_BUDGET } from "./captureDrawBudget.ts";

const sample = (p50Ms: number, p95Ms: number) => ({ samples: 20, p50Ms, p95Ms });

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
