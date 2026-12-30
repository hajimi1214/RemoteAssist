import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import type { Device } from "./signaling.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
const bridgeKey = Symbol.for("remoteassist.emptyFavorites.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const server = await createServer({
  configFile: false,
  plugins: [{
    name: "empty-favorites-hooks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "react") return "\0empty-favorites-hooks";
      if (source === "react/jsx-runtime" || source === "react/jsx-dev-runtime") return "\0empty-favorites-jsx";
      if (source === "./ui" && importer?.endsWith("/src/DeviceWorkspace.tsx")) return "\0empty-favorites-ui";
      return null;
    },
    load(id) {
      if (id === "\0empty-favorites-hooks") return `
        const current = () => globalThis[Symbol.for("remoteassist.emptyFavorites.test")].current;
        export const useState = value => current().useState(value);
        export const useRef = value => current().useRef(value);
        export const useEffect = () => current().useEffect();`;
      if (id === "\0empty-favorites-jsx") return `
        const element = (type, props) => ({ type, props: props ?? {} });
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;
        export const Fragment = Symbol.for("empty-favorites-test.fragment");`;
      if (id === "\0empty-favorites-ui") return "export const Icon = () => null; export const ConfirmDialog = () => null;";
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

function createHarness(initialValues: Record<number, unknown> = {
  8: "no matching device",
  10: "favorites",
  11: "windows",
}) {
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
      slots[index] ??= {
        value: Object.hasOwn(initialValues, index)
          ? initialValues[index]
          : typeof value === "function" ? (value as () => unknown)() : value,
      };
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

test("empty favorites action clears search and filter, shows all devices, and does not refresh", () => {
  const harness = createHarness();
  const before = harness.render();
  const emptyHeading = elements(before).find(node => node.type === "h2" && textContent(node) === "还没有收藏设备");
  assert.ok(emptyHeading, "the current group should show the empty favorites state");

  const action = elements(before).find(node => node.type === "button" && node.props.className === "primary-action");
  assert.ok(action);
  assert.equal(textContent(action), "清除筛选", "active search/filter should expose the empty-state clear action");
  action.props.onClick();

  const after = harness.render();
  const search = elements(after).find(node => node.type === "input" && node.props["aria-label"] === "搜索设备");
  assert.ok(search);
  assert.equal(search.props.value, "");

  const statusFilters = elements(after).find(node => node.props.className === "device-status-filters");
  assert.ok(statusFilters);
  const allStatusFilter = elements(statusFilters).find(node => node.type === "button" && textContent(node) === "全部");
  const windowsFilter = elements(statusFilters).find(node => node.type === "button" && textContent(node) === "Windows");
  assert.equal(allStatusFilter?.props["aria-pressed"], true);
  assert.equal(windowsFilter?.props["aria-pressed"], false);

  const collections = elements(after).find(node => node.props.className === "device-collections");
  assert.ok(collections);
  const allDevices = elements(collections).find(node => node.type === "button" && textContent(node).includes("全部设备"));
  assert.equal(allDevices?.props["aria-pressed"], true);
  assert.ok(elements(after).some(node => node.type === "h2" && textContent(node).startsWith("全部设备")));
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.connectCalls, 0);
});

test("empty favorites view-all action shows every device without refreshing or connecting", () => {
  const harness = createHarness({ 8: "", 10: "all", 11: "all" });
  const initial = harness.render();
  const collections = elements(initial).find(node => node.props.className === "device-collections");
  assert.ok(collections);
  const favorites = elements(collections).find(node => node.type === "button" && textContent(node).startsWith("收藏设备"));
  assert.ok(favorites);
  favorites.props.onClick();

  const emptyFavorites = harness.render();
  assert.ok(elements(emptyFavorites).some(node => node.type === "h2" && textContent(node) === "还没有收藏设备"));
  const viewAll = elements(emptyFavorites).find(node => node.type === "button" && node.props.className === "primary-action");
  assert.ok(viewAll);
  assert.equal(textContent(viewAll), "查看全部设备");
  viewAll.props.onClick();

  const allDevices = harness.render();
  const allCollections = elements(allDevices).find(node => node.props.className === "device-collections");
  assert.ok(allCollections);
  const allDevicesTab = elements(allCollections).find(node => node.type === "button" && textContent(node).startsWith("全部设备"));
  assert.equal(allDevicesTab?.props["aria-pressed"], true);
  const deviceList = elements(allDevices).find(node => node.props.id === "my-device-items");
  assert.ok(deviceList);
  const listedDeviceNames = elements(deviceList).filter(node => node.type === "button").map(textContent);
  assert.ok(listedDeviceNames.some(name => name.includes("当前电脑")));
  assert.ok(listedDeviceNames.some(name => name.includes("值班控制机")));
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.connectCalls, 0);
});
