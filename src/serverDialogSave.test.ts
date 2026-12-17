import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createServer, type ViteDevServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type HookSlot = { value?: unknown; current?: unknown };
type Harness = ReturnType<typeof createHarness>;

const bridgeKey = Symbol.for("remoteassist.serverDialogSave.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;

const hookStub = `const current = () => globalThis[Symbol.for("remoteassist.serverDialogSave.test")].current;
export const useEffect = effect => current().useEffect(effect);
export const useRef = value => current().useRef(value);
export const useState = value => current().useState(value);`;
const jsxStub = `const element = (type, props) => ({ type, props: props ?? {} });
export const Fragment = Symbol.for("server-dialog-save.fragment");
export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;

let server: ViteDevServer;
let ServerDialog: (props: Record<string, unknown>) => ElementNode;
let originalWindowDescriptor: PropertyDescriptor | undefined;

before(async () => {
  originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      setTimeout,
      clearTimeout,
    },
  });
  server = await createServer({
    configFile: false,
    appType: "custom",
    logLevel: "error",
    ssr: { noExternal: true },
    server: { middlewareMode: true, hmr: false, watch: null },
    plugins: [{
      name: "server-dialog-save-test-hooks",
      enforce: "pre",
      resolveId(source) {
        if (source.startsWith("react")) return `\0server-dialog-save-test:${source}`;
        return null;
      },
      load(id) {
        if (id === "\0server-dialog-save-test:react") return hookStub;
        if (id.startsWith("\0server-dialog-save-test:react/")) return jsxStub;
        return null;
      },
    }],
  });
  ({ ServerDialog } = await server.ssrLoadModule("/src/MobileHome.tsx"));
});

after(async () => {
  await server?.close();
  if (originalWindowDescriptor) Object.defineProperty(globalThis, "window", originalWindowDescriptor);
  else Reflect.deleteProperty(globalThis, "window");
  delete (globalThis as Record<symbol, unknown>)[bridgeKey];
});

function createHarness(onSave: (url: string) => Promise<void>, healthCheck: () => Promise<number> = async () => 4, candidateAddress: string | null = null) {
  const slots: HookSlot[] = [];
  let cursor = 0;
  let healthChecks = 0;
  let closeCalls = 0;
  const healthSuccesses: Array<{ address: string; elapsedMs?: number; checkedAt: number }> = [];
  const healthResults: Array<{ address: string; ok: boolean; elapsedMs?: number; checkedAt: number }> = [];
  const props = {
    candidateAddress,
    signaling: {
      serviceURL: () => "https://old-service.example.test",
      async testServerHealth() { healthChecks++; return healthCheck(); },
    },
    onSave,
    onClose() { closeCalls++; },
    onHealthCheckSuccess(result: { address: string; elapsedMs?: number; checkedAt: number }) { healthSuccesses.push(result); },
    onHealthCheckResult(result: { address: string; ok: boolean; elapsedMs?: number; checkedAt: number }) { healthResults.push(result); },
  };
  const harness = {
    get healthChecks() { return healthChecks; },
    get closeCalls() { return closeCalls; },
    healthSuccesses,
    healthResults,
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
      cursor = 0;
      bridge.current = harness;
      return ServerDialog(props);
    },
    renderModal(root: ElementNode) {
      cursor = 0;
      bridge.current = harness;
      return (root.type as (props: Record<string, unknown>) => ElementNode)(root.props);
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
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return text((node as ElementNode).props.children);
}

function serviceField(root: ElementNode): ElementNode {
  const field = elements(root).find(element => element.props.label === "服务地址");
  assert.ok(field, "ServerDialog should render its actual service-address field");
  return field;
}

function findForm(root: ElementNode): ElementNode {
  const form = elements(root).find(element => element.type === "form");
  assert.ok(form, "ServerDialog should render its actual save form");
  return form;
}

function submitButton(form: ElementNode): ElementNode {
  const button = elements(form).find(element => element.type === "button" && element.props.type === "submit");
  assert.ok(button, "ServerDialog should render its save button");
  return button;
}

async function prepareHealthCheckedForm(harness: Harness): Promise<{ root: ElementNode; form: ElementNode }> {
  let root = harness.render();
  serviceField(root).props.onChange({ target: { value: "https://new-service.example.test" } });
  root = harness.render();
  const testButton = elements(root).find(element => element.type === "button" && text(element.props.children).includes("测试连接"));
  assert.ok(testButton, "ServerDialog should expose candidate-service health testing");
  testButton.props.onClick();
  await flushSaveSettlement();
  root = harness.render();
  const form = findForm(root);
  assert.equal(submitButton(form).props.disabled, false, "a successful fresh health check should enable save");
  return { root, form };
}

function submit(form: ElementNode): void {
  form.props.onSubmit({ preventDefault() {} });
}

function assertCloseBlocked(harness: Harness, root: ElementNode): void {
  const modal = harness.renderModal(root);
  const dialog = elements(modal).find(element => element.type === "dialog");
  assert.ok(dialog, "ModalFrame should render its dialog");
  const closeButton = elements(dialog).find(element => element.type === "button" && element.props["aria-label"] === "关闭弹窗");
  assert.ok(closeButton, "ModalFrame should render its close control");
  assert.equal(closeButton.props.disabled, true, "the close control should be disabled while saving");
  closeButton.props.onClick();
  let prevented = false;
  dialog.props.onCancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, "Escape should be intercepted while saving");
  assert.equal(harness.closeCalls, 0, "close and Escape must not call onClose while saving");
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

async function flushSaveSettlement(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

test("fresh health success followed by same-tick double submit invokes onSave once", async () => {
  const saving = deferred<void>();
  let saveCalls = 0;
  let savedAddress = "";
  const harness = createHarness(async address => { saveCalls++; savedAddress = address; return saving.promise; });
  const { form } = await prepareHealthCheckedForm(harness);

  submit(form);
  submit(form);
  await Promise.resolve();

  assert.equal(saveCalls, 1);
  assert.equal(savedAddress, "https://new-service.example.test");
  const pendingRoot = harness.render();
  assert.equal(submitButton(findForm(pendingRoot)).props.disabled, true);
  assertCloseBlocked(harness, pendingRoot);
  saving.reject(new Error("synthetic save rejection"));
  await flushSaveSettlement();
});

test("a rejected save restores close and allows another save attempt", async () => {
  const attempts: Array<ReturnType<typeof deferred<void>>> = [];
  let saveCalls = 0;
  const harness = createHarness(() => {
    saveCalls++;
    const attempt = deferred<void>();
    attempts.push(attempt);
    return attempt.promise;
  });
  const { form } = await prepareHealthCheckedForm(harness);
  submit(form);
  assertCloseBlocked(harness, harness.render());
  await Promise.resolve();
  attempts[0]!.reject(new Error("synthetic save rejection"));
  await flushSaveSettlement();

  const recoveredRoot = harness.render();
  const recoveredForm = findForm(recoveredRoot);
  assert.equal(submitButton(recoveredForm).props.disabled, false);
  const modal = harness.renderModal(recoveredRoot);
  const dialog = elements(modal).find(element => element.type === "dialog")!;
  dialog.props.onCancel({ preventDefault() {} });
  assert.equal(harness.closeCalls, 1, "the dialog can close after save failure");
  submit(recoveredForm);
  await Promise.resolve();
  assert.equal(saveCalls, 2, "the dialog can retry after save failure");
  attempts[1]!.reject(new Error("synthetic retry cleanup"));
  await flushSaveSettlement();
});

test("a synchronous onSave throw restores the dialog and permits retry", async () => {
  let saveCalls = 0;
  const onSave = (() => {
    saveCalls++;
    if (saveCalls === 1) throw new Error("synthetic synchronous failure");
    return Promise.resolve();
  }) as (url: string) => Promise<void>;
  const harness = createHarness(onSave);
  const { form } = await prepareHealthCheckedForm(harness);

  assert.doesNotThrow(() => submit(form));
  await flushSaveSettlement();
  const recoveredRoot = harness.render();
  assert.equal(submitButton(findForm(recoveredRoot)).props.disabled, false);
  assert.equal(serviceField(recoveredRoot).props.error, "保存失败，请重试。");
  submit(findForm(recoveredRoot));
  await Promise.resolve();
  await flushSaveSettlement();
  assert.equal(saveCalls, 2);
});

test("successful save remains busy until navigation reloads", async () => {
  const harness = createHarness(async () => {});
  const { form } = await prepareHealthCheckedForm(harness);
  submit(form);
  await flushSaveSettlement();

  const savedRoot = harness.render();
  const savedForm = findForm(savedRoot);
  const save = submitButton(savedForm);
  assert.equal(save.props.disabled, true);
  assert.match(text(save), /正在保存/);
  assertCloseBlocked(harness, savedRoot);
});

test("a fresh health check of the current service can return without saving", async () => {
  let saveCalls = 0;
  const harness = createHarness(async () => { saveCalls++; });
  let root = harness.render();
  assert.equal(elements(root).some(element => element.type === "button" && text(element.props.children) === "使用当前服务并返回"), false,
    "the return action is unavailable before a successful health check");

  const testButton = elements(root).find(element => element.type === "button" && text(element.props.children).includes("测试连接"));
  assert.ok(testButton, "the current service can be tested");
  testButton.props.onClick();
  await flushSaveSettlement();

  root = harness.render();
  const returnButton = elements(root).find(element => element.type === "button" && text(element.props.children) === "使用当前服务并返回");
  assert.ok(returnButton, "a successful fresh test offers a direct return to the failed page");
  returnButton.props.onClick();

  assert.equal(harness.healthChecks, 1);
  assert.equal(harness.closeCalls, 1, "the return action closes the settings dialog once");
  assert.equal(saveCalls, 0, "the current service is not saved or switched");
  assert.equal(harness.healthSuccesses.length, 1, "a successful explicit health check reports its result once");
  assert.equal(harness.healthSuccesses[0]!.address, "https://old-service.example.test");
  assert.equal(harness.healthSuccesses[0]!.elapsedMs, 4);
  assert.ok(harness.healthSuccesses[0]!.checkedAt > 0);
  assert.equal(harness.healthResults.length, 1, "the generalized health-result callback receives the pass state");
  assert.equal(harness.healthResults[0]!.ok, true);
});

test("closing settings after a successful current-service test does not report a confirmed return", async () => {
  const harness = createHarness(async () => {});
  let root = harness.render();
  const testButton = elements(root).find(element => element.type === "button" && text(element.props.children).includes("测试连接"));
  assert.ok(testButton);
  testButton.props.onClick();
  await flushSaveSettlement();
  root = harness.render();

  const modal = harness.renderModal(root);
  const closeButton = elements(modal).find(element => element.type === "button" && element.props["aria-label"] === "关闭弹窗");
  assert.ok(closeButton);
  closeButton.props.onClick();

  assert.equal(harness.healthChecks, 1);
  assert.equal(harness.closeCalls, 1, "ordinary dialog dismissal still closes settings");
  assert.equal(harness.healthSuccesses.length, 1, "the successful health check remains available when the settings dialog closes");
});

test("a successful candidate-service health check reports only its tested address and timing", async () => {
  const harness = createHarness(async () => {});
  await prepareHealthCheckedForm(harness);

  assert.equal(harness.healthChecks, 1);
  assert.equal(harness.healthSuccesses.length, 1);
  assert.equal(harness.healthSuccesses[0]!.address, "https://new-service.example.test");
  assert.equal(harness.healthSuccesses[0]!.elapsedMs, 4);
  assert.ok(harness.healthSuccesses[0]!.checkedAt > 0);
});

test("an invite service candidate is prefilled but requires an explicit health test before saving", async () => {
  const saves: string[] = [];
  const candidateAddress = "https://invited-service.example.test";
  const harness = createHarness(async address => { saves.push(address); }, async () => 4, candidateAddress);
  const initialRoot = harness.render();

  assert.equal(serviceField(initialRoot).props.value, candidateAddress);
  assert.match(text(initialRoot), /仅为候选值/);
  assert.equal(submitButton(findForm(initialRoot)).props.disabled, true, "prefill alone cannot enable saving");
  assert.deepEqual(saves, [], "opening the dialog does not change the configured service");

  const testButton = elements(initialRoot).find(element => element.type === "button" && text(element.props.children).includes("测试连接"));
  assert.ok(testButton);
  testButton.props.onClick();
  await flushSaveSettlement();
  const testedRoot = harness.render();
  const form = findForm(testedRoot);
  assert.equal(submitButton(form).props.disabled, false, "a successful current candidate test enables the explicit save action");
  assert.deepEqual(saves, []);

  submit(form);
  await flushSaveSettlement();
  assert.deepEqual(saves, [candidateAddress], "only explicit form submission switches to the invitation service");
});

test("a failed health check reports a safe result state without forwarding raw errors", async () => {
  const harness = createHarness(async () => {}, async () => { throw new Error("private health response detail"); });
  const root = harness.render();
  const testButton = elements(root).find(element => element.type === "button" && text(element.props.children).includes("测试连接"));
  assert.ok(testButton);
  testButton.props.onClick();
  await flushSaveSettlement();

  assert.equal(harness.healthResults.length, 1);
  assert.deepEqual(harness.healthResults[0], {
    address: "https://old-service.example.test",
    ok: false,
    checkedAt: harness.healthResults[0]!.checkedAt,
  });
  assert.ok(Number.isFinite(harness.healthResults[0]!.checkedAt));
  assert.equal(JSON.stringify(harness.healthResults).includes("private health response detail"), false);
});
