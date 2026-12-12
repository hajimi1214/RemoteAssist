import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
const bridgeKey = Symbol.for("remoteassist.assistJoinRecovery.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const hooks = `const current = () => globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].current;
  export const useRef = value => current().useRef(value);
  export const useState = value => current().useState(value);
  export const useEffect = effect => current().useEffect(effect);`;
const jsx = `const element = (type, props) => ({ type, props: props ?? {} });
  export const Fragment = Symbol.for("assist-join-test.fragment");
  export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
const prefix = `import { useState, useRef, useEffect } from "react";
  import { SignalingHttpError } from "./signaling.ts";
  import { authErrorSuggestsServiceSettings } from "./authErrorMessage.ts";
  import { friendlyError, isRemoteFrameReady, remoteConnectionLabel, connectionRouteLabel } from "./ux.ts";
  import { runIfCurrentGeneration } from "./sessionLifecycle.ts";
  import { beginFirstFrameTiming } from "./firstFrameTiming.ts";
  const signaling = { joinCodeSession: (...args) => globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].current.join(...args),
    connectDevice: (...args) => globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].current.join(...args) };
  const readQualityPreference = () => "auto";
  const appVersion = "test-version";
  const createSessionRecorder = () => ({ finish() {}, targetName() {} });
  const StatusMessage = "status-message", RemoteScreen = "remote-screen", ConnectionDiagnostics = "connection-diagnostics";
  const window = { clearTimeout };
`;

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "assist-join-recovery-test-seam",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("react")) return `\0assist-join-test:${source}`;
      return null;
    },
    load(id) {
      if (id === "\0assist-join-test:react") return hooks;
      if (id.startsWith("\0assist-join-test:react/jsx")) return jsx;
      return null;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;
      const start = source.indexOf("function ControlComputer(");
      const end = source.indexOf("type StoredAuth", start);
      assert.ok(start >= 0 && end > start, "locate the actual ControlComputer implementation");
      return prefix + source.slice(start, end) + "\nexport { ControlComputer };";
    },
  }],
});
after(async () => { await server.close(); });
const { ControlComputer } = await server.ssrLoadModule("/src/App.tsx") as {
  ControlComputer: (props: Record<string, unknown>) => ElementNode;
};
const { SignalingHttpError } = await server.ssrLoadModule("/src/signaling.ts");

function createHarness(failure: Error, joinCode: string | null = "00000000") {
  const slots: { value?: any; current?: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  let cursor = 0;
  let requests = 0;
  let settings = 0;
  const props = {
    auth: { accessToken: "synthetic-invalid-access-token" },
    controller: { id: "invalid-controller" },
    joinCode: joinCode ?? undefined,
    target: joinCode ? undefined : { id: "invalid-device", note: "", deviceName: "Test device" },
    serviceProfile: "public-https",
    serviceVersion: null,
    onBack() {}, onExitFullscreen() {}, onActivity() {}, onRecord() {},
    onOpenServiceSettings() { settings++; },
  };
  const harness = {
    get requests() { return requests; },
    get settings() { return settings; },
    async join() { requests++; throw failure; },
    useRef(value: unknown) { const index = cursor++; slots[index] ??= { current: value }; return slots[index]; },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? value() : value };
      return [slots[index].value, (next: unknown) => {
        slots[index]!.value = typeof next === "function" ? next(slots[index]!.value) : next;
      }];
    },
    useEffect(effect: () => unknown) { const index = cursor++; if (!slots[index]) { slots[index] = {}; effects.push(effect); } },
    render() { cursor = 0; bridge.current = harness; return ControlComputer(props); },
    async mount() {
      this.render();
      effects[0]!();
      await new Promise(resolve => setTimeout(resolve, 0));
      return this.render();
    },
  };
  return harness;
}

function elements(node: unknown): ElementNode[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ElementNode;
  return [element, ...elements(element.props.children)];
}

function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return node && typeof node === "object" && "props" in node ? text((node as ElementNode).props.children) : "";
}

function settingsAction(tree: ElementNode) {
  return elements(tree).find(element => element.type === "button" && text(element.props.children) === "检查服务地址");
}

for (const [label, failure] of [
  ["network failure", new TypeError("synthetic network failure")],
  ["timeout", Object.assign(new Error("synthetic timeout"), { name: "TimeoutError" })],
  ["HTTP timeout", new SignalingHttpError(408, "synthetic timeout")],
  ["server failure", new SignalingHttpError(503, "synthetic server failure")],
] as const) {
  test(`one-time-code ${label} lets the user open settings without retrying the code`, async () => {
    const harness = createHarness(failure);
    const action = settingsAction(await harness.mount());
    assert.ok(action, "service settings should be available after the join request fails");
    assert.equal(action.props.type, "button");
    action.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual({ settings: harness.settings, requests: harness.requests }, { settings: 1, requests: 1 });
  });
}

for (const [label, failure] of [
  ["invalid or expired code", new SignalingHttpError(404, "synthetic invalid code")],
  ["invalid request", new SignalingHttpError(400, "synthetic invalid request")],
  ["unclassified failure", new Error("synthetic failure")],
] as const) {
  test(`one-time-code ${label} does not offer changing the service address`, async () => {
    const harness = createHarness(failure);
    assert.equal(settingsAction(await harness.mount()), undefined);
  });
}

test("same-account device network failure offers settings without retrying the connection", async () => {
  const harness = createHarness(new TypeError("synthetic network failure"), null);
  const tree = await harness.mount();
  const action = settingsAction(tree);
  assert.ok(action, "service settings should be available after a device network failure");
  assert.equal(action.props.type, "button");
  assert.ok(elements(tree).some(element => element.type === "button" && text(element.props.children) === "重新连接"));
  action.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ settings: harness.settings, requests: harness.requests }, { settings: 1, requests: 1 });
});

test("an invalid same-account device does not offer changing the service address", async () => {
  const harness = createHarness(new SignalingHttpError(404, "synthetic invalid device"), null);
  const tree = await harness.mount();
  assert.equal(settingsAction(tree), undefined);
  assert.ok(elements(tree).some(element => element.type === "button" && text(element.props.children) === "重新连接"));
});
