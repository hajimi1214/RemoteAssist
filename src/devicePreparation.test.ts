import assert from "node:assert/strict";
import test from "node:test";
import { devicePreparationMessage, selectDevicePreparationState, updateDevicePreparationError } from "./devicePreparation.ts";
import { friendlyError } from "./ux.ts";
import { SignalingHttpError } from "./signaling.ts";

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

test("device bootstrap stores only the safe mapped error text", () => {
  const sensitiveServerBody = "private database detail and token value";
  const safeReason = friendlyError(new SignalingHttpError(403, sensitiveServerBody));
  const storedReason = updateDevicePreparationError("", safeReason);
  const message = devicePreparationMessage("failed", storedReason);
  assert.equal(storedReason, safeReason);
  assert.equal(message.includes(safeReason), true);
  assert.equal(message.includes(sensitiveServerBody), false);
});

test("automatic retries retain the last preparation failure reason", () => {
  const previousReason = "服务暂时不可用，请稍后重试。";
  const retainedReason = updateDevicePreparationError(previousReason, "");
  assert.equal(retainedReason, previousReason);
  assert.equal(devicePreparationMessage("preparing", retainedReason).includes(previousReason), true);
});

test("successful preparation and identity reset clear the previous failure reason", () => {
  const previousReason = "服务暂时不可用，请稍后重试。";
  const clearedOnReady = updateDevicePreparationError(previousReason, null);
  const resetForNewIdentity = updateDevicePreparationError(clearedOnReady, null);
  assert.equal(clearedOnReady, "");
  assert.equal(resetForNewIdentity, "");
});
