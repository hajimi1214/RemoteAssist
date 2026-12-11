import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { shouldShowServiceSetupPrompt } from "./deviceEmptyState.ts";

test("offers setup only for a genuinely empty, unfiltered all-devices list", () => {
  assert.equal(shouldShowServiceSetupPrompt(0, "all", "", "all"), true);
  assert.equal(shouldShowServiceSetupPrompt(0, "all", "   ", "all"), true);
});

test("does not offer setup for an empty favorites collection", () => {
  assert.equal(shouldShowServiceSetupPrompt(1, "favorites", "", "all"), false);
});

test("does not offer setup when a search has no matches", () => {
  assert.equal(shouldShowServiceSetupPrompt(1, "all", "missing-device", "all"), false);
});

test("does not offer setup when a filter has no matches", () => {
  assert.equal(shouldShowServiceSetupPrompt(1, "all", "", "offline"), false);
});

test("does not offer setup when at least one device exists", () => {
  assert.equal(shouldShowServiceSetupPrompt(1, "all", "", "all"), false);
});

test("renders the same-service account guidance and connection-service settings action for a truly empty list", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { DeviceWorkspace } = await server.ssrLoadModule("/src/DeviceWorkspace.tsx");
    const html = renderToStaticMarkup(createElement(DeviceWorkspace, {
      devices: [],
      currentDevice: null,
      onConnect: () => {},
      onRefresh: () => {},
      onUpdateNote: async () => { throw new Error("not used for an empty list"); },
      onRevokeDevice: async () => {},
      onOpenServiceSettings: () => {},
    }));

    assert.match(html, /另一台电脑上连接同一连接服务，并用同一账号登录，同时保持 RemoteAssist 运行/);
    assert.match(html, /<button type="button" class="secondary-action">检查连接服务<\/button>/);
  } finally {
    await server.close();
  }
});
