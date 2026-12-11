import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { shouldShowServiceSetupPrompt } from "./deviceEmptyState.ts";
import type { Device } from "./signaling.ts";

test("offers setup when no other device exists in the unfiltered all-devices view", () => {
  assert.equal(shouldShowServiceSetupPrompt(0, "all", "", "all"), true);
  assert.equal(shouldShowServiceSetupPrompt(0, "all", "   ", "all"), true);
});

test("does not offer setup for an empty favorites collection", () => {
  assert.equal(shouldShowServiceSetupPrompt(0, "favorites", "", "all"), false);
});

test("does not offer setup when a search has no matches", () => {
  assert.equal(shouldShowServiceSetupPrompt(0, "all", "missing-device", "all"), false);
});

test("does not offer setup when a filter has no matches", () => {
  for (const filter of ["online", "offline", "windows"] as const) {
    assert.equal(shouldShowServiceSetupPrompt(0, "all", "", filter), false, filter);
  }
});

test("does not offer setup when at least one other device exists", () => {
  assert.equal(shouldShowServiceSetupPrompt(1, "all", "", "all"), false);
});

const currentDevice: Device = {
  id: "current-device",
  userId: "same-account",
  deviceName: "First-login PC",
  deviceFingerprint: "current-fingerprint",
  osName: "Windows",
  appVersion: "0.15.1-alpha",
  note: "",
  lastSeenAt: "2026-12-12T10:00:00Z",
  online: true,
  current: true,
};

async function renderWorkspace(devices: Device[], current: Device | null) {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { DeviceWorkspace } = await server.ssrLoadModule("/src/DeviceWorkspace.tsx");
    return renderToStaticMarkup(createElement(DeviceWorkspace, {
      devices,
      currentDevice: current,
      onConnect: () => {},
      onRefresh: () => {},
      onUpdateNote: async () => { throw new Error("not used for an empty list"); },
      onRevokeDevice: async () => {},
      onOpenServiceSettings: () => {},
    }));
  } finally {
    await server.close();
  }
}

test("renders the same-service account guidance and connection-service settings action for a truly empty list", async () => {
  const html = await renderWorkspace([], null);
  assert.match(html, /另一台电脑上连接同一连接服务，并用同一账号登录，同时保持 RemoteAssist 运行/);
  assert.match(html, /<button type="button" class="secondary-action">检查连接服务<\/button>/);
});

test("keeps the current-device card and shows service guidance after first login with only this device", async () => {
  const html = await renderWorkspace([currentDevice], currentDevice);
  assert.match(html, /class="device-desktop-card"/);
  assert.match(html, /这是当前设备/);
  assert.match(html, /另一台电脑上连接同一连接服务，并用同一账号登录，同时保持 RemoteAssist 运行/);
  assert.match(html, />检查连接服务<\/button>/);
});

test("does not count the current device as another device when its list current flag is missing", async () => {
  const html = await renderWorkspace([{ ...currentDevice, current: false }], currentDevice);
  assert.match(html, /这是当前设备/);
  assert.match(html, />检查连接服务<\/button>/);
});

test("hides service guidance once a remote device is present", async () => {
  const remoteDevice = { ...currentDevice, id: "remote-device", deviceName: "Remote PC", current: false };
  const html = await renderWorkspace([currentDevice, remoteDevice], currentDevice);
  assert.match(html, /Remote PC/);
  assert.doesNotMatch(html, /另一台电脑上连接同一连接服务/);
  assert.doesNotMatch(html, />检查连接服务<\/button>/);
});
