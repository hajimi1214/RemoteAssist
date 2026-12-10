import assert from "node:assert/strict";
import test from "node:test";
import { DeviceRefreshEpochs } from "./deviceRefreshEpoch.ts";

test("an older completed result is applied while a newer request is still pending", () => {
  const epochs = new DeviceRefreshEpochs();
  const older = epochs.beginRequest();
  epochs.beginRequest();
  const applied: number[] = [];

  assert.equal(epochs.applyResult(older, () => applied.push(older)), true);
  assert.deepEqual(applied, [older]);
});

test("a newer completed list result rejects an older late response", () => {
  const epochs = new DeviceRefreshEpochs();
  const older = epochs.beginRequest();
  const newer = epochs.beginRequest();
  const applied: number[] = [];

  assert.equal(epochs.applyResult(newer, () => applied.push(newer)), true);
  assert.equal(epochs.applyResult(older, () => applied.push(older)), false);
  assert.deepEqual(applied, [newer]);
});

test("one request applies its device list and heartbeat as one ordered result", () => {
  const epochs = new DeviceRefreshEpochs();
  const older = epochs.beginRequest();
  const newer = epochs.beginRequest();
  const applied: string[] = [];

  assert.equal(epochs.applyResult(newer, () => applied.push("new list and heartbeat")), true);
  assert.equal(epochs.applyResult(older, () => applied.push("stale list and heartbeat")), false);
  assert.deepEqual(applied, ["new list and heartbeat"]);
});

test("a successful device note update invalidates pending list results but allows a later refresh", () => {
  const epochs = new DeviceRefreshEpochs();
  const pendingListRequest = epochs.beginRequest();
  const applied: string[] = [];

  epochs.invalidatePendingRequests();

  assert.equal(epochs.applyResult(pendingListRequest, () => applied.push("stale device list")), false);
  const followupListRequest = epochs.beginRequest();
  assert.equal(epochs.applyResult(followupListRequest, () => applied.push("fresh device list")), true);
  assert.deepEqual(applied, ["fresh device list"]);
});
