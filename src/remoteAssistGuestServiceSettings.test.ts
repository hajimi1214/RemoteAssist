import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { SignalingClient } from "./signaling.ts";

test("anonymous Remote Assist opens service settings without starting login", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx");
    let settingsOpenCount = 0;
    let loginCount = 0;
    const openSettings = () => { settingsOpenCount++; };
    const workspace = RemoteAssistWorkspace({
      auth: null,
      device: null,
      signaling: new SignalingClient("https://assist.example.test"),
      onLogin: () => { loginCount++; },
      onOpenServiceSettings: openSettings,
      onJoin: () => {},
      onActivity: () => {},
      onHostActive: () => {},
      onRecord: () => {},
      onRegisterHostTeardown: () => {},
    });

    assert.equal(typeof workspace.type, "function", "anonymous workspace should render the guest view");
    const guest = workspace.type(workspace.props);
    let serviceSummary: any;
    let healthCheck: any;
    const visit = (node: any): void => {
      if (Array.isArray(node)) {
        node.forEach(visit);
      } else if (node && typeof node === "object" && "props" in node) {
        if (node.type?.name === "RemoteAssistServiceSummary") serviceSummary = node;
        if (node.type?.name === "GuestServiceHealthCheck") healthCheck = node;
        visit(node.props.children);
      }
    };
    visit(guest);

    assert.equal(typeof serviceSummary?.props.onOpenServiceSettings, "function", "guest summary should expose the settings callback");
    const summaryHtml = renderToStaticMarkup(createElement(serviceSummary.type, serviceSummary.props));
    assert.match(summaryHtml, /<button type="button"[^>]*>检查或修改服务地址<\/button>/);
    serviceSummary.props.onOpenServiceSettings();
    assert.equal(settingsOpenCount, 1, "service-settings action should invoke the App callback exactly once");
    assert.equal(typeof healthCheck?.props.onOpenServiceSettings, "function", "health errors should offer the same service-settings route");
    healthCheck.props.onOpenServiceSettings();
    assert.equal(settingsOpenCount, 2, "health-error settings action should use the existing settings callback");
    assert.equal(loginCount, 0, "opening service settings must not trigger login");
  } finally {
    await server.close();
  }
});
