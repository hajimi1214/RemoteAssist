import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any>; key?: unknown };
const bridgeKey = Symbol.for("remoteassist.deviceServiceRecovery.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const hooks = `const current = () => globalThis[Symbol.for("remoteassist.deviceServiceRecovery.test")].current;
  export const useRef = value => current().useRef(value);
  export const useState = value => current().useState(value);
  export const useEffect = effect => current().useEffect(effect);`;
const jsx = `const element = (type, props, key) => ({ type, props: props ?? {}, key });
  export const Fragment = Symbol.for("device-service-recovery.fragment");
  export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
const prefix = `import { useState, useRef, useEffect } from "react";
  import { SignalingHttpError } from "./signaling.ts";
  import { authErrorSuggestsServiceSettings } from "./authErrorMessage.ts";
  import { friendlyError, isRemoteFrameReady, remoteConnectionLabel, connectionRouteLabel, connectionCloseNotice } from "./ux.ts";
  import { runIfCurrentGeneration } from "./sessionLifecycle.ts";
  import { beginFirstFrameTiming, bindFirstFrameTiming } from "./firstFrameTiming.ts";
  import { shouldSuggestServiceSettingsAfterClose } from "./joinServiceRecovery.ts";
  const current = () => globalThis[Symbol.for("remoteassist.deviceServiceRecovery.test")].current;
  const signaling = { connectDevice: () => current().connect(), wsURL: () => "wss://unused.invalid",
    disconnect: async () => { current().calls.push("disconnect"); } };
  class WebSocket {
    constructor() { current().socket = this; }
    close() { current().calls.push("socket.close"); }
  }
  class ControllerPeer {
    close() { current().calls.push("peer.close"); }
  }
  const readQualityPreference = () => "auto";
  const appVersion = "test-version";
  const createSessionRecorder = () => ({ finish() {}, targetName() {} });
  const StatusMessage = "status-message", RemoteScreen = "remote-screen", ConnectionDiagnostics = "connection-diagnostics";
  const window = { clearTimeout() {}, setTimeout: () => 1 };
`;

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "device-service-recovery-test-seam",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith("react")) return `\0device-service-test:${source}`;
      return null;
    },
    load(id) {
      if (id === "\0device-service-test:react") return hooks;
      if (id.startsWith("\0device-service-test:react/jsx")) return jsx;
      return null;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;
      const start = source.indexOf("function ControlComputer(");
      const end = source.indexOf("type StoredAuth", start);
      assert.ok(start >= 0 && end > start, "locate the actual ControlComputer implementation");
      const callers = [...source.matchAll(/<ControlComputer\b[\s\S]*?\/>/g)].map(match => match[0]);
      assert.equal(callers.length, 2, "locate both actual App ControlComputer call sites");
      return prefix + source.slice(start, end) + `
        export { ControlComputer };
        export function controlEntries({ view, signedIn, auth, device, assistCode, targetDevice, serviceProfile, currentServiceVersion,
          updateActivity, journal, leaveControlFullscreen, setServerOpen, setAssistCode, setView, returnToDevices }) {
          return [${callers.join(",")}];
        }`;
    },
  }],
});
after(async () => { await server.close(); });
const { ControlComputer, controlEntries } = await server.ssrLoadModule("/src/App.tsx") as {
  ControlComputer: (props: Record<string, unknown>) => ElementNode;
  controlEntries: (props: Record<string, unknown>) => ElementNode[];
};

function createHarness() {
  const slots: { value?: any; current?: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  let cursor = 0;
  const props = {
    auth: { accessToken: "invalid-test-access-token" },
    controller: { id: "test-controller" },
    target: { id: "test-target", note: "", deviceName: "Test device" },
    serviceProfile: "self-hosted",
    serviceVersion: null,
    onBack() {}, onActivity() {}, onRecord() {},
    onExitFullscreen() { harness.calls.push("exit-fullscreen"); },
    onOpenServiceSettings() { harness.calls.push("settings"); },
  };
  const harness = {
    calls: [] as string[],
    socket: null as { onclose: ((event: { code: number }) => void) | null } | null,
    async connect() {
      this.calls.push("connect");
      return { id: "test-session", controllerToken: "invalid-test-controller-token" };
    },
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
    async close(code: number) {
      this.render();
      effects[0]!();
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(typeof this.socket?.onclose, "function", "the real connect flow installs a socket close handler");
      this.socket!.onclose!({ code });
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

function button(tree: ElementNode, label: string) {
  return elements(tree).find(element => element.type === "button" && text(element.props.children) === label);
}

test("same-account service closure offers settings only after disconnect and keeps manual reconnect", async () => {
  const harness = createHarness();
  const tree = await harness.close(1001);
  const settings = button(tree, "检查服务地址");
  assert.ok(settings);
  assert.ok(button(tree, "重新连接"));
  assert.equal(settings.props.type, "button");
  assert.deepEqual(harness.calls, ["connect", "disconnect", "peer.close", "socket.close", "exit-fullscreen"]);
  settings.props.onClick();
  assert.deepEqual(harness.calls, ["connect", "disconnect", "peer.close", "socket.close", "exit-fullscreen", "settings"]);
});

test("authentication rejection keeps manual reconnect without offering service settings", async () => {
  const harness = createHarness();
  const tree = await harness.close(1008);
  assert.equal(button(tree, "检查服务地址"), undefined);
  assert.ok(button(tree, "重新连接"));
});

test("both App connection modes supply a working service-settings callback", () => {
  const calls: unknown[] = [];
  const entries = controlEntries({
    view: "Remote Assist", signedIn: true,
    auth: { user: { id: "test-user" } }, device: { id: "test-controller" },
    assistCode: "00000000", targetDevice: { id: "test-target" },
    serviceProfile: "self-hosted", currentServiceVersion: null,
    updateActivity() {}, journal: { add() {} }, setAssistCode() {}, setView() {}, returnToDevices() {},
    leaveControlFullscreen() { calls.push("exit-fullscreen"); },
    setServerOpen(value: boolean) { calls.push(value); },
  });
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(typeof entry.props.onOpenServiceSettings, "function");
    entry.props.onOpenServiceSettings();
  }
  assert.deepEqual(calls, ["exit-fullscreen", true, "exit-fullscreen", true]);
});
