import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let SessionsPage: (props: Record<string, unknown>) => React.ReactNode;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ SessionsPage } = await server.ssrLoadModule("/src/pages.tsx"));
});

after(async () => { await server?.close(); });

test("empty session history offers both existing connection paths", () => {
  const html = renderToStaticMarkup(createElement(SessionsPage, {
    records: [],
    persist: false,
    storageError: "",
    onStart() {},
    onDevices() {},
    onPersistence() {},
    onClear() {},
    onDelete() {},
    onRetryStorage() {},
  }));

  assert.match(html, /还没有会话摘要/);
  assert.match(html, /发起协助/);
  assert.match(html, /连接我的电脑/);
});
