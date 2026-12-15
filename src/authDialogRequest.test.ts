import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type Harness = ReturnType<typeof createHarness>;
const bridgeKey = Symbol.for("remoteassist.authDialogRequest.test");
const bridge: { current?: Harness } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const stubs = new Map<string, string>([
  ["react", `const current = () => globalThis[Symbol.for("remoteassist.authDialogRequest.test")].current;
    export const useRef = value => current().useRef(value);
    export const useState = value => current().useState(value);
    export const useEffect = effect => current().useEffect(effect);`],
  ["react/jsx-runtime", `const element = (type, props, key) => ({ type, props: props ?? {}, key });
    export const Fragment = Symbol.for("auth-dialog-test.fragment");
    export const jsx = element;
    export const jsxs = element;
    export const jsxDEV = element;`],
  ["react/jsx-dev-runtime", `const element = (type, props, key) => ({ type, props: props ?? {}, key });
    export const Fragment = Symbol.for("auth-dialog-test.fragment");
    export const jsxDEV = element;`],
  ["./platform", "export const secureCredentialStorage = true;"],
  ["./ui", "export const BrandMark = () => null; export const ButtonSpinner = () => null; export const Icon = () => null; export const StatusMessage = () => null;"],
  ["./workspaceChrome", "export const ModalFrame = () => null;"],
  ["./authErrorMessage", `export const authDialogErrorMessage = (_mode, error) => String(error?.message ?? error);
    export const authErrorSuggestsServiceSettings = () => false;`],
  ["./forms", "export const FloatingField = props => ({ type: 'input', props }); export const PasswordStrength = () => null; export const PasswordVisibility = () => null;"],
  ["./formRules", "export const validateAuth = () => ({}); export const validateAuthField = () => null;"],
  ["./authServiceTarget", `export const getAuthServiceTarget = () => ({ origin: "https://unused.invalid", label: "测试服务" });`],
]);

const server = await createServer({
  configFile: false,
  appType: "custom",
  plugins: [{
    name: "auth-dialog-test-stubs",
    enforce: "pre",
    resolveId(source, importer) {
      if (stubs.has(source) && (source.startsWith("react") || importer?.endsWith("/src/AuthDialog.tsx"))) {
        return `\0auth-dialog-test:${source}`;
      }
      return null;
    },
    load(id) {
      if (!id.startsWith("\0auth-dialog-test:")) return null;
      return stubs.get(id.slice("\0auth-dialog-test:".length)) ?? null;
    },
  }],
  server: { middlewareMode: true, hmr: false, watch: null },
  ssr: { noExternal: true },
  logLevel: "error",
});
after(async () => { await server.close(); });
const { AuthDialog } = await server.ssrLoadModule("/src/AuthDialog.tsx") as {
  AuthDialog: (props: Record<string, unknown>) => ElementNode;
};

type ElementNode = { type: unknown; props: Record<string, any>; key?: unknown };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function createHarness(initialDraft: Record<string, unknown> | null = null, initialRemember?: boolean) {
  const slots: { value?: unknown; current?: unknown }[] = [];
  let cursor = 0;
  let error = "";
  const errorCalls: string[] = [];
  const requests: { signal: AbortSignal; response: Deferred<Record<string, unknown>> }[] = [];
  const logouts: string[] = [];
  const authResults: Record<string, unknown>[] = [];
  const serviceSettingsDrafts: Record<string, unknown>[] = [];
  const persistence = deferred<void>();
  const authStarted = deferred<void>();

  const props = {
    mode: "signin" as const,
    initialDraft,
    initialRemember,
    purpose: "合成登录测试",
    signaling: {
      login: (_login: string, _password: string, signal: AbortSignal) => {
        const response = deferred<Record<string, unknown>>();
        requests.push({ signal, response });
        return response.promise;
      },
      logout: async (refreshToken: string) => { logouts.push(refreshToken); },
    },
    onError(message: string) { error = message; errorCalls.push(message); },
    onMode() {},
    onAuth: async (result: Record<string, unknown>) => {
      authResults.push(result);
      authStarted.resolve();
      await persistence.promise;
    },
    onClose() {},
    onOpenServiceSettings(draft: Record<string, unknown>, remember: boolean) { serviceSettingsDrafts.push({ draft, remember }); },
  };

  const harness = {
    requests,
    logouts,
    authResults,
    serviceSettingsDrafts,
    errorCalls,
    authStarted,
    persistence,
    get error() { return error; },
    setError(message: string) { error = message; },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? (value as () => unknown)() : value };
      return [slots[index].value, (next: unknown) => {
        slots[index].value = typeof next === "function" ? (next as (previous: unknown) => unknown)(slots[index].value) : next;
      }];
    },
    useEffect(_effect: () => void | (() => void)) { cursor++; },
    render() {
      cursor = 0;
      bridge.current = harness;
      return AuthDialog({ ...props, error });
    },
    enterCredentials() {
      const tree = this.render();
      for (const field of elements(tree).filter(element => ["login", "password"].includes(String(element.props.name)))) {
        const value = field.props.name === "login" ? "invalid-fixture-user" : "invalid";
        field.props.onChange({ target: { value } });
      }
      return this.render();
    },
  };
  return harness;
}

function elements(tree: unknown): ElementNode[] {
  const found: ElementNode[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== "object" || !("type" in value) || !("props" in value)) return;
    const element = value as ElementNode;
    found.push(element);
    visit(element.props.children);
  };
  visit(tree);
  return found;
}

