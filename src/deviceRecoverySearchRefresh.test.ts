import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import type { Device } from "./signaling.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
const bridgeKey = Symbol.for("remoteassist.deviceRecoveryRefresh.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const server = await createServer({
  configFile: false,
  plugins: [{
    name: "device-recovery-refresh-hooks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "react") return "\0device-recovery-refresh-hooks";
      if (source === "react/jsx-runtime" || source === "react/jsx-dev-runtime") return "\0device-recovery-refresh-jsx";
      if (source === "./ui" && importer?.endsWith("/src/DeviceWorkspace.tsx")) return "\0device-recovery-refresh-ui";
      return null;
    },
    load(id) {
      if (id === "\0device-recovery-refresh-hooks") return `
        const current = () => globalThis[Symbol.for("remoteassist.deviceRecoveryRefresh.test")].current;
        export const useState = value => current().useState(value);
        export const useRef = value => current().useRef(value);
        export const useEffect = () => current().useEffect();`;
      if (id === "\0device-recovery-refresh-jsx") return `
        const element = (type, props) => ({ type, props: props ?? {} });
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;
        export const Fragment = Symbol.for("device-recovery-refresh-test.fragment");`;
      if (id === "\0device-recovery-refresh-ui") return "export const Icon = () => null; export const ConfirmDialog = () => null;";
      return null;
    },
  }],
  server: { middlewareMode: true, hmr: false, watch: null },
  ssr: { noExternal: true },
  logLevel: "error",
});
after(async () => {
  await server.close();
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
  if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  else delete (globalThis as Record<string, unknown>).localStorage;
});
const { DeviceWorkspace } = await server.ssrLoadModule("/src/DeviceWorkspace.tsx");

const current: Device = {
  id: "synthetic-current", userId: "synthetic-owner", deviceName: "当前电脑",
  deviceFingerprint: "invalid", osName: "Windows", appVersion: "0.15.1-alpha",
  note: "", lastSeenAt: "2026-12-12T10:00:00Z", online: true, current: true,
};
const remote: Device = { ...current, id: "synthetic-remote", deviceName: "值班控制机", current: false };

function elements(tree: unknown): ElementNode[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree || typeof tree !== "object" || !("props" in tree)) return [];
  const node = tree as ElementNode;
  return [node, ...elements(node.props.children)];
}

function textContent(value: unknown): string {
  if (Array.isArray(value)) return value.map(textContent).join("");
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!value || typeof value !== "object" || !("props" in value)) return "";
  return textContent((value as ElementNode).props.children);
}

function createHarness() {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => key.includes("deviceLayout") ? "focus" : null,
    setItem() {},
  } });
  const slots: { value?: unknown; current?: unknown }[] = [];
  let cursor = 0;
  let refreshCalls = 0;
  let connectCalls = 0;
  const harness = {
    get refreshCalls() { return refreshCalls; },
    get connectCalls() { return connectCalls; },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? (value as () => unknown)() : value };
      return [slots[index].value, (next: unknown) => {
        slots[index].value = typeof next === "function" ? (next as (current: unknown) => unknown)(slots[index].value) : next;
      }];
    },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useEffect() { cursor++; },
    render(): ElementNode {
      cursor = 0;
      bridge.current = harness;
      return DeviceWorkspace({
        devices: [current, remote], currentDevice: current,
        initialSearchQuery: "目标暂时不在列表",
        onConnect() { connectCalls++; },
        onRefresh: async () => { refreshCalls++; },
        onUpdateNote: async () => { throw new Error("unexpected note update"); },
        onRevokeDevice: async () => { throw new Error("unexpected device revoke"); },
        onOpenServiceSettings() {},
      });
    },
  };
  return harness;
}

test("recovered device search can refresh while preserving the query and without selecting or connecting", async () => {
  const harness = createHarness();
  const before = harness.render();
  const search = elements(before).find(node => node.type === "input" && node.props["aria-label"] === "搜索设备");
  assert.ok(search);
  assert.equal(search.props.value, "目标暂时不在列表");
  assert.ok(elements(before).some(node => node.type === "h2" && textContent(node) === "没有符合条件的设备"));

  const refresh = elements(before).find(node => node.type === "button" && textContent(node) === "刷新设备列表");
  assert.ok(refresh, "a no-result recovery search offers a refresh action");
  assert.equal(refresh.props.disabled, false);
  refresh.props.onClick();
  await Promise.resolve();

  assert.equal(harness.refreshCalls, 1);
  const after = harness.render();
  const retainedSearch = elements(after).find(node => node.type === "input" && node.props["aria-label"] === "搜索设备");
  assert.ok(retainedSearch);
  assert.equal(retainedSearch.props.value, "目标暂时不在列表");
  assert.equal(harness.connectCalls, 0);
  assert.equal(elements(after).some(node => node.props.className === "device-overview-selected"), false);
});
