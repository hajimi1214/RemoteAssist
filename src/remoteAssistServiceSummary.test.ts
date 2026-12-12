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

function assertSingleCurrentServiceCheck(html: string) {
  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  const matchingButtons = buttons.filter((button) => button.includes("检查当前服务"));
  assert.equal(matchingButtons.length, 1, "Remote Assist should render exactly one current-service check button");
  return matchingButtons[0];
}

function assertServiceOriginAppearsOnlyInCopySummary(html: string) {
  const serviceOrigin = new URL(validAddress).origin;
  const summary = html.match(/<article\b[^>]*aria-label="当前服务地址"[^>]*>[\s\S]*?<\/article>/);
  assert.ok(summary, "Remote Assist should render its current-service summary");
  assert.ok(summary[0].includes(`value="${serviceOrigin}"`), "the summary should show the service origin");
  assert.match(summary[0], /复制服务地址/, "the service origin should be in the copyable summary");
  assert.equal(html.split(serviceOrigin).length - 1, 1, "the service origin should appear only once on the page");
  assert.doesNotMatch(html, /检查目标：/, "Remote Assist should not repeat the service origin as a check target");
  assertSingleCurrentServiceCheck(html);
}

function assertCopyUnavailable(html: string) {
  const copyButton = html.match(/<button\b[^>]*>[\s\S]*?复制服务地址[\s\S]*?<\/button>/);
  if (copyButton) assert.match(copyButton[0], /\bdisabled(?:="")?/i);
}

test("anonymous Remote Assist shows the secure service origin, type, same-service guidance, and settings action", () => {
  const html = renderWorkspace(null, validAddress);

  assertServiceSummary(html);
  assertServiceOriginAppearsOnlyInCopySummary(html);
});

test("signed-in Remote Assist checks the current service before code entry and keeps copy and manual connection", () => {
  const html = renderWorkspace(signedInAuth, validAddress);

  assertServiceOriginAppearsOnlyInCopySummary(html);
  assert.match(html, /检查或修改服务地址/, "signed-in users can open service settings without leaving Remote Assist");
  assert.match(html, /aria-label="当前服务地址"/);
  assert.match(html, /value="https:\/\/assist\.example\.test:8443"/);
  assert.match(html, /复制服务地址/);
  const checkButton = assertSingleCurrentServiceCheck(html);
  const codeInputIndex = html.indexOf('id="assist-code"');
  assert.notEqual(codeInputIndex, -1, "signed-in manual connection keeps its eight-digit input");
  assert.ok(html.indexOf(checkButton) < codeInputIndex, "current-service check appears before the eight-digit code input");
  assert.match(html, /<button\b[^>]*>[\s\S]*?连接电脑[\s\S]*?<\/button>/, "signed-in manual connection keeps its connect action");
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
