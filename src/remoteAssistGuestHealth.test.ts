import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { SignalingClient } from "./signaling.ts";

test("anonymous Remote Assist exposes service health and settings before sign-in", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx");
    const html = renderToStaticMarkup(createElement(RemoteAssistWorkspace, {
      auth: null,
      device: null,
      signaling: new SignalingClient("https://assist.example.test"),
      onLogin: () => {},
      onOpenServiceSettings: () => {},
      onJoin: () => {},
      onActivity: () => {},
      onHostActive: () => {},
      onRecord: () => {},
      onRegisterHostTeardown: () => {},
    }));

    assert.match(html, /检查当前服务/, "guests should be able to check the selected service before signing in");
    assert.match(html, /检查或修改服务地址/, "the existing service-settings entry should remain available");
    assert.match(html, /登录或注册/, "the existing sign-in entry should remain available");
  } finally {
    await server.close();
  }
});
