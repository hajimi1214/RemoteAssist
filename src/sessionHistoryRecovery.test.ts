import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { SessionSummary } from "./sessionJournal.ts";
import type { Device } from "./signaling.ts";

let server: ViteDevServer;
let sessionHistoryRecoveryTarget: typeof import("./sessionHistoryRecovery.ts").sessionHistoryRecoveryTarget;
let DeviceWorkspace: (props: Record<string, unknown>) => React.ReactNode;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  const [recoveryModule, workspaceModule] = await Promise.all([
    server.ssrLoadModule("/src/sessionHistoryRecovery.ts"),
    server.ssrLoadModule("/src/DeviceWorkspace.tsx"),
  ]);
  sessionHistoryRecoveryTarget = recoveryModule.sessionHistoryRecoveryTarget;
  DeviceWorkspace = workspaceModule.DeviceWorkspace;
});

after(async () => { await server?.close(); });

const baseRecord: SessionSummary = {
  id: "local-history-recovery-001",
  role: "control",
  startedAt: 1000,
  connectedAt: null,
  endedAt: 2000,
  outcome: "interrupted",
  route: "Unknown",
};

test("failed, interrupted, and expired control records return a trimmed search term", () => {
  const records: SessionSummary[] = [
    { ...baseRecord, id: "local-failed-recovery-001", connectedAt: null, outcome: "interrupted", targetName: "  值班控制机  " },
    { ...baseRecord, id: "local-interrupted-recovery-01", connectedAt: 1500, outcome: "interrupted", targetName: " 值班控制机 " },
    { ...baseRecord, id: "local-expired-recovery-001", outcome: "expired", targetName: " 值班控制机 " },
  ];

  for (const record of records) {
    assert.equal(sessionHistoryRecoveryTarget(record), "值班控制机", record.id);
  }
});

test("empty or whitespace-only device names do not start a device search", () => {
  for (const targetName of ["", "   ", "\t\n"]) {
    assert.equal(sessionHistoryRecoveryTarget({ ...baseRecord, targetName }), null, JSON.stringify(targetName));
  }
});

test("share, legacy, and completed records preserve their existing recovery path", () => {
  assert.equal(sessionHistoryRecoveryTarget({ ...baseRecord, role: "share", targetName: "共享目标" }), null);
  assert.equal(sessionHistoryRecoveryTarget(baseRecord), null);
  assert.equal(sessionHistoryRecoveryTarget({ ...baseRecord, connectedAt: 1500, outcome: "completed", targetName: "已完成设备" }), null);
});

const currentDevice: Device = {
  id: "current-device",
  userId: "same-account",
  deviceName: "当前设备",
  deviceFingerprint: "current-fingerprint",
  osName: "Windows",
  appVersion: "0.15.1-alpha",
  note: "",
  lastSeenAt: "2026-12-12T10:00:00Z",
  online: true,
  current: true,
};

function makeDevice(id: string, deviceName: string): Device {
  return {
    ...currentDevice,
    id,
    deviceName,
    deviceFingerprint: `${id}-fingerprint`,
    online: true,
    current: false,
  };
}

test("App passes recovery search only to the device query, without connecting", async () => {
  const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  const workspaceSource = readFileSync(new URL("./DeviceWorkspace.tsx", import.meta.url), "utf8");
  const sessionsRoute = appSource.match(/<SessionsPage[^\n]+/)?.[0];
  const workspaceRoute = appSource.match(/<DeviceWorkspace[^\n]+/)?.[0];
  const connectButton = workspaceSource.match(/const connectButton = ([^\n]+)/)?.[1];

  assert.ok(sessionsRoute, "find the actual session history route");
  assert.ok(workspaceRoute, "find the actual device workspace route");
  assert.match(sessionsRoute, /onDevices=\{searchTerm\s*=>/);
  assert.match(sessionsRoute, /searchTerm/);
  assert.match(sessionsRoute, /navigate\("My Devices"\)/);
  assert.doesNotMatch(sessionsRoute, /connectDevice\s*\(/);
  assert.doesNotMatch(sessionsRoute, /localStorage|sessionStorage/);
  assert.match(workspaceRoute, /initialSearchQuery=\{[^}]+\}/);
  assert.ok(connectButton, "find the explicit per-device connect button");
  assert.match(connectButton, /disabled=\{!readyToConnect\(item,currentDevice\)\s*\|\|\s*recoverySearchActive\s*&&\s*target\?\.id\s*!==\s*item\.id\}/);
  assert.match(connectButton, /onClick=\{\(\)=>onConnect\(item\)\}/);
});

test("a matching name filters duplicate devices without selecting or connecting one", async () => {
  let connectCalls = 0;
  const devices = [
    currentDevice,
    makeDevice("matching-device-one", "值班控制机"),
    makeDevice("matching-device-two", "值班控制机"),
    makeDevice("unmatched-device", "会议室电脑"),
  ];
  const html = renderToStaticMarkup(createElement(DeviceWorkspace, {
    devices,
    currentDevice,
    initialSearchQuery: "值班控制机",
    onConnect() { connectCalls++; },
    onRefresh: async () => {},
    onUpdateNote: async () => { throw new Error("unexpected note update"); },
    onRevokeDevice: async () => {},
    onOpenServiceSettings() {},
  }));

  assert.match(html, /<input type="search"[^>]*value="值班控制机"/);
  assert.match(html, /找到 2 台设备/);
  assert.equal((html.match(/aria-label="值班控制机，Windows，在线"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /会议室电脑/);
  assert.doesNotMatch(html, /device-nav-active/);
  assert.doesNotMatch(html, /class="device-stage"/);
  assert.match(html, /找到 2 台匹配设备/);
  assert.match(html, /请从设备列表中选择要查看或连接的设备/);
  assert.doesNotMatch(html, /没有符合条件的设备/);
  assert.equal(connectCalls, 0);
});
