import assert from "node:assert/strict";
import test from "node:test";
import { isServiceHealthCheckFresh, SERVICE_HEALTH_RESULT_TTL_MS } from "./serviceHealthCheckStatus.ts";

const address = "https://lan.example.test:8443";
const checkedAt = 100_000;

test("service health result is fresh for the matching address at its check time", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt }, address, checkedAt), true);
});

test("service health result TTL is 30 seconds", () => {
  assert.equal(SERVICE_HEALTH_RESULT_TTL_MS, 30_000);
});

test("service health result with age 30,000 ms remains fresh", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt }, address, checkedAt + SERVICE_HEALTH_RESULT_TTL_MS), true);
});

test("service health result with age 30,001 ms is expired", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt }, address, checkedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1), false);
});

test("missing service health result is not fresh", () => {
  assert.equal(isServiceHealthCheckFresh(null, address, checkedAt), false);
});

test("service health result for a different address is not fresh", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt }, "https://other.example.test:8443", checkedAt), false);
});

test("future service health result is not fresh", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt: checkedAt + 1 }, address, checkedAt), false);
});

test("service health result with a NaN timestamp is not fresh", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt: Number.NaN }, address, checkedAt), false);
});

test("service health result with a positive infinite timestamp is not fresh", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt: Number.POSITIVE_INFINITY }, address, checkedAt), false);
});

test("service health result with a negative infinite timestamp is not fresh", () => {
  assert.equal(isServiceHealthCheckFresh({ address, checkedAt: Number.NEGATIVE_INFINITY }, address, checkedAt), false);
});
