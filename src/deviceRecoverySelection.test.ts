import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import type { Device } from "./signaling.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
const bridgeKey = Symbol.for("remoteassist.deviceRecoverySelection.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const server = await createServer({
  configFile: false,
  plugins: [{
    name: "device-recovery-selection-hooks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "react") return "\0device-recovery-hooks";
      if (source === "react/jsx-runtime" || source === "react/jsx-dev-runtime") return "\0device-recovery-jsx";
      if (source === "./ui" && importer?.endsWith("/src/DeviceWorkspace.tsx")) return "\0device-recovery-ui";
      return null;
    },
    load(id) {
      if (id === "\0device-recovery-hooks") return `
        const current = () => globalThis[Symbol.for("remoteassist.deviceRecoverySelection.test")].current;
        export const useState = value => current().useState(value);
        export const useRef = value => current().useRef(value);
        export const useEffect = () => current().useEffect();`;
      if (id === "\0device-recovery-jsx") return `
        const element = (type, props) => ({ type, props: props ?? {} });
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;
        export const Fragment = Symbol.for("device-recovery-test.fragment");`;
      if (id === "\0device-recovery-ui") return "export const Icon = () => null; export const ConfirmDialog = () => null;";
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
const targets = [
  { ...current, id: "synthetic-one", deviceName: "值班控制机", current: false },
  { ...current, id: "synthetic-two", deviceName: "值班控制机", current: false },
];
function elements(tree: unknown): ElementNode[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree || typeof tree !== "object" || !("props" in tree)) return [];
  const node = tree as ElementNode;
  return [node, ...elements(node.props.children)];
}
function candidates(tree: ElementNode) {
  const list = elements(tree).find(node => node.props.id === "my-device-items");
  assert.ok(list);
  return elements(list).filter(node => node.type === "button" && node.props["aria-label"]?.startsWith("值班控制机，"));
}
function createHarness(initialSearchQuery?: string, layout: "focus" | "grid" | "list" = "focus", lastSelectedId = "") {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => key.includes("deviceLayout") ? layout : key === "remoteassist.lastDevice.synthetic-owner" ? lastSelectedId : null,
    setItem() {},
  } });
  const slots: { value?: unknown; current?: unknown }[] = [];
  const connected: Device[] = [];
  let cursor = 0;
  const harness = {
    connected,
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? (value as () => unknown)() : value };
      return [slots[index].value, (next: unknown) => { slots[index].value = next; }];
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
        devices: [current, ...targets], currentDevice: current, initialSearchQuery,
        onConnect: (device: Device) => connected.push(device),
        onRefresh: async () => {}, onUpdateNote: async () => { throw new Error("unexpected update"); },
        onRevokeDevice: async () => { throw new Error("unexpected revoke"); }, onOpenServiceSettings() {},
      });
    },
  };
  return harness;
}

test("recovered search permits inspecting both names before explicit connection", () => {
  const harness = createHarness("值班控制机");
  assert.ok(candidates(harness.render()).every(node => node.props["aria-pressed"] === false));
  candidates(harness.render())[0]!.props.onClick();
  assert.equal(harness.connected.length, 0);
  let tree = harness.render();
  assert.equal(candidates(tree)[0]!.props["aria-pressed"], true);
  assert.ok(elements(tree).some(node => node.props.className === "device-details"));
  assert.equal(candidates(tree)[1]!.props.title, "查看设备 值班控制机");

  candidates(tree)[1]!.props.onClick();
  assert.equal(harness.connected.length, 0);
  tree = harness.render();
  assert.equal(candidates(tree)[0]!.props["aria-pressed"], false);
  assert.equal(candidates(tree)[1]!.props["aria-pressed"], true);
  const enter = elements(tree).find(node => node.props.className === "device-preview");
  assert.ok(enter);
  assert.equal(enter.props.disabled, false);
  enter.props.onClick();
  assert.deepEqual(harness.connected, [targets[1]]);
});

test("ordinary device navigation retains its explicit single-click connection", () => {
  const harness = createHarness();
  const candidate = candidates(harness.render())[0]!;
  assert.equal(candidate.props.title, "进入桌面并操控 值班控制机");
  candidate.props.onClick();
  assert.deepEqual(harness.connected, [targets[0]]);
});

test("restores the last viewed device without starting a connection", () => {
  const harness = createHarness(undefined, "list", targets[1].id);
  const tree = harness.render();
  const selected = elements(tree).filter(node => node.type === "button" && node.props.className === "device-overview-name" && node.props["aria-pressed"] === true);
  assert.equal(selected.length, 1);
  assert.deepEqual(harness.connected, []);
});

for (const layout of ["grid", "list"] as const) {
  test(`recovery selection shows details and an explicit connect action in ${layout} layout`, () => {
    const harness = createHarness("值班控制机", layout);
    let tree = harness.render();
    const initiallyUnselectedConnectButtons = elements(tree).filter(node => node.type === "button" && node.props.className === "device-connect-button");
    assert.equal(initiallyUnselectedConnectButtons.length, 0);
    assert.equal(harness.connected.length, 0);

    candidates(tree)[0]!.props.onClick();
    assert.equal(harness.connected.length, 0);
    tree = harness.render();
    assert.ok(elements(tree).some(node => node.props.className?.includes("device-overview-selected")));
    const selectedName = elements(tree).find(node => node.type === "button" && node.props.className === "device-overview-name");
    assert.equal(selectedName?.props["aria-pressed"], true);
    assert.ok(elements(tree).some(node => node.props.className === "device-details"));
    const connect = elements(tree).find(node => node.type === "button" && node.props.className === "device-connect-button");
    assert.ok(connect);
    assert.equal(connect.props.disabled, false);
    assert.equal(elements(tree).filter(node => node.type === "button" && node.props.className === "device-connect-button").filter(node => node.props.disabled).length, 1);
    connect.props.onClick();
    assert.deepEqual(harness.connected, [targets[0]]);
  });
}
