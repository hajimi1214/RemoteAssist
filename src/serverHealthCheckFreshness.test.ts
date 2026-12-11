import assert from "node:assert/strict";
import test from "node:test";
import { claimServiceHealthAutoCheck, isServiceHealthCheckFresh, SERVICE_HEALTH_RESULT_TTL_MS } from "./serviceHealthCheckStatus.ts";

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

test("first automatic service health check claims its address", () => {
  const checkedAddresses = new Set<string>();

  assert.equal(claimServiceHealthAutoCheck(checkedAddresses, address, null, false, checkedAt), true);
  assert.deepEqual([...checkedAddresses], [address]);
});

test("fresh success and failure results keep their address claimed within the TTL", () => {
  for (const ok of [true, false]) {
    const checkedAddresses = new Set([address]);
    const result = { address, checkedAt, ok, message: ok ? "healthy" : "unavailable" };

    assert.equal(
      claimServiceHealthAutoCheck(checkedAddresses, address, result, false, checkedAt + SERVICE_HEALTH_RESULT_TTL_MS),
      false,
    );
    assert.deepEqual([...checkedAddresses], [address]);
  }
});

test("expired result allows one automatic re-claim for the same address", () => {
  const checkedAddresses = new Set([address]);
  const expiredResult = { address, checkedAt, ok: true, message: "previous result" };
  const now = checkedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1;

  assert.equal(claimServiceHealthAutoCheck(checkedAddresses, address, expiredResult, false, now), true);
  assert.deepEqual([...checkedAddresses], [address]);

  const refreshedResult = { address, checkedAt: now, ok: false, message: "refreshed result" };
  assert.equal(claimServiceHealthAutoCheck(checkedAddresses, address, refreshedResult, false, now), false);
  assert.deepEqual([...checkedAddresses], [address]);
});

test("in-flight automatic service health check cannot be claimed again", () => {
  const checkedAddresses = new Set([address]);
  const expiredResult = { address, checkedAt, ok: true, message: "previous result" };

  assert.equal(
    claimServiceHealthAutoCheck(
      checkedAddresses,
      address,
      expiredResult,
      true,
      checkedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1,
    ),
    false,
  );
  assert.deepEqual([...checkedAddresses], [address]);
});

test("automatic service health claims are isolated by address", () => {
  const otherAddress = "https://other.example.test:8443";
  const checkedAddresses = new Set([address]);
  const result = { address, checkedAt, ok: true, message: "current result" };

  assert.equal(claimServiceHealthAutoCheck(checkedAddresses, otherAddress, result, false, checkedAt), true);
  assert.deepEqual([...checkedAddresses].sort(), [address, otherAddress].sort());
  assert.equal(
    claimServiceHealthAutoCheck(checkedAddresses, otherAddress, { ...result, address: otherAddress }, false, checkedAt),
    false,
  );
  assert.deepEqual([...checkedAddresses].sort(), [address, otherAddress].sort());
});
