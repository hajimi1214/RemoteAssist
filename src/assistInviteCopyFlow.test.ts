import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type HookSlot = { value?: unknown; current?: unknown };
type Harness = ReturnType<typeof createHarness>;

const bridgeKey = Symbol.for("remoteassist.assistInviteCopyFlow.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let copiedTexts: string[] = [];
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } } },
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { setTimeout: () => 1 },
});

const stubs = new Map<string, string>([
  ["react", `const current = () => globalThis[Symbol.for("remoteassist.assistInviteCopyFlow.test")].current;
    export const useEffect = effect => current().useEffect(effect);
    export const useRef = value => current().useRef(value);
    export const useState = value => current().useState(value);`],
  ["react/jsx-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("assist-invite-copy-test.fragment");
    export const jsx = element; export const jsxs = element;`],
  ["react/jsx-dev-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("assist-invite-copy-test.fragment");
    export const jsxDEV = element;`],
  ["./ui", `export const Icon = () => null;
    export const StatusMessage = ({ children, error }) => ({ type: "div", props: { role: error ? "alert" : "status", children } });`],
  ["./useCodeAssistHost", `const current = () => globalThis[Symbol.for("remoteassist.assistInviteCopyFlow.test")].current;
    export const useCodeAssistHost = () => current().host;`],
  ["./assistCodeExpiry", "export const remainingAssistCodeSeconds = () => 60; export const shouldRevealAssistCode = (consumed, remaining) => !consumed && remaining !== null && remaining > 0;"],
  ["./assistCodeClipboard", "export const copyAssistCode = async () => 'unavailable';"],
  ["./assistCodeInput", "export const normalizeAssistCodePaste = () => null;"],
  ["./platform", "export const nativeDesktop = true;"],
  ["./MobileHome", "export const GuestServiceHealthCheck = () => null;"],
  ["./serviceProfile", `export const readServiceAddress = () => ({ address: "https://assist.example.test/", profile: "self-hosted" });
    export const serviceProfileLabel = () => "自建 HTTPS 服务";`],
  ["./serviceAddressClipboard", "export const copyServiceAddress = async () => false;"],
  ["./assistCodeHostStatus", "export const codeAssistHostRecoveryNotice = () => '';"],
  ["./expiredAssistCodeRenewal.ts", "export const renewExpiredAssistCode = async () => {};"],
  ["./RemoteAssistRelayPreflight.tsx", "export const RemoteAssistRelayPreflight = () => null;"],
]);

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "assist-invite-copy-flow-test-stubs",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("react")) return `\0assist-invite-copy-test:${source}`;
      if (stubs.has(source) && importer?.endsWith("/src/WorkflowPages.tsx")) return `\0assist-invite-copy-test:${source}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0assist-invite-copy-test:")) return null;
      return stubs.get(id.slice("\0assist-invite-copy-test:".length)) ?? null;
    },
  }],
});

const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx") as {
  RemoteAssistWorkspace: (props: Record<string, unknown>) => ElementNode;
};

function createHarness() {
  const slots: HookSlot[] = [];
  const joins: string[] = [];
  let hostStarts = 0;
  let hostStops = 0;
  let cursor = 0;
  const host = {
    busy: false,
    code: {
      id: "local-invite-session",
      code: "01230456",
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    },
    controllerName: null as string | null,
    error: null as string | null,
    start: async () => { hostStarts++; },
    stop: async () => { hostStops++; },
    stopForServerSwitch: async () => {},
  };
  const props = {
    auth: { user: { id: "synthetic-user", username: "helper", email: "helper@example.test", role: "user" }, accessToken: "", refreshToken: "", expiresAt: "" },
    device: { id: "synthetic-device", userId: "synthetic-user", deviceName: "Synthetic host", deviceFingerprint: "synthetic", osName: "Windows", appVersion: "test", note: "", lastSeenAt: "", online: true, current: true },
    signaling: {},
    onLogin() {},
    onOpenServiceSettings() {},
    promptForNewAssistCode: false,
    onNewAssistCodePromptConsumed() {},
    onJoin(code: string) { joins.push(code); },
    onActivity() {},
    onHostActive() {},
    onRecord() {},
    onRegisterHostTeardown() {},
  };
  const harness = {
    host,
    joins,
    props,
    get hostStarts() { return hostStarts; },
    get hostStops() { return hostStops; },
    useEffect() { cursor++; },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? (value as () => unknown)() : value };
      return [slots[index]!.value, (next: unknown) => {
        slots[index]!.value = typeof next === "function"
          ? (next as (previous: unknown) => unknown)(slots[index]!.value)
          : next;
      }];
    },
    render() {
      bridge.current = harness;
      const workspace = RemoteAssistWorkspace(props);
      cursor = 0;
      return workspace.type(workspace.props);
    },
  };
  return harness;
}

function elements(node: unknown): ElementNode[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ElementNode;
  if (typeof element.type === "function") {
    return [element, ...elements((element.type as (props: Record<string, any>) => unknown)(element.props))];
  }
  return [element, ...elements(element.props.children)];
}

function textContent(node: unknown): string {
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return textContent((node as ElementNode).props.children);
}

after(async () => {
  await server.close();
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else delete (globalThis as Record<string, unknown>).navigator;
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as Record<string, unknown>).window;
});

test("host can copy a valid assist invitation manually without starting or joining another session", async () => {
  const harness = createHarness();
  const tree = harness.render();
  const copyButton = elements(tree).find(element => element.type === "button" && textContent(element) === "复制协助信息");
  assert.ok(copyButton, "a current, unconsumed, unexpired code with a valid service exposes the copy action");
  assert.deepEqual(copiedTexts, [], "the invitation is not copied automatically");

  await copyButton.props.onClick();

  assert.equal(copiedTexts.length, 1, "only the explicit click writes one invitation to clipboard");
  assert.match(copiedTexts[0]!, /服务地址：https:\/\/assist\.example\.test/);
  assert.match(copiedTexts[0]!, /一次性操控码：01230456/);
  assert.match(copiedTexts[0]!, /复制时剩余有效时间：/);
  assert.match(copiedTexts[0]!, /手动输入此码/);
  assert.deepEqual(harness.joins, [], "copying the invite does not join a session");
  assert.equal(harness.hostStarts, 0, "copying the invite does not generate or restart a host code");
  assert.equal(harness.hostStops, 0, "copying the invite does not end the host session");
});

test("slow clipboard write does not report an invite copied after the code expires", async () => {
  copiedTexts = [];
  let resolveWrite!: (value: void) => void;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text: string) => {
      copiedTexts.push(text);
      await new Promise<void>(resolve => { resolveWrite = resolve; });
    } } },
  });

  const harness = createHarness();
  harness.host.code.expiresAt = new Date(Date.now() + 60_000).toISOString();
  const tree = harness.render();
  const copyButton = elements(tree).find(element => element.type === "button" && textContent(element) === "复制协助信息");
  assert.ok(copyButton);
  const copying = copyButton.props.onClick();
  await Promise.resolve();
  harness.host.code.expiresAt = new Date(Date.now() - 1).toISOString();
  resolveWrite();
  await copying;

  assert.equal(copiedTexts.length, 1, "the explicit click already wrote the invite before expiry");
  assert.equal(elements(harness.render()).some(element => element.type === "button" && textContent(element) === "已复制协助信息"), false,
    "a clipboard operation crossing expiry must not show a success label");
  assert.equal(harness.hostStarts, 0);
  assert.equal(harness.hostStops, 0);
});

test("an already queued old invite timer cannot clear feedback for a new code", async () => {
  copiedTexts = [];
  const timers = new Map<number, () => void>();
  const clearedTimers = new Set<number>();
  let nextTimerId = 0;
  const originalClearTimeout = globalThis.clearTimeout;
  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    value: (timerId: number | undefined) => {
      if (timerId !== undefined) clearedTimers.add(timerId);
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } } },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { setTimeout: (callback: () => void) => {
      const timerId = ++nextTimerId;
      timers.set(timerId, callback);
      return timerId;
    } },
  });

  try {
    const harness = createHarness();
    const copy = async () => {
      const tree = harness.render();
      const button = elements(tree).find(element => element.type === "button" &&
        ["复制协助信息", "已复制协助信息"].includes(textContent(element)));
      assert.ok(button, "a valid current invite has an explicit copy action");
      await button.props.onClick();
      return harness.render();
    };

    await copy();
    assert.equal(timers.size, 1, "copying the first code schedules its feedback expiry");
    const oldTimer = [...timers.values()][0]!;
    harness.host.code = {
      ...harness.host.code!,
      id: "replacement-invite-session",
      code: "87654321",
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    };
    const newTree = await copy();
    assert.ok(clearedTimers.size > 0, "starting the replacement invite cancels pending feedback expiry");
    assert.ok(elements(newTree).some(element => element.type === "button" && textContent(element) === "已复制协助信息"));

    oldTimer(); // Model a timer callback that was already queued when clearTimeout ran.
    assert.ok(elements(harness.render()).some(element => element.type === "button" && textContent(element) === "已复制协助信息"),
      "an old timer callback must not clear the new code's success feedback");
  } finally {
    Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: originalClearTimeout });
  }
});

test("a slow old invite clipboard completion cannot replace new-code success feedback", async () => {
  copiedTexts = [];
  const writes: { text: string; resolve: () => void }[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: (text: string) => new Promise<void>(resolve => {
      copiedTexts.push(text);
      writes.push({ text, resolve });
    }) } },
  });

  const harness = createHarness();
  const startCopy = () => {
    const tree = harness.render();
    const button = elements(tree).find(element => element.type === "button" &&
      ["复制协助信息", "已复制协助信息"].includes(textContent(element)));
    assert.ok(button, "a valid current invite has an explicit copy action");
    return button.props.onClick() as Promise<void>;
  };
  const oldCopy = startCopy();
  assert.equal(writes.length, 1);

  harness.host.code = {
    ...harness.host.code!,
    id: "replacement-invite-session",
    code: "87654321",
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  };
  harness.render();
  const newCopy = startCopy();
  assert.equal(writes.length, 2);
  writes[1]!.resolve();
  await newCopy;
  assert.ok(elements(harness.render()).some(element => element.type === "button" && textContent(element) === "已复制协助信息"),
    "the new code's completed copy reports success");

  writes[0]!.resolve();
  await oldCopy;
  assert.ok(elements(harness.render()).some(element => element.type === "button" && textContent(element) === "已复制协助信息"),
    "a late copy completion for the prior code cannot replace or clear new-code feedback");
});
