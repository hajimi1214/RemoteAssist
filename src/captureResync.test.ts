import assert from "node:assert/strict";
import test from "node:test";
import { CaptureResyncBudget } from "./captureResync.ts";

test("capture baseline resync retries are bounded", () => {
  const budget = new CaptureResyncBudget();
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), false);
});

test("a recovered full-frame baseline replenishes resync attempts", () => {
  const budget = new CaptureResyncBudget();
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), true);
  budget.reset();
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), true);
  assert.equal(budget.consumeAttempt(), false);
});
