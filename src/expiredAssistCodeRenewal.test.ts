import assert from "node:assert/strict";
import test from "node:test";
import { renewExpiredAssistCode } from "./expiredAssistCodeRenewal.ts";

test("renews an expired unused assist code by stopping before starting", async () => {
  const calls: string[] = [];

  const renewed = await renewExpiredAssistCode({
    codeExpired: true,
    codeConsumed: false,
    stop: async () => { calls.push("stop"); },
    start: async () => { calls.push("start"); }
  });

  assert.equal(renewed, true);
  assert.deepEqual(calls, ["stop", "start"]);
});

test("propagates a stop failure without starting a new assist code", async () => {
  const failure = new Error("stop failed");
  let startCalled = false;

  await assert.rejects(
    renewExpiredAssistCode({
      codeExpired: true,
      codeConsumed: false,
      stop: async () => { throw failure; },
      start: async () => { startCalled = true; }
    }),
    error => error === failure
  );

  assert.equal(startCalled, false);
});

test("does not renew an unused assist code before expiry", async () => {
  let callbacks = 0;
  const renewed = await renewExpiredAssistCode({
    codeExpired: false,
    codeConsumed: false,
    stop: async () => { callbacks++; },
    start: async () => { callbacks++; }
  });

  assert.equal(renewed, false);
  assert.equal(callbacks, 0);
});

test("does not renew an expired assist code that was already consumed", async () => {
  let callbacks = 0;
  const renewed = await renewExpiredAssistCode({
    codeExpired: true,
    codeConsumed: true,
    stop: async () => { callbacks++; },
    start: async () => { callbacks++; }
  });

  assert.equal(renewed, false);
  assert.equal(callbacks, 0);
});
