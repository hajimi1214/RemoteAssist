import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type HookSlot = { value?: unknown; current?: unknown };
type Harness = ReturnType<typeof createHarness>;

const bridgeKey = Symbol.for("remoteassist.assistCodeSubmitGate.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const stubs = new Map<string, string>([
  ["react", `const current = () => globalThis[Symbol.for("remoteassist.assistCodeSubmitGate.test")].current;
    export const useEffect = effect => current().useEffect(effect);
    export const useRef = value => current().useRef(value);
    export const useState = value => current().useState(value);`],
  ["react/jsx-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("assist-code-submit-test.fragment");
    export const jsx = element;
    export const jsxs = element;`],
  ["react/jsx-dev-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("assist-code-submit-test.fragment");
    export const jsxDEV = element;`],
  ["./ui", "export const Icon = () => null; export const StatusMessage = () => null;"],
  ["./useCodeAssistHost", `const current = () => globalThis[Symbol.for("remoteassist.assistCodeSubmitGate.test")].current;
    export const useCodeAssistHost = () => current().host;`],
  ["./assistCodeExpiry", "export const remainingAssistCodeSeconds = () => null; export const shouldRevealAssistCode = () => false;"],
  ["./assistCodeClipboard", "export const copyAssistCode = async () => 'unavailable';"],
  ["./assistCodeInput", "export const normalizeAssistCodePaste = () => null;"],
  ["./platform", "export const nativeDesktop = true;"],
  ["./MobileHome", "export const GuestServiceHealthCheck = () => null;"],
  ["./serviceProfile", `export const readServiceAddress = () => ({ address: "https://assist.example.test", profile: "public-https" });
    export const serviceProfileLabel = () => "测试服务";`],
  ["./serviceAddressClipboard", "export const copyServiceAddress = async () => false;"],
  ["./assistCodeHostStatus", "export const codeAssistHostRecoveryNotice = () => '';"],
]);

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "assist-code-submit-gate-test-stubs",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("react")) return `\0assist-code-submit-test:${source}`;
      if (stubs.has(source) && importer?.endsWith("/src/WorkflowPages.tsx")) {
        return `\0assist-code-submit-test:${source}`;
      }
      return null;
    },
    load(id) {
      if (!id.startsWith("\0assist-code-submit-test:")) return null;
      return stubs.get(id.slice("\0assist-code-submit-test:".length)) ?? null;
    },
  }],
});
after(async () => { await server.close(); });

const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx") as {
  RemoteAssistWorkspace: (props: Record<string, unknown>) => ElementNode;
};

