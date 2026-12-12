import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let AdminServiceCheckPanel: (props: {
  state: { status: string; identityStorage: string; requiresHostConsent: boolean } | null;
  error: string;
  pending: boolean;
  onRetry: () => void;
}) => React.JSX.Element;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ AdminServiceCheckPanel } = await server.ssrLoadModule("/src/SettingsPage.tsx"));
});

after(async () => {
  await server?.close();
});

function renderAdminStatus(state: { status: string; identityStorage: string; requiresHostConsent: boolean } | null, error = "", pending = false): string {
  return renderToStaticMarkup(createElement(AdminServiceCheckPanel, { state, error, pending, onRetry: () => {} }));
}

test("a failed read-only administrator check shows its error and an enabled retry action", () => {
  const html = renderAdminStatus(null, "服务暂时无法检查，请重试。");

  assert.match(html, /管理员服务检查/);
  assert.match(html, /服务暂时无法检查，请重试。/);
  assert.match(html, /检查失败/);
  assert.match(html, /重新检查服务状态/);
  assert.doesNotMatch(html, /<button[^>]*disabled/);
});

test("a retry in progress announces checking and disables another retry", () => {
  const html = renderAdminStatus(null, "服务暂时无法检查，请重试。", true);

  assert.match(html, /正在检查…/);
  assert.match(html, /正在重新检查…/);
  assert.match(html, /<button[^>]*disabled/);
});

test("a successful read displays the current account storage without retry feedback", () => {
  const html = renderAdminStatus({ status: "ok", identityStorage: "postgresql", requiresHostConsent: true });

  assert.match(html, /服务端角色校验<\/span><strong[^>]*role="status"[^>]*aria-live="polite">已通过/);
  assert.match(html, /PostgreSQL/);
  assert.doesNotMatch(html, /重新检查服务状态/);
  assert.doesNotMatch(html, /检查失败/);
});
