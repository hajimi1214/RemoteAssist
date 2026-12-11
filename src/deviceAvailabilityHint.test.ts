import assert from "node:assert/strict";
import test from "node:test";
import { deviceAvailabilityHint } from "./deviceAvailabilityHint.ts";
import type { PresenceDevice } from "./devicePresence.ts";

function device(overrides: Partial<PresenceDevice> = {}): PresenceDevice {
  return {
    id: "target-device",
    userId: "same-account",
    deviceName: "Remote PC",
    deviceFingerprint: "target-fingerprint",
    osName: "Windows",
    appVersion: "0.15.1-alpha",
    note: "",
    lastSeenAt: "2026-12-12T04:00:00.000Z",
    createdAt: "2026-12-12T04:00:00.000Z",
    online: true,
    current: false,
    ...overrides,
  };
}

const controller = device({ id: "controller-device", current: true });

test("current-device hint takes precedence through either current marker or matching ID", () => {
  for (const target of [
    device({ current: true, online: false, osName: "Android", appVersion: "0.9.9", presenceUnknown: true }),
    device({ id: controller.id, online: false, osName: "Android", appVersion: "0.9.9", presenceUnknown: true }),
  ]) {
    const hint = deviceAvailabilityHint(target, controller);
    assert.match(hint, /保持登录.*其他设备连接这台电脑/);
    assert.doesNotMatch(hint, /升级|离线|状态未知/);
  }
});

test("Android and Web Controller devices explain that they cannot be controlled remotely", () => {
  for (const osName of ["Android", "Web Controller"]) {
    const hint = deviceAvailabilityHint(device({ osName, appVersion: "0.9.9", online: false, presenceUnknown: true }), controller);
    assert.match(hint, /只能发起连接/);
    assert.match(hint, /不能作为被控电脑/);
    assert.match(hint, /请选择在线 Windows 电脑/);
    assert.doesNotMatch(hint, /升级|离线|状态未知/);
  }
});

test("other non-Windows devices keep the existing connection guidance", () => {
  for (const osName of ["Linux", "Browser"]) {
    const hint = deviceAvailabilityHint(device({ osName, appVersion: "0.9.9", online: false, presenceUnknown: true }), controller);
    assert.match(hint, /使用此设备连接同账号的在线电脑/);
    assert.doesNotMatch(hint, /升级|离线|状态未知/);
  }
});

test("outdated or unknown Windows versions prompt compatibility recovery before presence recovery", () => {
  const outdated = deviceAvailabilityHint(device({ appVersion: "0.9.9", online: false, presenceUnknown: true }), controller);
  assert.match(outdated, /升级/);
  assert.match(outdated, /0\.10/);
  assert.doesNotMatch(outdated, /离线|状态未知/);

  for (const appVersion of ["", "unknown", "0.10.x"]) {
    const hint = deviceAvailabilityHint(device({ appVersion, online: false, presenceUnknown: true }), controller);
    assert.match(hint, /版本|确认|更新/);
    assert.doesNotMatch(hint, /离线|状态未知/);
  }
});

test("unknown supported-device presence is not reported as offline", () => {
  const hint = deviceAvailabilityHint(device({ online: false, presenceUnknown: true }), controller);
  assert.match(hint, /状态|确认/);
  assert.match(hint, /刷新/);
  assert.doesNotMatch(hint, /离线/);
});

test("offline supported Windows devices offer startup, matching login, access, and refresh guidance", () => {
  const hint = deviceAvailabilityHint(device({ online: false }), controller);
  assert.match(hint, /打开|启动/);
  assert.match(hint, /RemoteAssist/);
  assert.match(hint, /同.*服务/);
  assert.match(hint, /同.*账号/);
  assert.match(hint, /登录/);
  assert.match(hint, /远程访问/);
  assert.match(hint, /恢复|开启/);
  assert.match(hint, /刷新/);
});

test("online supported Windows devices have no unavailable hint at and above the existing minimum", () => {
  for (const appVersion of ["0.10", "0.10.0-alpha", "0.10.0", "0.15.1-alpha", "1.0.0"]) {
    assert.equal(deviceAvailabilityHint(device({ appVersion }), controller), "", appVersion);
  }
});
