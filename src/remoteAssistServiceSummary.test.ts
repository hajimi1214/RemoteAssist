import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { AuthResult, Device } from "./signaling.ts";
import { SignalingClient } from "./signaling.ts";

const validAddress = "https://assist.example.test:8443/";
const invalidAddress = "https://assist.example.test/private-path";
const signedInAuth: AuthResult = {
  user: { id: "user-1", username: "guest-helper", email: "helper@example.test", role: "user" },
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
let renderWorkspace: (auth: AuthResult | null, address: string) => string;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx");
  renderWorkspace = (auth, address) => renderToStaticMarkup(createElement(RemoteAssistWorkspace, {
    auth,
    device: auth ? device : null,
    signaling: new SignalingClient(address),
    onLogin: () => {},
    onOpenServiceSettings: () => {},
    onJoin: () => {},
    onActivity: () => {},
    onHostActive: () => {},
    onRecord: () => {},
    onRegisterHostTeardown: () => {},
  }));
});

after(async () => {
  await server?.close();
});

function assertServiceSummary(html: string) {
  assert.match(html, /aria-label="当前服务地址"/);
  assert.match(html, /value="https:\/\/assist\.example\.test:8443"/);
  assert.match(html, /服务类型：公网 HTTPS 服务/);
  assert.match(html, /两端需使用同一个服务地址/);
  assert.match(html, /检查或修改服务地址/);
  assert.match(html, /复制服务地址/);
}

function assertCopyUnavailable(html: string) {
  const copyButton = html.match(/<button\b[^>]*>[\s\S]*?复制服务地址[\s\S]*?<\/button>/);
  if (copyButton) assert.match(copyButton[0], /\bdisabled(?:="")?/i);
}

test("anonymous Remote Assist shows the secure service origin, type, same-service guidance, and settings action", () => {
  assertServiceSummary(renderWorkspace(null, validAddress));
});

test("signed-in Remote Assist shows the same service summary before the connection form", () => {
  const html = renderWorkspace(signedInAuth, validAddress);

  assertServiceSummary(html);
  assert.ok(html.indexOf("两端需使用同一个服务地址") < html.indexOf("我来协助别人"));
});

test("invalid service configuration hides its unsafe path and makes copy unavailable", () => {
  const html = renderWorkspace(null, invalidAddress);

  assert.match(html, /地址无效或不安全/);
  assert.doesNotMatch(html, /assist\.example\.test|private-path/);
  assertCopyUnavailable(html);
});

test("unconfigured service hides the address and makes copy unavailable", () => {
  const html = renderWorkspace(null, "");

  assert.match(html, /尚未设置服务地址/);
  assert.doesNotMatch(html, /assist\.example\.test/);
  assertCopyUnavailable(html);
});
