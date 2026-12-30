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
  ["./ui", `export const Icon = () => null;
    export const StatusMessage = ({ children, error }) => ({ type: "div", props: { role: error ? "alert" : "status", children } });`],
  ["./useCodeAssistHost", `const current = () => globalThis[Symbol.for("remoteassist.assistCodeSubmitGate.test")].current;
    export const useCodeAssistHost = () => current().host;`],
  ["./assistCodeExpiry", "export const remainingAssistCodeSeconds = (expiresAt, now = Date.now()) => { const expiry = Date.parse(expiresAt); return Number.isFinite(expiry) && Number.isFinite(now) ? Math.max(0, Math.ceil((expiry - now) / 1000)) : null; }; export const shouldRevealAssistCode = (consumed, remaining) => !consumed && remaining !== null && remaining > 0;"],
  ["./assistCodeClipboard", `const current = () => globalThis[Symbol.for("remoteassist.assistCodeSubmitGate.test")].current;
    export const copyAssistCode = (...args) => current().copyAssistCode(...args);`],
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
  const effects: (() => unknown)[] = [];
  const joins: string[] = [];
  let hostStartCalls = 0;
  let hostStopCalls = 0;
  let hostStopFailuresRemaining = 0;
  let holdHostStop = false;
  let resolveHostStop: (() => void) | undefined;
  let settingsOpens = 0;
  let cursor = 0;
  let copyImplementation: (...args: unknown[]) => Promise<"copied" | "unavailable" | "failed"> = async () => "unavailable";
  const host = {
    busy: false,
    code: null as null | { id: string; code: string; hostToken: string; expiresAt: string },
    controllerName: null as string | null,
    error: null as string | null,
    start: async () => { hostStartCalls++; },
    stop: async () => {
      hostStopCalls++;
      if (holdHostStop) await new Promise<void>(resolve => { resolveHostStop = resolve; });
      if (hostStopFailuresRemaining > 0) {
        hostStopFailuresRemaining--;
        host.error = "无法安全释放远程输入，请重试结束本次远程协助。";
        throw new Error("synthetic-cleanup-failure");
      }
      host.error = null;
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
    promptForNewAssistCode: false,
    onNewAssistCodePromptConsumed() {},
    onJoin(code: string) { joins.push(code); },
    onActivity() {},
    onHostActive() {},
    onRecord() {},
    onRegisterHostTeardown() {},
  };

  const harness = {
    joins,
    host,
    props,
    get hostStartCalls() { return hostStartCalls; },
    get hostStopCalls() { return hostStopCalls; },
    deferHostStop() { holdHostStop = true; },
    resolveHostStop() { holdHostStop = false; resolveHostStop?.(); },
    rejectHostStop(times = 1) { hostStopFailuresRemaining += times; },
    get settingsOpens() { return settingsOpens; },
    copyAssistCode(...args: unknown[]) { return copyImplementation(...args); },
    setCopyAssistImplementation(implementation: (...args: unknown[]) => Promise<"copied" | "unavailable" | "failed">) {
      copyImplementation = implementation;
    },
    get effects() { return effects; },
    useEffect(effect: () => unknown) { cursor++; effects.push(effect); },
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

test("assist code input preserves malformed manual values and keeps join disabled", () => {
  for (const value of ["2468135", "246813579", "24x81357"]) {
    const harness = createHarness();
    findCodeInput(harness.render()).props.onChange({ target: { value } });

    const enteredTree = harness.render();
    assert.equal(findCodeInput(enteredTree).props.value, value, `manual value ${JSON.stringify(value)} should remain visible`);
    assert.equal("maxLength" in findCodeInput(enteredTree).props, false, "the browser must not silently truncate manual input before validation");
    const joinButton = elements(findJoinForm(enteredTree)).find(element => element.type === "button");
    assert.ok(joinButton, "the join button remains available for validation feedback");
    assert.equal(joinButton.props.disabled, true, `manual value ${JSON.stringify(value)} must not enable joining`);

    findJoinForm(enteredTree).props.onSubmit({ preventDefault() {} });
    assert.deepEqual(harness.joins, [], `manual value ${JSON.stringify(value)} must never reach onJoin`);
  }
});

test("assist code input keeps leading zeroes and joins only after explicit submit", () => {
  const harness = createHarness();
  findCodeInput(harness.render()).props.onChange({ target: { value: "01234567" } });

  const enteredTree = harness.render();
  assert.equal(findCodeInput(enteredTree).props.value, "01234567", "valid manual input preserves its leading zero");
  assert.deepEqual(harness.joins, [], "typing a valid code alone must not start a session");
  const joinButton = elements(findJoinForm(enteredTree)).find(element => element.type === "button");
  assert.ok(joinButton);
  assert.equal(joinButton.props.disabled, false, "a valid eight-digit code enables the explicit join action");

  findJoinForm(enteredTree).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.joins, ["01234567"], "explicit submit joins with the exact code, including its leading zero");
});

test("assist code input still normalizes a valid separated paste without auto-joining", () => {
  const harness = createHarness();
  let prevented = 0;
  findCodeInput(harness.render()).props.onPaste({
    preventDefault() { prevented++; },
    clipboardData: { getData: (type: string) => type === "text" ? "0123 4567" : "" },
  });

  const pastedTree = harness.render();
  assert.equal(prevented, 1, "the component handles the paste before the browser truncates it");
  assert.equal(findCodeInput(pastedTree).props.value, "01234567", "separated paste normalizes to the original eight digits");
  assert.deepEqual(harness.joins, [], "pasting a valid code never auto-submits it");
  const joinButton = elements(findJoinForm(pastedTree)).find(element => element.type === "button");
  assert.ok(joinButton);
  assert.equal(joinButton.props.disabled, false);
});

test("a rejected invite paste clears an earlier code and cannot join it", () => {
  for (const text of [
    "这不是有效的协助邀请",
    "服务地址：https://other.example.test/\n一次性操控码：76543210",
  ]) {
    const harness = createHarness();
    findCodeInput(harness.render()).props.onChange({ target: { value: "24681357" } });

    let prevented = 0;
    findCodeInput(harness.render()).props.onPaste({
      preventDefault() { prevented++; },
      clipboardData: { getData: (type: string) => type === "text" ? text : "" },
    });

    const afterRejectedPaste = harness.render();
    assert.equal(prevented, 1, "the component handles the rejected paste");
    assert.equal(findCodeInput(afterRejectedPaste).props.value, "", "a rejected paste must discard any previously entered code");
    assert.equal(findCodeInput(afterRejectedPaste).props.disabled, false, "the user can enter a fresh code after a rejected paste");
    assert.ok(elements(afterRejectedPaste).some(element => element.props.role === "alert"), "the paste failure remains visible");

    findJoinForm(afterRejectedPaste).props.onSubmit({ preventDefault() {} });
    assert.deepEqual(harness.joins, [], "a rejected paste must never submit the earlier code");
  }
});

test("service recovery asks for a new code, focuses the empty input, and never auto-joins", () => {
  const harness = createHarness();
  let focused = 0;
  let consumed = 0;
  harness.props.promptForNewAssistCode = true;
  harness.props.onNewAssistCodePromptConsumed = () => { consumed++; };
  const tree = harness.render();
  const input = findCodeInput(tree);
  input.props.ref.current = { focus() { focused++; } };
  for (const effect of harness.effects) effect();

  assert.equal(input.props.value, "", "an old one-time code is never restored");
  assert.equal(focused, 1, "the user is placed in the new-code field");
  assert.equal(consumed, 1, "the one-shot prompt is consumed after it is shown");
  assert.match(textContent(tree), /请让对方重新生成操控码，再输入新码/);
  assert.match(textContent(tree), /点击“连接电脑”/);
  assert.deepEqual(harness.joins, [], "showing the continuation never submits a code");
});

test("late clipboard success is ignored after the current assist code is consumed", async () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const initialTree = harness.render();
  const copyButton = elements(initialTree).find(element => element.type === "button" && textContent(element) === "复制操控码");
  assert.ok(copyButton, "a current unconsumed code can be copied");

  let resolveCopy!: (result: "copied" | "unavailable" | "failed") => void;
  harness.setCopyAssistImplementation(() => new Promise(resolve => { resolveCopy = resolve; }));
  const copyInFlight = copyButton.props.onClick();

  harness.host.controllerName = "协助者已连接，本码已使用";
  const consumedTree = harness.render();
  assert.equal(textContent(copyButton), "复制操控码", "a stale tree does not announce completion while copying");
  resolveCopy("copied");
  await copyInFlight;

  const afterLateCopy = harness.render();
  const afterCopyButton = elements(afterLateCopy).find(element => element.type === "button" && textContent(element).includes("复制操控码"));
  assert.ok(afterCopyButton, "the consumed session remains visible for explicit cleanup");
  assert.notEqual(textContent(afterCopyButton), "已复制", "a consumed code cannot be reported as newly copied");
  assert.match(textContent(consumedTree), /本码已使用/);
});

