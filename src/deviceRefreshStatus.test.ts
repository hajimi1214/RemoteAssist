import assert from "node:assert/strict";
import test from "node:test";
import { deviceRefreshErrorAfterListResult, serviceReachableAfterDeviceRefresh } from "./deviceRefreshStatus.ts";

test("a successful heartbeat and device list report the signaling API reachable", () => {
  assert.equal(serviceReachableAfterDeviceRefresh(true, true), true);
});

test("a successful device list reports the signaling API reachable when heartbeat fails", () => {
  assert.equal(serviceReachableAfterDeviceRefresh(false, true), true);
});

test("service remains reachable when any other request succeeds but the device list fails", () => {
  assert.equal(serviceReachableAfterDeviceRefresh(true, false), true);
});

test("the signaling API is unreachable only when both device refresh requests fail", () => {
  assert.equal(serviceReachableAfterDeviceRefresh(false, false), false);
});

test("a successful device-list refresh clears only its own prior error", () => {
  let deviceListError = "previous list failure";
  const globalError = "credential storage warning";
  deviceListError = deviceRefreshErrorAfterListResult(true);

  assert.equal(deviceListError, "");
  assert.equal(globalError, "credential storage warning");
});

test("a failed device-list refresh stores its error even when heartbeat succeeds", () => {
  const heartbeatOk = true;
  const listError = deviceRefreshErrorAfterListResult(false, "device list unavailable");

  assert.equal(serviceReachableAfterDeviceRefresh(heartbeatOk, false), true);
  assert.equal(listError, "device list unavailable");
});
