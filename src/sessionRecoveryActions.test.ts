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
  assert.match(html, /查找此设备/);
  assert.match(html, /返回远程协助/);
  assert.equal((html.match(/(?:重新发起协助|查找此设备|返回远程协助)/g) ?? []).length, 3);
});

test("copy exports only filtered visible session fields after an explicit click", async () => {
  const bridgeKey = Symbol.for("remoteassist.session-copy-test");
  const bridge: { current?: { useState(value: unknown): [unknown, (value: unknown) => void] } } = {};
  (globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
  const slots: { value?: unknown }[] = [];
  let cursor = 0;
  const harness = {
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value };
      return [slots[index]!.value, (next: unknown) => { slots[index]!.value = next; }] as const;
    },
  };
  const jsx = `const el=(type,props)=>({type,props:props??{}}); export const jsx=el; export const jsxs=el;`;
  const stubModules = new Map([
    ["react", `export const useState=value=>globalThis[Symbol.for("remoteassist.session-copy-test")].current.useState(value);`],
    ["react/jsx-runtime", jsx],
    ["react/jsx-dev-runtime", `const el=(type,props)=>({type,props:props??{}}); export const jsxDEV=el;`],
    ["./ui", `export const ConfirmDialog=props=>({type:"confirm-dialog",props}); export const Icon=()=>null; export const StatusMessage=()=>null;`],
    ["./SettingsPage", `export const SettingsPage=()=>null;`],
  ]);
  const interactiveServer = await createServer({
    configFile: false, appType: "custom", logLevel: "error", ssr: { noExternal: true },
    server: { middlewareMode: true, hmr: false, watch: null },
    plugins: [{
      name: "session-copy-test-stubs", enforce: "pre",
      resolveId(source: string, importer?: string) {
        if (stubModules.has(source) && (source === "react" || source.startsWith("react/") || importer?.endsWith("/src/pages.tsx"))) return `\0session-copy-test:${source}`;
        return null;
      },
      load(id: string) { return id.startsWith("\0session-copy-test:") ? stubModules.get(id.slice("\0session-copy-test:".length)) ?? null : null; },
    }],
  });
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let clipboardText = "";
  let writes = 0;
  let rejectWrites = false;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { async writeText(value: string) { writes++; if (rejectWrites) throw new Error("clipboard-blocked"); clipboardText = value; } } } });
  try {
    const module = await interactiveServer.ssrLoadModule("/src/pages.tsx") as { SessionsPage: (props: Record<string, unknown>) => unknown };
    bridge.current = harness;
    let cleared = false;
    const props = {
      records: [
        { id: "local-share-export-001", role: "share", startedAt: 1_700_000_000_000, connectedAt: 1_700_000_001_000, endedAt: 1_700_000_061_000, outcome: "completed", route: "P2P", accessToken: "PRIVATE_TOKEN_SENTINEL", serviceAddress: "https://private.invalid" },
        { id: "local-control-export-01", role: "control", startedAt: 1_700_000_000_000, connectedAt: 1_700_000_001_000, endedAt: 1_700_000_121_000, outcome: "interrupted", route: "TURN Relay", targetName: "不应导出的设备", hostToken: "PRIVATE_HOST_SENTINEL" },
      ],
      persist: false, storageError: "", onStart() {}, onDevices() {}, onPersistence() {}, onClear() { cleared = true; }, onDelete() {}, onRetryStorage() {},
    };
    const render = () => { cursor = 0; return module.SessionsPage(props); };
    const visit = (node: unknown, found: Record<string, any>[] = []): Record<string, any>[] => {
      if (Array.isArray(node)) { for (const child of node) visit(child, found); return found; }
      if (!node || typeof node !== "object") return found;
      const element = node as Record<string, any>;
      if (typeof element.type === "function") return visit(element.type(element.props ?? {}), found);
      if (element.type) found.push(element);
      visit(element.props?.children, found);
      return found;
    };
    const label = (node: unknown): string => Array.isArray(node) ? node.map(label).join("") : node && typeof node === "object" ? label((node as Record<string, any>).props?.children) : typeof node === "string" || typeof node === "number" ? String(node) : "";
    let tree = visit(render());
    const shareFilter = tree.find(node => node.type === "button" && label(node).includes("我共享的"));
    assert.ok(shareFilter, "the session type filter is available");
    shareFilter.props.onClick();
    tree = visit(render());
    const copyButton = tree.find(node => node.type === "button" && label(node).includes("复制当前筛选摘要"));
    assert.ok(copyButton, "copy is an explicit user action");
    assert.equal(writes, 0, "rendering does not access the clipboard");
    await copyButton.props.onClick();
    assert.equal(writes, 1, "click copies once");
    assert.match(clipboardText, /共享这台电脑/);
    assert.match(clipboardText, /设备直连/);
    assert.doesNotMatch(clipboardText, /不应导出的设备|PRIVATE_TOKEN_SENTINEL|PRIVATE_HOST_SENTINEL|private\.invalid|local-share-export|local-control-export/);
    assert.match(clipboardText, / · /, "fields use a readable separator");
    assert.match(clipboardText, /\n?已结束/, "the displayed result is included");
    tree = visit(render());
    assert.ok(tree.some(node => node.props?.role === "status" && label(node).includes("已复制当前筛选的会话摘要。")), "successful copy is announced");
    rejectWrites = true;
    const retryCopyButton = tree.find(node => node.type === "button" && label(node).includes("复制当前筛选摘要"));
    assert.ok(retryCopyButton);
    await retryCopyButton.props.onClick();
    tree = visit(render());
    assert.ok(tree.some(node => node.type === "textarea" && node.props?.readOnly === true && label(node.props?.value).includes("共享这台电脑")), "copy failure exposes a selectable read-only fallback");
    assert.ok(tree.some(node => node.props?.role === "alert" && label(node).includes("无法自动复制")), "copy failure explains the manual fallback");
    const clearButton = tree.find(node => node.type === "button" && label(node) === "清空摘要");
    assert.ok(clearButton, "clear action remains available while fallback is visible");
    clearButton.props.onClick();
    tree = visit(render());
    const confirmDialog = tree.find(node => node.type === "confirm-dialog");
    assert.ok(confirmDialog, "clearing summaries still requires confirmation");
    confirmDialog.props.onConfirm();
    tree = visit(render());
    assert.equal(cleared, true, "confirmed clear calls the storage action");
    assert.equal(tree.some(node => node.type === "textarea"), false, "clearing summaries removes the stale fallback text");
  } finally {
    await interactiveServer.close();
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
    delete (globalThis as Record<symbol, unknown>)[bridgeKey];
  }
});
