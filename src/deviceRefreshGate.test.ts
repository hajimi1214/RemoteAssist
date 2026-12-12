import assert from "node:assert/strict";
import test from "node:test";
import { DeviceRefreshGate } from "./deviceRefreshGate.ts";

test("one manual refresh per account runs at a time and becomes available after completion", () => {
  const gate = new DeviceRefreshGate();
  const request = gate.begin("account-a");

  assert.notEqual(request, null);
  assert.equal(gate.isRefreshing("account-a"), true);
  assert.equal(gate.begin("account-a"), null);
  assert.equal(gate.finish("account-a", request!), true);
  assert.equal(gate.isRefreshing("account-a"), false);
  assert.notEqual(gate.begin("account-a"), null);
});

test("a failed refresh releases the gate so the user can retry", async () => {
  const gate = new DeviceRefreshGate();
  const request = gate.begin("account-a");
  assert.notEqual(request, null);

  try {
    await Promise.reject(new Error("synthetic refresh failure"));
  } catch {
    assert.equal(gate.isRefreshing("account-a"), true);
  } finally {
    gate.finish("account-a", request!);
  }

  assert.equal(gate.isRefreshing("account-a"), false);
  assert.notEqual(gate.begin("account-a"), null);
});

test("a stale request from the previous account cannot release the new account refresh", () => {
  const gate = new DeviceRefreshGate();
  const oldRequest = gate.begin("account-a");
  const currentRequest = gate.begin("account-b");

  assert.notEqual(oldRequest, null);
  assert.notEqual(currentRequest, null);
  assert.equal(gate.finish("account-a", oldRequest!), false);
  assert.equal(gate.isRefreshing("account-b"), true);
  assert.equal(gate.begin("account-b"), null);
  assert.equal(gate.finish("account-b", currentRequest!), true);
});
