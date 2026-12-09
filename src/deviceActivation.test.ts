import assert from "node:assert/strict";
import test from "node:test";
import { activateDeviceFromList, canDirectControl, classifyDirectControlClient } from "./deviceActivation.ts";
import type { Device } from "./signaling.ts";

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: "target-device",
    userId: "same-account",
    deviceName: "Remote PC",
    deviceFingerprint: "target-fingerprint",
    osName: "Windows",
    appVersion: "0.15.1-alpha",
    note: "",
    lastSeenAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    online: true,
    current: false,
    ...overrides,
  };
}

test("activating an online supported Windows device starts direct control in one action", () => {
  const target = device();
  const controller = device({ id: "controller-device", current: true });
  const calls: string[] = [];

  const action = activateDeviceFromList(target, controller, selected => calls.push(`connect:${selected.id}`), selected => calls.push(`inspect:${selected.id}`));

  assert.equal(action, "connected");
  assert.deepEqual(calls, ["connect:target-device"]);
});

test("offline, current, unsupported, and non-Windows devices do not start control", () => {
  const controller = device({ id: "controller-device", current: true });
  const unavailable = [
    device({ online: false }),
    device({ current: true }),
    device({ appVersion: "0.9.9" }),
    device({ osName: "Android" }),
  ];

  for (const target of unavailable) assert.equal(canDirectControl(target, controller), false);
  assert.equal(canDirectControl(device(), null), false);
});

test("classifies versions below the direct-control minimum as outdated", () => {
  assert.equal(classifyDirectControlClient({ appVersion: "0.9.9" }), "outdated");
});

test("classifies the minimum version forms and newer clients as supported", () => {
  for (const appVersion of ["0.10", "0.10.0-alpha", "0.10.0", "0.11.2", "1.0.0"]) {
    assert.equal(classifyDirectControlClient({ appVersion }), "supported", appVersion);
  }
});

test("classifies missing and malformed versions as unknown", () => {
  for (const appVersion of ["", "   ", "unknown", "0.10.x", "0.10.0.1", "0.10-alpha", "0.10+build", "9007199254740992.0.0"]) {
    assert.equal(classifyDirectControlClient({ appVersion }), "unknown", JSON.stringify(appVersion));
  }
});

test("unknown client versions remain ineligible for direct control", () => {
  const controller = device({ id: "controller-device", current: true });
  for (const appVersion of ["", "unknown", "0.10.x", "0.10-alpha", "0.10+build"]) {
    assert.equal(canDirectControl(device({ appVersion }), controller), false, JSON.stringify(appVersion));
  }
});