test("same-code copy is single-flight and stale feedback timers cannot overwrite newer results", async () => {
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const priorSetTimeout = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const priorClearTimeout = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  let nextTimerId = 1;
  const timers = new Map<number, { callback: () => void; cleared: boolean }>();
  const clipboardValues: string[] = [];
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    value: (callback: () => void) => {
      const id = nextTimerId++;
      timers.set(id, { callback, cleared: false });
      return id;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    value: (id?: number) => {
      const timer = id === undefined ? undefined : timers.get(id);
      if (timer) timer.cleared = true;
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { async writeText(value: string) { clipboardValues.push(value); } } },
  });

  try {
    const harness = createHarness();
    harness.host.code = {
      id: "synthetic-session",
      code: "24681357",
      hostToken: "synthetic-invalid-host",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const pendingResults: Array<(result: "copied" | "unavailable" | "failed") => void> = [];
    harness.setCopyAssistImplementation((...args) => new Promise(resolve => {
      const writeText = args[3] as (text: string) => Promise<void>;
      const value = String(args[0]);
      pendingResults.push(result => {
        if (result === "copied") {
          void writeText(value).then(() => resolve("copied"), () => resolve("failed"));
        } else {
          resolve(result);
        }
      });
    }));

    const findCopyButton = (tree: unknown) => {
      const button = elements(tree).find(element => element.type === "button" && ["复制操控码", "已复制"].includes(textContent(element)));
      assert.ok(button, "a visible copy-code action should exist for the active code");
      return button;
    };

    const initialCopyButton = findCopyButton(harness.render());
    initialCopyButton.props.onClick();
    initialCopyButton.props.onClick();
    assert.equal(pendingResults.length, 1, "repeated clicks during one same-code copy only start one clipboard operation");
    assert.deepEqual(clipboardValues, [], "the deferred clipboard write has not completed yet");

    pendingResults[0]!("copied");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(clipboardValues, ["24681357"], "single-flight writes the code exactly once");
    let currentTree = harness.render();
    assert.equal(textContent(findCopyButton(currentTree)), "已复制", "the first completed copy shows success feedback");
    assert.equal(timers.size, 1, "success feedback should schedule exactly one expiry timer");
    const firstTimerId = Math.min(...timers.keys());
    const staleFirstTimer = timers.get(firstTimerId)!.callback;

    const secondCopyButton = findCopyButton(currentTree);
    secondCopyButton.props.onClick();
    assert.equal(pendingResults.length, 2, "a later deliberate copy can start after the first settles");
    pendingResults[1]!("copied");
    await new Promise<void>(resolve => setImmediate(resolve));
    currentTree = harness.render();
    assert.equal(textContent(findCopyButton(currentTree)), "已复制", "the newer copy displays success");
    const latestTimerId = Math.max(...timers.keys());
    assert.ok(latestTimerId > firstTimerId, "each successful feedback uses a new timer");

    staleFirstTimer();
    currentTree = harness.render();
    assert.equal(textContent(findCopyButton(currentTree)), "已复制", "a stale timeout from an older attempt cannot clear newer success");
    assert.equal(elements(currentTree).some(element => element.props.role === "alert" && textContent(element).includes("复制失败")), false,
      "a successful current copy cannot simultaneously show an older failure");

    findCopyButton(currentTree).props.onClick();
    assert.equal(pendingResults.length, 3);
    pendingResults[2]!("failed");
    await new Promise<void>(resolve => setImmediate(resolve));
    currentTree = harness.render();
    assert.equal(textContent(findCopyButton(currentTree)), "复制操控码", "a failed new attempt clears stale success feedback");
    assert.equal(elements(currentTree).some(element => element.props.role === "alert" && textContent(element).includes("复制失败")), true,
      "a failed new attempt shows its own error feedback");
    assert.deepEqual(clipboardValues, ["24681357", "24681357"], "failed clipboard attempts are not counted as successful writes");

    timers.get(latestTimerId)!.callback();
    currentTree = harness.render();
    assert.equal(textContent(findCopyButton(currentTree)), "复制操控码", "a stale success timer cannot clear or replace a newer failure");
    assert.equal(elements(currentTree).some(element => element.props.role === "alert" && textContent(element).includes("复制失败")), true,
      "the current failed result remains visible after stale timer callbacks");
  } finally {
    if (priorNavigator) Object.defineProperty(globalThis, "navigator", priorNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (priorSetTimeout) Object.defineProperty(globalThis, "setTimeout", priorSetTimeout);
    if (priorClearTimeout) Object.defineProperty(globalThis, "clearTimeout", priorClearTimeout);
  }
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

test("host signaling failures offer service settings without starting or stopping a session", () => {
  for (const error of [
    "无法生成操控码，请检查服务是否在线并重新登录。",
    "信令服务已关闭或正在重启。请等服务恢复后重新生成操控码。",
    "协助连接已中断。请检查网络和服务状态，再重新生成操控码。",
  ]) {
    const harness = createHarness();
    harness.host.error = error;
    const tree = harness.render();
    const settingsButton = elements(tree).find(element => element.type === "button" && textContent(element) === "检查服务地址");
    assert.ok(settingsButton, `${error} should offer nearby service settings`);
    settingsButton.props.onClick();

    assert.equal(harness.settingsOpens, 1, "the action opens the existing settings callback once");
    assert.equal(harness.hostStartCalls, 0, "opening settings never starts or retries code generation");
    assert.equal(harness.hostStopCalls, 0, "opening settings never stops a session");
    assert.deepEqual(harness.joins, [], "opening settings never joins a session");
  }
});

test("terminal and unrelated host errors do not offer service settings", () => {
  for (const error of [
    "本次远程协助请求已被拒绝，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。",
    "本次操控码或远程协助授权已到期，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。",
    "协助者已结束本次远程协助，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。",
    "无法安全释放远程输入，请重试结束本次远程协助。",
  ]) {
    const harness = createHarness();
    harness.host.error = error;
    const tree = harness.render();
    assert.equal(elements(tree).some(element => element.type === "button" && textContent(element) === "检查服务地址"), false,
      `${error} should not offer service settings`);
    assert.equal(harness.settingsOpens, 0);
    assert.equal(harness.hostStartCalls, 0);
    assert.equal(harness.hostStopCalls, 0);
  }
});

test("a retained host code keeps service settings hidden while its session is active", () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  harness.host.error = "信令服务已关闭或正在重启。请等服务恢复后重新生成操控码。";
  const tree = harness.render();

  assert.equal(elements(tree).some(element => element.type === "button" && textContent(element) === "检查服务地址"), false,
    "an active code session must not expose service switching before cleanup finishes");
  assert.equal(harness.settingsOpens, 0);
  assert.equal(harness.hostStartCalls, 0);
  assert.equal(harness.hostStopCalls, 0);
});

test("host shows the consumed code controller as a labeled connected status without failure recovery copy", () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  harness.host.controllerName = "协助者已连接，本码已使用";

  const tree = harness.render();
  assert.ok(elements(tree).some(element => element.type === "strong" && textContent(element).trim() === "协助状态"),
    "the host card labels the controller progress separately from a person name");
  const connectedStatus = elements(tree).find(element => element.props.role === "status" && textContent(element).includes("协助者已连接"));
  assert.ok(connectedStatus, "the consumed-code state is exposed as an accessible connection status");
  assert.doesNotMatch(textContent(connectedStatus), /未能成功进入桌面|结束本次远程协助后重新生成/,
    "connected state does not imply that the connection failed");
  assert.ok(elements(tree).some(element => element.type === "button" && textContent(element).includes("结束本次远程协助")),
    "the host can still explicitly end the active session");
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

test("host cleanup can be retried after repeated failures and confirms only after retry succeeds", async () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  harness.host.controllerName = "协助者已连接，本码已使用";
  harness.rejectHostStop(2);
  const initialTree = harness.render();
  const stopButton = elements(initialTree).find(element => element.type === "button" && textContent(element).includes("结束本次远程协助"));
  assert.ok(stopButton, "a live host session exposes its explicit end action");

  stopButton.props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));

  let afterStop = harness.render();
  assert.equal(harness.hostStopCalls, 1);
  assert.ok(elements(afterStop).some(element => element.props.role === "alert" && textContent(element).includes("无法安全释放远程输入")),
    "a rejected cleanup visibly renders its error message as an alert");
  let retryButton = elements(afterStop).find(element => element.type === "button" && textContent(element).includes("重试结束远程协助"));
  assert.ok(retryButton, "a rejected cleanup exposes an explicit retry action");
  assert.equal(elements(afterStop).some(element => element.props.role === "status" && textContent(element).includes("远程协助已结束")), false,
    "a rejected cleanup must not report success");
  assert.equal(elements(afterStop).some(element => element.type === "button" && textContent(element).includes("生成操控码")), false,
    "a failed cleanup must not expose a new-code action");

  retryButton.props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));
  afterStop = harness.render();
  assert.equal(harness.hostStopCalls, 2);
  assert.ok(elements(afterStop).some(element => element.type === "button" && textContent(element).includes("重试结束远程协助")),
    "a second cleanup failure keeps the retry action available");
  assert.equal(elements(afterStop).some(element => element.props.role === "status" && textContent(element).includes("远程协助已结束")), false);

  retryButton = elements(afterStop).find(element => element.type === "button" && textContent(element).includes("重试结束远程协助"));
  assert.ok(retryButton);
  retryButton.props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));
  const afterSuccessfulRetry = harness.render();
  assert.equal(harness.hostStopCalls, 3);
  assert.ok(elements(afterSuccessfulRetry).some(element => element.props.role === "status" && textContent(element).includes("远程协助已结束")),
    "successful retry shows the existing completion status");
  assert.ok(elements(afterSuccessfulRetry).some(element => element.type === "button" && textContent(element).includes("生成操控码")),
    "successful retry restores the new-code action");
});

