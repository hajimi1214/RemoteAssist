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

test("failed session history offers a role-appropriate way back to a connection", () => {
  const html = renderToStaticMarkup(createElement(SessionsPage, {
    records: [
      { id: "local-share-failed-001", role: "share", startedAt: 1000, connectedAt: null, endedAt: 2000, outcome: "interrupted", route: "Unknown" },
      { id: "local-direct-failed-001", role: "control", startedAt: 1000, connectedAt: null, endedAt: 2000, outcome: "interrupted", route: "Unknown", targetName: "值班电脑" },
      { id: "local-code-expired-001", role: "control", startedAt: 1000, connectedAt: null, endedAt: 2000, outcome: "expired", route: "Unknown" },
      { id: "local-control-complete-001", role: "control", startedAt: 1000, connectedAt: 1500, endedAt: 2000, outcome: "completed", route: "P2P", targetName: "已完成电脑" },
      { id: "local-control-cancelled-001", role: "control", startedAt: 1000, connectedAt: null, endedAt: 2000, outcome: "cancelled", route: "Unknown" },
    ],
    persist: false,
    storageError: "",
    onStart() {},
    onDevices() {},
    onPersistence() {},
    onClear() {},
    onDelete() {},
    onRetryStorage() {},
  }));

  assert.match(html, /重新发起协助/);
  assert.match(html, /打开我的设备/);
  assert.match(html, /返回远程协助/);
  assert.equal((html.match(/class="secondary-action"/g) ?? []).length, 3);
});
