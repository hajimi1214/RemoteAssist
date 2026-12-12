import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { startRemoteAssist } from "./sessionStartNavigation.ts";
import type { AuthResult, Device, SignalingClient as SignalingClientType } from "./signaling.ts";

const tauriGlobal = globalThis as typeof globalThis & { isTauri?: boolean };
const originalTauriFlag = tauriGlobal.isTauri;
const serviceAddress = "https://assist.example.test:8443/";
const signedInAuth: AuthResult = {
  user: { id: "user-1", username: "helper", email: "helper@example.test", role: "user" },
  accessToken: "",
  refreshToken: "",
  expiresAt: "2030-01-01T00:00:00.000Z",
};
const device: Device = {
  id: "device-1",
  userId: "user-1",
  deviceName: "test-device",
  deviceFingerprint: "synthetic-fingerprint",
  osName: "Windows",
  appVersion: "test-build",
  note: "",
  lastSeenAt: "2030-01-01T00:00:00.000Z",
  online: true,
  current: true,
};

let server: ViteDevServer;
let RemoteAssistWorkspace: (props: Record<string, unknown>) => ReactNode;
let SignalingClient: typeof SignalingClientType;

before(async () => {
  tauriGlobal.isTauri = true;
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  const [{ RemoteAssistWorkspace: workspace }, signalingModule] = await Promise.all([
    server.ssrLoadModule("/src/WorkflowPages.tsx"),
    server.ssrLoadModule("/src/signaling.ts"),
  ]);
  RemoteAssistWorkspace = workspace;
  SignalingClient = signalingModule.SignalingClient;
});

after(async () => {
  await server?.close();
  if (originalTauriFlag === undefined) delete tauriGlobal.isTauri;
  else tauriGlobal.isTauri = originalTauriFlag;
});

function renderSignedInRemoteAssist() {
  return renderToStaticMarkup(createElement(RemoteAssistWorkspace, {
    auth: signedInAuth,
    device,
    signaling: new SignalingClient(serviceAddress) as SignalingClientType,
    onLogin: () => {},
    onOpenServiceSettings: () => {},
    onJoin: () => {},
    onActivity: () => {},
    onHostActive: () => {},
    onRecord: () => {},
    onRegisterHostTeardown: () => {},
  }));
}

test("empty-session start navigates to Remote Assist exactly once", () => {
  const destinations: string[] = [];
  startRemoteAssist(destination => destinations.push(destination));

  assert.deepEqual(destinations, ["Remote Assist"]);
});

test("signed-in Remote Assist exposes both one-time assistance paths", () => {
  const html = renderSignedInRemoteAssist();

  assert.match(html, /我需要别人协助/);
  assert.match(html, /我来协助别人/);
});
