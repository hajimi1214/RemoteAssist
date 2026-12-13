import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { Device } from "./signaling.ts";

let server: ViteDevServer;
let DeviceWorkspace: (props: Record<string, unknown>) => ReactNode;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ DeviceWorkspace } = await server.ssrLoadModule("/src/DeviceWorkspace.tsx"));
});

after(async () => { await server?.close(); });

const currentDevice: Device = {
  id: "current-device",
  userId: "same-account",
  deviceName: "Control PC",
  deviceFingerprint: "current-fingerprint",
  osName: "Windows",
  appVersion: "0.15.1-alpha",
  note: "",
  lastSeenAt: "2026-12-13T00:00:00.000Z",
  createdAt: "2026-12-13T00:00:00.000Z",
  online: true,
  current: true,
};

function remoteDevice(appVersion: string): Device {
  return {
    ...currentDevice,
    id: "remote-device",
    deviceName: "Assisted PC",
    deviceFingerprint: "remote-fingerprint",
    appVersion,
    current: false,
  };
}

function renderVersion(appVersion: string): string {
  return renderToStaticMarkup(createElement(DeviceWorkspace, {
    devices: [remoteDevice(appVersion)],
    currentDevice,
    onConnect() {},
    onRefresh: async () => {},
    onUpdateNote: async () => { throw new Error("unexpected note update"); },
    onRevokeDevice: async () => {},
    onOpenServiceSettings() {},
  }));
}

test("outdated Windows clients show a manual upgrade guide with the existing minimum version", () => {
  const html = renderVersion("0.9.9");

  assert.match(html, /需要升级电脑端/);
  assert.match(html, /查看升级方法/);
  assert.match(html, /0\.10/);
  assert.match(html, /被控电脑/);
  assert.match(html, /安装器/);
  assert.match(html, /Windows/);
  assert.match(html, /同一服务/);
  assert.match(html, /同一服务和账号/);
  assert.match(html, /刷新设备/);
  assert.match(html, /<button[^>]*disabled/);
});

test("supported Windows clients do not show the outdated-client upgrade guide", () => {
  const html = renderVersion("0.10.0");

  assert.doesNotMatch(html, /查看升级方法/);
  assert.doesNotMatch(html, /需要升级电脑端/);
  assert.match(html, /全屏操控 Assisted PC/);
});

test("unknown Windows client versions stay a separate refresh/update status", () => {
  const html = renderVersion("unknown");

  assert.match(html, /版本待确认/);
  assert.match(html, /无法确认客户端版本/);
  assert.doesNotMatch(html, /查看升级方法/);
  assert.doesNotMatch(html, /需要升级电脑端/);
});
