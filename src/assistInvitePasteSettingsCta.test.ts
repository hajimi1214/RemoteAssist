import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type HookSlot = { value?: unknown; current?: unknown };
type Harness = ReturnType<typeof createHarness>;

const bridgeKey = Symbol.for("remoteassist.assistInvitePasteSettingsCta.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;

const stubs = new Map<string, string>([
  ["react", `const current = () => globalThis[Symbol.for("remoteassist.assistInvitePasteSettingsCta.test")].current;
    export const useEffect = effect => current().useEffect(effect);
    export const useRef = value => current().useRef(value);
    export const useState = value => current().useState(value);`],
  ["react/jsx-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("assist-invite-paste-settings-cta.fragment");
    export const jsx = element; export const jsxs = element;`],
  ["react/jsx-dev-runtime", `const element = (type, props) => ({ type, props: props ?? {} });
    export const Fragment = Symbol.for("assist-invite-paste-settings-cta.fragment");
    export const jsxDEV = element;`],
  ["./ui", `export const Icon = () => null;
    export const StatusMessage = ({ children, error }) => ({ type: "div", props: { role: error ? "alert" : "status", children } });`],
  ["./useCodeAssistHost", `const current = () => globalThis[Symbol.for("remoteassist.assistInvitePasteSettingsCta.test")].current;
    export const useCodeAssistHost = () => current().host;`],
  ["./assistCodeExpiry", "export const remainingAssistCodeSeconds = () => 60; export const shouldRevealAssistCode = (consumed, remaining) => !consumed && remaining !== null && remaining > 0;"],
  ["./assistCodeClipboard", "export const copyAssistCode = async () => 'unavailable';"],
  ["./platform", "export const nativeDesktop = true;"],
  ["./MobileHome", "export const GuestServiceHealthCheck = () => null;"],
  ["./serviceProfile", `const current = () => globalThis[Symbol.for("remoteassist.assistInvitePasteSettingsCta.test")].current;
    export const readServiceAddress = () => ({ address: current().serviceAddress, profile: "self-hosted" });
    export const serviceProfileLabel = () => "公网 HTTPS 服务";`],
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
    name: "assist-invite-paste-settings-cta-test-stubs",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("react")) return `\0assist-invite-paste-settings-cta-test:${source}`;
      if (stubs.has(source) && importer?.endsWith("/src/WorkflowPages.tsx")) return `\0assist-invite-paste-settings-cta-test:${source}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0assist-invite-paste-settings-cta-test:")) return null;
      return stubs.get(id.slice("\0assist-invite-paste-settings-cta-test:".length)) ?? null;
    },
  }],
});

const { RemoteAssistWorkspace } = await server.ssrLoadModule("/src/WorkflowPages.tsx") as {
  RemoteAssistWorkspace: (props: Record<string, unknown>) => ElementNode;
};

