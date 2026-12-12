import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { SignalingClient } from "./signaling.ts";

test("anonymous Remote Assist opens service settings without starting login", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx");
    let settingsOpenCount = 0;
    let loginCount = 0;
    const workspace = RemoteAssistWorkspace({
      auth: null,
      device: null,
      signaling: new SignalingClient("https://assist.example.test"),
      onLogin: () => { loginCount++; },
      onOpenServiceSettings: () => { settingsOpenCount++; },
      onJoin: () => {},
      onActivity: () => {},
      onHostActive: () => {},
      onRecord: () => {},
      onRegisterHostTeardown: () => {},
    });

    assert.equal(typeof workspace.type, "function", "anonymous workspace should render the guest view");
    const guest = workspace.type(workspace.props);
    const buttons: any[] = [];
    const visit = (node: any): void => {
      if (Array.isArray(node)) {
        node.forEach(visit);
      } else if (node && typeof node === "object" && "props" in node) {
        if (node.type === "button") buttons.push(node);
        visit(node.props.children);
      }
    };
    const text = (node: any): string => Array.isArray(node)
      ? node.map(text).join("")
      : node && typeof node === "object" && "props" in node
        ? text(node.props.children)
        : typeof node === "string" || typeof node === "number" ? String(node) : "";
    visit(guest);

    const settingsButton = buttons.find(button => text(button.props.children).includes("检查或修改服务地址"));
    assert.ok(settingsButton, "guest view should expose the service-settings action");
    assert.equal(settingsButton.props.type, "button", "service settings must not submit the login page");
    settingsButton.props.onClick();
    assert.equal(settingsOpenCount, 1, "service-settings action should invoke the App callback exactly once");
    assert.equal(loginCount, 0, "opening service settings must not trigger login");
  } finally {
    await server.close();
  }
});