function createHarness() {
  const slots: HookSlot[] = [];
  const joins: string[] = [];
  let hostStartCalls = 0;
  let hostStopCalls = 0;
  let hostStopRejects = false;
  let holdHostStop = false;
  let resolveHostStop: (() => void) | undefined;
  let settingsOpens = 0;
  let cursor = 0;
  const host = {
    busy: false,
    code: null as null | { id: string; code: string; hostToken: string; expiresAt: string },
    controllerName: null as string | null,
    error: null as string | null,
    start: async () => { hostStartCalls++; },
    stop: async () => {
      hostStopCalls++;
      if (holdHostStop) await new Promise<void>(resolve => { resolveHostStop = resolve; });
      if (hostStopRejects) throw new Error("synthetic-cleanup-failure");
      host.code = null;
      host.controllerName = null;
    },
    stopForServerSwitch: async () => {},
  };
  const props = {
    auth: { user: { id: "test-user", username: "helper", email: "helper@example.test", role: "user" }, accessToken: "", refreshToken: "", expiresAt: "" },
    device: { id: "test-device", userId: "test-user", deviceName: "Test device", deviceFingerprint: "synthetic", osName: "Windows", appVersion: "test", note: "", lastSeenAt: "", online: true, current: true },
    signaling: {},
    onLogin() {},
    onOpenServiceSettings() { settingsOpens++; },
    onJoin(code: string) { joins.push(code); },
    onActivity() {},
    onHostActive() {},
    onRecord() {},
    onRegisterHostTeardown() {},
  };

  const harness = {
    joins,
    host,
    get hostStartCalls() { return hostStartCalls; },
    get hostStopCalls() { return hostStopCalls; },
    deferHostStop() { holdHostStop = true; },
    resolveHostStop() { holdHostStop = false; resolveHostStop?.(); },
    rejectHostStop() { hostStopRejects = true; },
    get settingsOpens() { return settingsOpens; },
    useEffect(_effect: () => unknown) { cursor++; },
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
  return [element, ...elements(element.props.children)];
}

function findCodeInput(tree: unknown): ElementNode {
  const input = elements(tree).find(element => element.type === "input" && element.props.id === "assist-code");
  assert.ok(input, "signed-in Remote Assist should render the one-time-code input");
  return input;
}

function findJoinForm(tree: unknown): ElementNode {
  const form = elements(tree).find(element => element.type === "form" && element.props.className === "join-form");
  assert.ok(form, "signed-in Remote Assist should render the join form");
  return form;
}

test("one valid assist code joins once when the actual form is submitted twice synchronously", () => {
  const harness = createHarness();
  const initialTree = harness.render();
  findCodeInput(initialTree).props.onChange({ target: { value: "24681357" } });

  const form = findJoinForm(harness.render());
  let prevented = 0;
  const event = { preventDefault() { prevented++; } };
  form.props.onSubmit(event);
  form.props.onSubmit(event);
  const pendingTree = harness.render();

  assert.equal(prevented, 2, "both native submit events should be handled");
  assert.deepEqual(harness.joins, ["24681357"], "the same valid code must be handed to onJoin exactly once");
  assert.equal(findCodeInput(pendingTree).props.disabled, true, "the input should be disabled while the join is pending");
  const pendingButton = elements(findJoinForm(pendingTree)).find(element => element.type === "button");
  assert.ok(pendingButton, "the join form should render its submit button");
  assert.equal(pendingButton.props.disabled, true, "the submit button should be disabled while the join is pending");
});

test("an invalid assist code never invokes the join callback", () => {
  const harness = createHarness();
  findCodeInput(harness.render()).props.onChange({ target: { value: "2468135" } });

  findJoinForm(harness.render()).props.onSubmit({ preventDefault() {} });
  const afterInvalidSubmit = harness.render();

  assert.deepEqual(harness.joins, [], "a code shorter than eight digits must not be joined");
  assert.equal(findCodeInput(afterInvalidSubmit).props.disabled, false, "invalid input must not lock the form");
});

test("signed-in health errors open service settings without joining a session", () => {
  const harness = createHarness();
  const tree = harness.render();
  const health = elements(tree).find(element => typeof element.type === "function" && element.type.name === "GuestServiceHealthCheck");
  assert.ok(health);
  assert.equal(health.props.address, "https://assist.example.test");
  assert.equal(typeof health.props.onOpenServiceSettings, "function");
  health.props.onOpenServiceSettings();
  assert.equal(harness.settingsOpens, 1);
  assert.deepEqual(harness.joins, []);
});

function textContent(node: unknown): string {
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return textContent((node as ElementNode).props.children);
}

test("ending a live host session confirms completion after cleanup resolves", async () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  harness.host.controllerName = "协助者已连接，本码已使用";
  const initialTree = harness.render();
  const stopButton = elements(initialTree).find(element => element.type === "button" && textContent(element).includes("结束本次远程协助"));
  assert.ok(stopButton, "a live host session exposes its explicit end action");

  stopButton.props.onClick();
  await Promise.resolve();

  const afterStop = harness.render();
  assert.equal(harness.hostStopCalls, 1, "the explicit action runs cleanup once");
  assert.ok(elements(afterStop).some(element => element.props.role === "status" && textContent(element).includes("远程协助已结束")),
    "successful cleanup shows a user-visible completion status");
});

test("ending a host session twice locks host actions until cleanup completes", async () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  harness.host.controllerName = "协助者已连接，本码已使用";
  harness.deferHostStop();

  const initialTree = harness.render();
  const stopButton = elements(initialTree).find(element => element.type === "button" && textContent(element).includes("结束本次远程协助"));
  assert.ok(stopButton, "a live host session exposes its explicit end action");
  stopButton.props.onClick();
  stopButton.props.onClick();
  await Promise.resolve();

  const whileStopping = harness.render();
  assert.equal(harness.hostStopCalls, 1, "synchronous double-click starts cleanup once");
  assert.ok(elements(whileStopping).some(element => element.props.role === "status" && textContent(element).includes("正在结束")),
    "pending cleanup is announced in a status region");
  assert.equal(elements(whileStopping).some(element => element.type === "button" && /生成操控码/.test(textContent(element))), false,
    "host cannot generate a code while cleanup is pending");
  assert.equal(harness.hostStartCalls, 0);

  harness.resolveHostStop();
  await new Promise<void>(resolve => setImmediate(resolve));
  const afterStop = harness.render();
  const generateButton = elements(afterStop).find(element => element.type === "button" && textContent(element).includes("生成操控码"));
  assert.ok(generateButton, "the generate action returns after cleanup completes");
  generateButton.props.onClick();
  assert.equal(harness.hostStartCalls, 1, "a new code can be generated after the previous session is stopped");
});

test("a failed host cleanup never shows the successful end confirmation", async () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  harness.host.controllerName = "协助者已连接，本码已使用";
  harness.rejectHostStop();
  const initialTree = harness.render();
  const stopButton = elements(initialTree).find(element => element.type === "button" && textContent(element).includes("结束本次远程协助"));
  assert.ok(stopButton, "a live host session exposes its explicit end action");

  stopButton.props.onClick();
  await Promise.resolve();
  await Promise.resolve();

  const afterStop = harness.render();
  assert.equal(harness.hostStopCalls, 1);
  assert.equal(elements(afterStop).some(element => element.props.role === "status" && textContent(element).includes("远程协助已结束")), false,
    "a rejected cleanup must not report success");
});
