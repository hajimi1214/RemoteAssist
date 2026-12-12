import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { SignalingClient } from "./signaling.ts";

test("service address views follow the current signaling instance without consulting storage", async context => {
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let storedAddress = "";
  let reads = 0;
  let writes = 0;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => { reads++; return key === "remoteassist.serverURL" ? storedAddress : null; },
    setItem: () => { writes++; },
    removeItem: () => { writes++; },
  } });
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
    const { MobileHome, MobileGuestPage, ServerDialog } = await server.ssrLoadModule("/src/MobileHome.tsx");
    const callbacks = { onConnect: () => {}, onLogin: () => {}, onServer: () => {}, onClose: () => {}, onSave: async () => {} };
    const views = [
      { name: "mobile home", component: MobileHome, props: { signedIn: false } },
      { name: "mobile guest", component: MobileGuestPage, props: { page: "Sessions" } },
      { name: "server dialog", component: ServerDialog, props: {} },
    ];

    for (const view of views) {
      await context.test(`${view.name} displays the selected HTTPS address when no override is saved`, () => {
        storedAddress = "";
        const signaling = new SignalingClient("https://built-in.example.test:8443/");
        const html = renderToStaticMarkup(createElement(view.component, { ...view.props, ...callbacks, signaling }));
        assert.ok(html.includes("https://built-in.example.test:8443"));
        assert.ok(html.includes("公网 HTTPS 服务"));
        if (view.name === "server dialog") assert.match(html, /value="https:\/\/built-in\.example\.test:8443"/);
      });

      await context.test(`${view.name} retains the selected override after storage changes`, () => {
        const signaling = new SignalingClient("https://192.168.0.20:8443");
        storedAddress = "https://changed.example.test";
        reads = 0; writes = 0;
        const html = renderToStaticMarkup(createElement(view.component, { ...view.props, ...callbacks, signaling }));
        assert.ok(html.includes("https://192.168.0.20:8443"));
        assert.ok(html.includes("局域网服务"));
        assert.ok(!html.includes(storedAddress));
        if (view.name === "mobile home") {
          assert.ok(!html.includes("还没有设置服务地址"));
          assert.ok(!html.includes("当前服务地址无效"));
        }
        assert.equal(reads, 0);
        assert.equal(writes, 0);
      });

      await context.test(`${view.name} distinguishes missing configuration from an invalid selected address`, () => {
        storedAddress = "https://other.example.test";
        const missing = renderToStaticMarkup(createElement(view.component, { ...view.props, ...callbacks, signaling: new SignalingClient("") }));
        assert.ok(missing.includes("尚未配置"));
        assert.ok(!missing.includes(storedAddress));
        if (view.name === "mobile home") {
          assert.ok(missing.includes("还没有设置服务地址"));
          assert.ok(missing.includes("设置服务地址"));
        }

        for (const address of [
          "not a URL",
          "http://insecure.example.test",
          "https://url-user-sentinel:url-password-sentinel@assist.example.test",
          "https://assist.example.test/?sensitive-query-sentinel=value",
        ]) {
          reads = 0; writes = 0;
          const invalid = renderToStaticMarkup(createElement(view.component, { ...view.props, ...callbacks, signaling: new SignalingClient(address) }));
          assert.ok(invalid.includes("地址无效或不安全"));
          if (view.name === "mobile home") {
            assert.ok(invalid.includes("当前服务地址无效"));
            assert.ok(invalid.includes("设置服务地址"));
          }
          assert.ok(!invalid.includes(storedAddress));
          assert.ok(!invalid.includes("url-user-sentinel"));
          assert.ok(!invalid.includes("url-password-sentinel"));
          assert.ok(!invalid.includes("sensitive-query-sentinel"));
          if (view.name === "server dialog") assert.match(invalid, /value=""/);
          assert.equal(reads, 0);
          assert.equal(writes, 0);
        }
      });
    }
  } finally {
    try {
      await server?.close();
    } finally {
      if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});
