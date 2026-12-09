import assert from "node:assert/strict";
import test from "node:test";
import type { Device } from "./signaling.ts";
import { devicesAfterListRefreshFailure, devicesAfterListRefreshSuccess } from "./devicePresence.ts";

function device(id: string, online: boolean, current = false, lastSeenAt = "2026-01-01T00:00:00.000Z"): Device {
  return {
    id,
    userId: "user-1",
    deviceName: id,
    deviceFingerprint: `fingerprint-${id}`,
    osName: "Windows",
    appVersion: "0.15.1-alpha",
    note: "",
    lastSeenAt,
    online,
    current
  };
}

test("failed device-list refresh expires remote online state but keeps a successful local heartbeat", () => {
  const local = device("local", true, true);
  const remoteOnline = device("remote-online", true);
  const remoteOffline = device("remote-offline", false);
  const heartbeat = device("local", true, false, "2026-01-01T00:01:00.000Z");

  const next = devicesAfterListRefreshFailure([local, remoteOnline, remoteOffline], heartbeat);

  assert.deepEqual(next, [
    { ...heartbeat, current: true },
    { ...remoteOnline, online: false },
    remoteOffline
  ]);
  assert.equal(local.lastSeenAt, "2026-01-01T00:00:00.000Z", "cached input remains unchanged");
});

test("failed device-list refresh marks all cached devices offline when heartbeat also failed", () => {
  const local = device("local", true, true);
  const remote = device("remote", true);

  assert.deepEqual(devicesAfterListRefreshFailure([local, remote], null), [
    { ...local, online: false },
    { ...remote, online: false }
  ]);
});

test("successful local heartbeat is added when the device list cache is empty", () => {
  const heartbeat = device("local", true, false);

  assert.deepEqual(devicesAfterListRefreshFailure([], heartbeat), [{ ...heartbeat, current: true }]);
});

test("successful device-list refresh prefers the current device heartbeat over a stale list entry", () => {
  const staleLocal = device("local", false, false, "2026-01-01T00:00:00.000Z");
  const remote = device("remote", true);
  const heartbeat = device("local", true, false, "2026-01-01T00:01:00.000Z");

  assert.deepEqual(devicesAfterListRefreshSuccess([staleLocal, remote], heartbeat), [
    { ...heartbeat, current: true },
    remote
  ]);
  assert.equal(staleLocal.online, false, "cached input remains unchanged");
});

test("successful device-list refresh leaves the server snapshot unchanged when heartbeat fails", () => {
  const serverSnapshot = [device("local", false), device("remote", true)];

  assert.deepEqual(devicesAfterListRefreshSuccess(serverSnapshot, null), serverSnapshot);
});

test("successful local heartbeat is added when a successful device list omits it", () => {
  const remote = device("remote", true);
  const heartbeat = device("local", true, false);

  assert.deepEqual(devicesAfterListRefreshSuccess([remote], heartbeat), [
    { ...heartbeat, current: true },
    remote
  ]);
});