function textContent(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(textContent).join("");
  if (value && typeof value === "object" && "props" in value) return textContent((value as ElementNode).props.children);
  return "";
}

function findForm(tree: ElementNode): ElementNode {
  const form = elements(tree).find(element => element.type === "form");
  assert.ok(form, "AuthDialog should render its form");
  return form;
}

function findCancelButton(tree: ElementNode): ElementNode | undefined {
  return elements(tree).find(element => element.type === "button" && textContent(element.props.children).includes("取消请求"));
}

function submit(tree: ElementNode) {
  findForm(tree).props.onSubmit({ preventDefault() {} });
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function authResult(refreshToken: string) {
  return {
    user: { id: "invalid", username: "invalid", email: "invalid@example.invalid", role: "user" },
    accessToken: "invalid",
    refreshToken,
    expiresAt: "invalid",
  };
}

test("a late login success after cancel is cleaned up without disturbing the retry", async () => {
  const harness = createHarness();
  submit(harness.enterCredentials());
  const cancelled = harness.requests[0]!;
  const cancel = findCancelButton(harness.render());
  assert.ok(cancel, "network request should offer cancellation");
  cancel.props.onClick();
  assert.equal(cancelled.signal.aborted, true);

  submit(harness.enterCredentials());
  assert.equal(harness.requests.length, 2);
  harness.setError("重试中的提示");
  cancelled.response.resolve(authResult("invalid-late-refresh"));
  await flush();

  const current = harness.render();
  assert.deepEqual(harness.logouts, ["invalid-late-refresh"]);
  assert.equal(harness.authResults.length, 0);
  assert.equal(findForm(current).props["aria-busy"], true);
  assert.ok(findCancelButton(current), "the newer request should remain cancellable");
  assert.equal(harness.error, "重试中的提示");
});

test("a late login failure after cancel cannot replace the retry hint or busy state", async () => {
  const harness = createHarness();
  submit(harness.enterCredentials());
  const cancelled = harness.requests[0]!;
  findCancelButton(harness.render())!.props.onClick();
  submit(harness.enterCredentials());
  harness.setError("重试中的提示");
  cancelled.response.reject(new Error("late-invalid-failure"));
  await flush();

  const current = harness.render();
  assert.equal(harness.error, "重试中的提示");
  assert.equal(findForm(current).props["aria-busy"], true);
  assert.ok(findCancelButton(current), "the newer request should remain cancellable");
  assert.equal(harness.authResults.length, 0);
});

test("the request cannot be cancelled after credential persistence starts", async () => {
  const harness = createHarness();
  submit(harness.enterCredentials());
  const request = harness.requests[0]!;
  const pending = harness.render();
  assert.equal(pending.props.closeDisabled, true, "dialog close should be disabled while credentials are submitted");
  const staleCancel = findCancelButton(pending)!;
  request.response.resolve(authResult("invalid-current-refresh"));
  await harness.authStarted.promise;

  const persisting = harness.render();
  assert.equal(findForm(persisting).props["aria-busy"], true);
  assert.equal(persisting.props.closeDisabled, true, "dialog close should stay disabled while credentials are saved");
  assert.equal(findCancelButton(persisting), undefined);
  assert.ok(elements(persisting).some(element => textContent(element.props.children).includes("正在保存登录")));
  staleCancel.props.onClick();
  assert.equal(request.signal.aborted, false);
  assert.equal(harness.authResults.length, 1);

  harness.persistence.resolve();
  await flush();
  assert.equal(findForm(harness.render()).props["aria-busy"], false);
});

test("returning from service settings preserves the login name but clears password and remember choice", () => {
  const original = createHarness();
  let tree = original.render();
  const login = elements(tree).find(element => element.props.name === "login");
  const password = elements(tree).find(element => element.props.name === "password");
  const remember = elements(tree).find(element => element.type === "input" && element.props.type === "checkbox");
  assert.ok(login && password && remember, "sign-in fields and remember choice are rendered");
  login.props.onChange({ target: { value: "operator@example.test" } });
  password.props.onChange({ target: { value: "synthetic-password" } });
  remember.props.onChange({ target: { checked: false } });
  tree = original.render();
  const settingsButton = elements(tree).find(element => element.type === "button" && textContent(element.props.children) === "修改服务地址");
  assert.ok(settingsButton, "the user can open service settings from sign-in");
  settingsButton.props.onClick();

  assert.equal(original.serviceSettingsDrafts.length, 1);
  const { draft, remember: rememberChoice } = original.serviceSettingsDrafts[0] as {
    draft: Record<string, unknown>; remember: boolean;
  };
  assert.deepEqual(draft, { login: "operator@example.test", username: "", email: "", registerStep: 0 });
  assert.equal(rememberChoice, false, "the explicit remember choice travels separately from the safe draft");
  assert.equal("password" in draft, false);
  assert.equal("confirm" in draft, false);

  const resumed = createHarness(draft, rememberChoice);
  tree = resumed.render();
  const resumedFields = elements(tree);
  assert.equal(resumedFields.find(element => element.props.name === "login")?.props.value, "operator@example.test");
  assert.equal(resumedFields.find(element => element.props.name === "password")?.props.value, "");
  assert.equal(resumedFields.find(element => element.type === "input" && element.props.type === "checkbox")?.props.checked, false);
  assert.equal(resumed.requests.length, 0, "returning from service settings does not log in automatically");
  assert.equal(resumed.authResults.length, 0);
});
