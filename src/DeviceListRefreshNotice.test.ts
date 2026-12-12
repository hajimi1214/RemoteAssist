import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let DeviceListRefreshNotice: (props: { error: string; refreshing: boolean; onRefresh: () => Promise<void> }) => ReactNode;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ DeviceListRefreshNotice } = await server.ssrLoadModule("/src/DeviceListRefreshNotice.tsx"));
});

after(async () => { await server?.close(); });

function elements(node: unknown): { type: unknown; props: Record<string, any> }[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as { type: unknown; props: Record<string, any> };
  return [element, ...elements(element.props.children)];
}

test("a device-list refresh error displays its message and refresh action", () => {
  const html = renderToStaticMarkup(createElement(DeviceListRefreshNotice, {
    error: "合成错误：设备列表暂时无法更新",
    refreshing: false,
    onRefresh: async () => {},
  }));

  assert.match(html, /设备列表尚未更新，显示的在线状态可能已过期/);
  assert.match(html, /合成错误：设备列表暂时无法更新/);
  assert.match(html, /role="alert"/);
  assert.match(html, /<button type="button" class="secondary-action">刷新设备<\/button>/);
});

test("an in-flight device refresh disables the button and shows its busy label", () => {
  const html = renderToStaticMarkup(createElement(DeviceListRefreshNotice, {
    error: "合成错误：设备列表暂时无法更新",
    refreshing: true,
    onRefresh: async () => {},
  }));

  assert.match(html, /<button type="button" class="secondary-action" disabled="">正在刷新设备…<\/button>/);
});

test("an empty device-list refresh error hides the notice and refresh action", () => {
  const html = renderToStaticMarkup(createElement(DeviceListRefreshNotice, {
    error: "",
    refreshing: false,
    onRefresh: async () => {},
  }));

  assert.equal(html, "");
});

test("the refresh action calls the existing device refresh callback", async () => {
  let calls = 0;
  const tree = DeviceListRefreshNotice({ error: "设备列表暂时无法更新", refreshing: false, onRefresh: async () => { calls++; } });
  const button = elements(tree).find(element => element.type === "button");

  assert.ok(button);
  await button.props.onClick();
  assert.equal(calls, 1);
});