function createHarness() {
  const slots: HookSlot[] = [];
  const joins: string[] = [];
  let cursor = 0;
  let settingsOpens = 0;
  const settingsCandidates: Array<string | undefined> = [];
  const host = {
    busy: false,
    code: null as null | { id: string; code: string; expiresAt: string },
    controllerName: null as string | null,
    error: null as string | null,
    start: async () => {},
    stop: async () => {},
    stopForServerSwitch: async () => {},
  };
  const props = {
    auth: { user: { id: "test-user", username: "helper", email: "helper@example.test", role: "user" }, accessToken: "", refreshToken: "", expiresAt: "" },
    device: { id: "test-device", userId: "test-user", deviceName: "Test device", deviceFingerprint: "synthetic", osName: "Windows", appVersion: "test", note: "", lastSeenAt: "", online: true, current: true },
    signaling: {},
    onLogin() {},
    onOpenServiceSettings(candidateAddress?: string) { settingsOpens++; settingsCandidates.push(candidateAddress); },
    onJoin(code: string) { joins.push(code); },
    onActivity() {},
    onHostActive() {},
    onRecord() {},
    onRegisterHostTeardown() {},
  };
  const harness = {
    host,
    props,
    joins,
    settingsCandidates,
    get settingsOpens() { return settingsOpens; },
    serviceAddress: "https://assist.example.test/",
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

function findCodeInput(tree: unknown): ElementNode {
  const input = elements(tree).find(element => element.type === "input" && element.props.id === "assist-code");
  assert.ok(input, "the Remote Assist invite form should render its code input");
  return input;
}

function findJoinForm(tree: unknown): ElementNode {
  const form = elements(tree).find(element => element.type === "form" && element.props.className === "join-form");
  assert.ok(form, "the Remote Assist invite form should remain available");
  return form;
}

function paste(input: ElementNode, text: string): number {
  let prevented = 0;
  input.props.onPaste({
    preventDefault() { prevented++; },
    clipboardData: { getData: (type: string) => type === "text" ? text : "" },
  });
  return prevented;
}

function settingsButtonsWithinForm(tree: unknown): ElementNode[] {
  const form = findJoinForm(tree);
  return elements(form.props.children).filter(element => element.type === "button" && /服务地址/.test(textContent(element)));
}

function findForeignOriginNotice(tree: unknown): ElementNode {
  const notice = elements(tree).find(element => element.type === "small" && element.props.role === "alert" && textContent(element).includes("两端服务地址不一致"));
  assert.ok(notice, "a foreign-origin invite should keep its mismatch notice visible");
  return notice;
}

after(async () => {
  await server.close();
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
});

test("foreign-origin invite offers a reviewed candidate service without filling the code or connecting", () => {
  const harness = createHarness();
  const initialInput = findCodeInput(harness.render());
  const prevented = paste(initialInput, "服务地址：https://other.example.test/\n一次性操控码：76543210");
  const afterPaste = harness.render();
  const input = findCodeInput(afterPaste);
  const ctas = settingsButtonsWithinForm(afterPaste);
  const noticeText = textContent(findForeignOriginNotice(afterPaste));

  assert.equal(prevented, 1, "invite paste is handled without browser insertion");
  assert.equal(input.props.value, "", "a code from another service is never filled into the input");
  assert.ok(noticeText.includes("当前服务地址：https://assist.example.test"));
  assert.ok(noticeText.includes("邀请服务地址：https://other.example.test"));
  assert.equal(noticeText.includes("76543210"), false, "the rejected invite code is never rendered");
  assert.equal(ctas.length, 1, "an origin mismatch exposes a single inline settings action");
  assert.deepEqual(harness.joins, [], "a mismatched invite never connects automatically");
  assert.equal(harness.settingsOpens, 0, "rendering the CTA does not open settings");

  ctas[0]!.props.onClick();

  assert.equal(harness.settingsOpens, 1, "clicking the CTA calls only the existing settings callback");
  assert.deepEqual(harness.settingsCandidates, ["https://other.example.test"], "the validated invite origin is passed as a candidate, not applied as configuration");
  assert.equal(harness.serviceAddress, "https://assist.example.test/", "opening settings does not auto-switch the configured service");
  const afterSettings = harness.render();
  assert.equal(findCodeInput(afterSettings).props.value, "", "opening settings does not restore or fill the mismatched code");
  assert.equal(textContent(findForeignOriginNotice(afterSettings)), noticeText, "the mismatch comparison remains visible after opening settings");
  assert.deepEqual(harness.joins, [], "opening settings does not submit the invite");

  paste(findCodeInput(afterSettings), "invalid invitation");
  const afterInvalidPaste = harness.render();
  assert.equal(findCodeInput(afterInvalidPaste).props.value, "");
  assert.doesNotMatch(textContent(afterInvalidPaste), /https:\/\/other\.example\.test/);
  assert.ok(textContent(afterInvalidPaste).includes("粘贴内容必须是 8 位数字"));
  assert.deepEqual(harness.joins, [], "invalid replacement content cannot connect");
});

test("same-origin invite still requires the user to submit the populated code", () => {
  const harness = createHarness();
  const input = findCodeInput(harness.render());
  assert.equal(paste(input, "服务地址：https://assist.example.test/\n一次性操控码：01234567"), 1);

  const afterPaste = harness.render();
  assert.equal(findCodeInput(afterPaste).props.value, "01234567", "a matching invite can populate its code");
  assert.deepEqual(harness.joins, [], "pasting a matching invite does not connect automatically");
  assert.equal(settingsButtonsWithinForm(afterPaste).length, 0, "a matching invite does not show a mismatch CTA");

  findJoinForm(afterPaste).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.joins, ["01234567"], "the existing explicit submit remains the only connect action");
});

test("invalid invite paste keeps the code empty and does not offer service switching", () => {
  const harness = createHarness();
  const input = findCodeInput(harness.render());
  assert.equal(paste(input, "服务地址:not a URL\n一次性操控码：76543210"), 1);

  const afterPaste = harness.render();
  assert.equal(findCodeInput(afterPaste).props.value, "", "malformed invite data does not populate the code");
  assert.equal(settingsButtonsWithinForm(afterPaste).length, 0, "invalid data is not mislabeled as a service mismatch");
  assert.deepEqual(harness.joins, [], "invalid invite data never connects");

  findCodeInput(afterPaste).props.onChange({ target: { value: "not-a-code" } });
  const invalidManualEntry = harness.render();
  findJoinForm(invalidManualEntry).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.joins, [], "invalid manual code remains blocked from connection");
});