test("expired-code renewal failure leaves only the cleanup retry until the old session stops", async () => {
  const harness = createHarness();
  harness.host.code = {
    id: "synthetic-expired-session",
    code: "24681357",
    hostToken: "synthetic-invalid-host",
    expiresAt: new Date(Date.now() - 1_000).toISOString(),
  };
  harness.rejectHostStop();
  let tree = harness.render();
  const renewButton = elements(tree).find(element => element.type === "button" && textContent(element) === "重新生成操控码");
  assert.ok(renewButton, "an expired code may be renewed before cleanup fails");
  renewButton.props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));

  tree = harness.render();
  assert.equal(harness.hostStopCalls, 1);
  assert.equal(harness.hostStartCalls, 0, "failed cleanup must not start a new code session");
  assert.equal(elements(tree).some(element => element.type === "button" && textContent(element) === "重新生成操控码"), false,
    "the duplicate renewal action is hidden while cleanup is unresolved");
  let retry = elements(tree).find(element => element.type === "button" && textContent(element) === "重试结束远程协助");
  assert.ok(retry, "the single safe recovery action remains available");
  retry.props.onClick();
  await new Promise<void>(resolve => setImmediate(resolve));

  tree = harness.render();
  assert.equal(harness.hostStopCalls, 2);
  assert.equal(harness.hostStartCalls, 0, "the retry only ends the old session");
  assert.equal(elements(tree).some(element => element.type === "button" && textContent(element) === "重新生成操控码"), false);
  const generate = elements(tree).find(element => element.type === "button" && textContent(element).includes("生成操控码"));
  assert.ok(generate, "a clean session restores the explicit generate-code action");
  generate.props.onClick();
  assert.equal(harness.hostStartCalls, 1, "generating the replacement requires a separate user action");
});
