import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type HookSlot = { value?: unknown; current?: unknown };
type Harness = ReturnType<typeof createHarness>;

const waitingNotice = "操控码已就绪，等待协助者输入。连接尚未建立；你可以随时结束本次远程协助。";
const bridgeKey = Symbol.for("remoteassist.hostWaitNotice.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;

const stubs = new Map<string, string>([
  ["react", `const current = () => globalThis[Symbol.for("remoteassist.hostWaitNotice.test")].current;
    export const useEffect = effect => current().useEffect(effect);
    export const useRef = value => current().useRef(value);
    export const useState = value => current().useState(value);`],
  ["react/jsx-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("host-wait-notice-test.fragment");
    export const jsx = element; export const jsxs = element;`],
  ["react/jsx-dev-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("host-wait-notice-test.fragment");
    export const jsxDEV = element;`],
  ["./ui", `export const Icon = () => null;
    export const StatusMessage = ({ children, error }) => ({ type: "div", props: { role: error ? "alert" : "status", children } });`],
  ["./useCodeAssistHost", `const current = () => globalThis[Symbol.for("remoteassist.hostWaitNotice.test")].current;
    export const useCodeAssistHost = () => current().host;`],
  ["./assistCodeExpiry", `export const remainingAssistCodeSeconds = (expiresAt, now = Date.now()) => {
      const expiry = Date.parse(expiresAt);
      return Number.isFinite(expiry) && Number.isFinite(now) ? Math.max(0, Math.ceil((expiry - now) / 1000)) : null;
    };
    export const shouldRevealAssistCode = (consumed, remaining) => !consumed && remaining !== null && remaining > 0;`],
  ["./assistCodeClipboard", "export const copyAssistCode = async () => 'unavailable';"],
  ["./assistCodeInput", "export const normalizeAssistCodePaste = () => null;"],
  ["./assistInvite", "export const formatAssistInvite = () => null;"],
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
    name: "host-wait-notice-test-stubs",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("react")) return `\0host-wait-notice-test:${source}`;
      if (stubs.has(source) && importer?.endsWith("/src/WorkflowPages.tsx")) return `\0host-wait-notice-test:${source}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0host-wait-notice-test:")) return null;
      return stubs.get(id.slice("\0host-wait-notice-test:".length)) ?? null;
    },
  }],
});

const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx") as {
  RemoteAssistWorkspace: (props: Record<string, unknown>) => ElementNode;
};

function createHarness() {
  const slots: HookSlot[] = [];
  let cursor = 0;
  const host = {
    busy: false,
    code: {
      id: "host-wait-test-code",
      code: "01230456",
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    } as { id: string; code: string; expiresAt: string } | null,
    controllerName: null as string | null,
    error: null as string | null,
    fileTransferSupported: false,
    fileOffer: null,
    fileProgress: [],
    receivedFile: null,
    sendFile: () => undefined,
    acceptFileTransfer: () => false,
    declineFileTransfer: () => false,
    cancelFileTransfer: () => false,
    clearReceivedFile: () => {},
    start: async () => {},
    stop: async () => {},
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
    onJoin() {},
    onActivity() {},
    onHostActive() {},
    onRecord() {},
    onRegisterHostTeardown() {},
  };
  const harness = {
    host,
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

type RenderedElement = { element: ElementNode; ancestors: ElementNode[] };

function renderedElements(node: unknown, ancestors: ElementNode[] = []): RenderedElement[] {
  if (Array.isArray(node)) return node.flatMap(child => renderedElements(child, ancestors));
  if (!node || typeof node !== "object" || !("props" in node)) return [];

  const element = node as ElementNode;
  const children = typeof element.type === "function"
    ? (element.type as (props: Record<string, any>) => unknown)(element.props)
    : element.props.children;
  return [
    { element, ancestors },
    ...renderedElements(children, [...ancestors, element]),
  ];
}

function textContent(node: unknown): string {
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return textContent((node as ElementNode).props.children);
}

function hostCardElements(harness: Harness) {
  const rendered = renderedElements(harness.render());
  const hostCard = rendered.find(({ element }) =>
    element.type === "article" && String(element.props.className ?? "").split(/\s+/).includes("assist-host-card"))?.element;
  assert.ok(hostCard, "the host code card remains present");
  return rendered.filter(({ ancestors }) => ancestors.includes(hostCard));
}

function waitingStatuses(elements: RenderedElement[]) {
  return elements.filter(({ element }) => element.props.role === "status" && textContent(element) === waitingNotice);
}

after(async () => {
  await server.close();
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
});

test("an unconsumed, unexpired host code announces waiting without implying a connection and keeps the end action", () => {
  const harness = createHarness();
  harness.host.controllerName = "";
  const elements = hostCardElements(harness);
  const statuses = waitingStatuses(elements);

  assert.equal(statuses.length, 1, "the ready host code exposes one live status announcement");
  assert.equal(textContent(statuses[0]!.element), waitingNotice);
  assert.match(textContent(statuses[0]!.element), /连接尚未建立/);
  assert.ok(elements.some(({ element }) => element.type === "button" && textContent(element) === "结束本次远程协助"),
    "the host can still end the session while waiting");
});

test("a consumed host code does not show the waiting notice", () => {
  const harness = createHarness();
  harness.host.controllerName = "Synthetic controller";

  assert.equal(waitingStatuses(hostCardElements(harness)).length, 0);
});

test("an expired host code does not show the waiting notice", () => {
  const harness = createHarness();
  harness.host.code!.expiresAt = new Date(Date.now() - 60_000).toISOString();

  assert.equal(waitingStatuses(hostCardElements(harness)).length, 0);
});

test("a host code with unavailable expiry does not show the waiting notice", () => {
  const harness = createHarness();
  harness.host.code!.expiresAt = "invalid-expiry";

  assert.equal(waitingStatuses(hostCardElements(harness)).length, 0);
});
