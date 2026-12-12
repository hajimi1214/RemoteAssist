import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { SignalingClient } from "./signaling.ts";

test("AuthDialog shows only the safe selected service target before credentials are submitted", async context => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { AuthDialog } = await server.ssrLoadModule("/src/AuthDialog.tsx");
    let loginRequests = 0;
    const render = (signaling: SignalingClient, mode: "signin" | "register" = "signin") => renderToStaticMarkup(createElement(AuthDialog, {
      mode,
      error: "",
      onError: () => {},
      onMode: () => {},
      onAuth: async () => { loginRequests++; },
      signaling,
      onClose: () => {},
      onOpenServiceSettings: () => {},
      purpose: "Test purpose",
    }));

    await context.test("valid HTTPS service is normalized to its origin and labeled", () => {
      const html = render(new SignalingClient("https://Assist.Example.test:8443/"));
      assert.ok(html.includes("https://assist.example.test:8443"));
      assert.ok(html.includes("公网 HTTPS 服务"));
      assert.ok(!html.includes("地址无效或不安全"));
      assert.equal(loginRequests, 0);
    });

    await context.test("invalid selected URL does not expose its userinfo, path, or query", () => {
      const html = render(new SignalingClient("https://test-user:fake-password@assist.example.test/private-path?private-query=sentinel"));
      assert.ok(html.includes("地址无效或不安全"));
      for (const secret of ["test-user", "fake-password", "private-path", "private-query", "sentinel"]) {
        assert.ok(!html.includes(secret), `invalid URL detail leaked: ${secret}`);
      }
      assert.equal(loginRequests, 0);
    });

    await context.test("settings entry is a non-submit button before login", () => {
      const html = render(new SignalingClient("https://assist.example.test"), "register");
      const button = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
        .find(([, , content]) => content!.replace(/<[^>]*>/g, "").includes("修改服务地址"));
      assert.ok(button, "settings entry should be present in the registration flow");
      assert.match(button[1]!, /\btype="button"/);
      assert.equal(loginRequests, 0);
    });
  } finally {
    await server.close();
  }
});
