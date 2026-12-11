import assert from "node:assert/strict";
import test from "node:test";
import { selectDevicePreparationState } from "./devicePreparation.ts";

test("signed-in users without a device see preparation while connecting", () => {
  assert.equal(selectDevicePreparationState(true, false, "Connecting"), "preparing");
});

test("signed-in users without a device see a preparation failure when disconnected", () => {
  assert.equal(selectDevicePreparationState(true, false, "Disconnected"), "failed");
});

test("a ready device suppresses preparation even if its service later disconnects", () => {
  for (const serviceStatus of ["Connecting", "Connected", "Disconnected"]) {
    assert.equal(selectDevicePreparationState(true, true, serviceStatus), null);
  }
});

test("guests never see signed-in device preparation states", () => {
  for (const deviceReady of [false, true]) {
    for (const serviceStatus of ["Connecting", "Connected", "Disconnected"]) {
      assert.equal(selectDevicePreparationState(false, deviceReady, serviceStatus), null);
    }
  }
});
