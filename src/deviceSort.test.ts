import assert from "node:assert/strict";
import test from "node:test";
import { sortDevices } from "./deviceSort.ts";
import type { Device } from "./signaling.ts";

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: "device-id",
    userId: "same-account",
    deviceName: "Remote PC",
    deviceFingerprint: "fingerprint",
    osName: "Windows",
    appVersion: "0.15.1-alpha",
    note: "",
    lastSeenAt: "2026-01-01T00:00:00Z",
    online: true,
    current: false,
    ...overrides,
  };
}

test("name sort prioritizes notes over device names", () => {
  const devices = [
    device({ id: "note-first", deviceName: "设备乙", note: "设备甲" }),
    device({ id: "name-first", deviceName: "设备甲", note: "设备乙" }),
  ];

  assert.deepEqual(sortDevices(devices, "name").map(item => item.id), ["note-first", "name-first"]);
});

test("name sort uses natural zh-CN ordering for numeric names", () => {
  const devices = [
    device({ id: "ten", deviceName: "设备10", note: "" }),
    device({ id: "two", deviceName: "设备2", note: "" }),
  ];

  assert.deepEqual(sortDevices(devices, "name").map(item => item.id), ["two", "ten"]);
});

test("last-seen sort places newer valid timestamps first and invalid timestamps last", () => {
  const devices = [
    device({ id: "older", deviceName: "设备2", lastSeenAt: "2026-01-01T00:00:00Z" }),
    device({ id: "missing", deviceName: "设备4", lastSeenAt: "" }),
    device({ id: "newer", deviceName: "设备10", lastSeenAt: "2026-02-01T00:00:00Z" }),
    device({ id: "invalid", deviceName: "设备1", lastSeenAt: "not-a-date" }),
  ];

  assert.deepEqual(sortDevices(devices, "lastSeen").map(item => item.id), ["newer", "older", "invalid", "missing"]);
});

test("equal sort keys use deterministic secondary keys and do not mutate the input", () => {
  const devices = [
    device({ id: "device-b", deviceName: "同名", lastSeenAt: "2026-01-01T00:00:00Z" }),
    device({ id: "device-a", deviceName: "同名", lastSeenAt: "2026-01-01T00:00:00Z" }),
  ];
  const originalOrder = devices.map(item => item.id);

  assert.deepEqual(sortDevices(devices, "name").map(item => item.id), ["device-a", "device-b"]);
  assert.deepEqual(sortDevices(devices, "lastSeen").map(item => item.id), ["device-a", "device-b"]);
  assert.deepEqual(devices.map(item => item.id), originalOrder);
});
