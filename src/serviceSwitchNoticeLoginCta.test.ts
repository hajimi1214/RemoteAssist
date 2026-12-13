import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any>; key?: unknown };

function extractBalancedBlock(source: string, openBrace: number): string {
  let depth = 0;
  for (let index = openBrace; index < source.length; index++) {
    if (source[index] === "{") depth++;
    if (source[index] === "}") {
      depth--;
      if (depth === 0) return source.slice(openBrace, index + 1);
    }
  }
  throw new Error("Could not find the end of the guest continuation condition");
}

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "service-switch-notice-login-cta-test-seam",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith("react/jsx")) return `\0service-switch-test:${source}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0service-switch-test:react/jsx")) return null;
      return `const element = (type, props, key) => ({ type, props: props ?? {}, key });
        export const Fragment = Symbol.for("service-switch-test.fragment");
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
    },
    async transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;

      const noticeConstant = source.match(/const ONE_TIME_CODE_SERVICE_CHECK_NOTICE = ("(?:[^"\\]|\\.)*");/);
      assert.ok(noticeConstant, "the app defines the one-time-code service-check notice");
      const guestSettingsNoticeConstant = source.match(/const GUEST_SERVICE_SWITCH_NOTICE = ("(?:[^"\\]|\\.)*");/);
      assert.ok(guestSettingsNoticeConstant, "the app defines the guest service-settings notice");
      const noticeStart = source.indexOf("{notice && <div className=\"notice-banner\"");
      assert.ok(noticeStart >= 0, "the app renders its actual notice banner");
      const noticeEndMarker = "</div>}";
      const noticeEnd = source.indexOf(noticeEndMarker, noticeStart);
      assert.ok(noticeEnd > noticeStart, "the notice banner JSX is complete");
      const noticeExpression = source.slice(noticeStart + 1, noticeEnd + noticeEndMarker.length - 1);

      const continuationConditionStart = source.indexOf('if (guestContinuation.reason === "one_time_code_service_check")');
      assert.ok(continuationConditionStart >= 0, "the app gates the prompt on the one-time-code service-check reason");
      const continuationOpenBrace = source.indexOf("{", continuationConditionStart);
      const oneTimeCodeBlock = extractBalancedBlock(source, continuationOpenBrace);
      const guestSettingsConditionStart = source.indexOf('else if (guestContinuation.view === "Remote Assist" && guestContinuation.reason === "guest_service_settings")', continuationConditionStart);
      assert.ok(guestSettingsConditionStart > continuationConditionStart, "the app handles guest service-settings continuation");
      const guestSettingsOpenBrace = source.indexOf("{", guestSettingsConditionStart);
      const guestSettingsBlock = extractBalancedBlock(source, guestSettingsOpenBrace);
      const continuationCondition = source.slice(continuationConditionStart, guestSettingsOpenBrace + guestSettingsBlock.length);
      const signedInRemoteAssistStart = source.indexOf('{view === "Remote Assist" && signedIn && auth && device && !targetDevice && !assistCode && <RemoteAssistWorkspace');
      assert.ok(signedInRemoteAssistStart >= 0, "the app renders the signed-in Remote Assist workspace");
      const settingsAttributeStart = source.indexOf("onOpenServiceSettings=", signedInRemoteAssistStart);
      assert.ok(settingsAttributeStart >= 0, "the signed-in Remote Assist workspace has a service-settings action");
      const settingsExpressionStart = source.indexOf("{", settingsAttributeStart);
      const settingsExpression = extractBalancedBlock(source, settingsExpressionStart).slice(1, -1);
      const switchReasonStart = source.indexOf('const guestContinuationReason = pendingGuestContinuationReason === "guest_service_settings"', source.indexOf("async function changeServer("));
      assert.ok(switchReasonStart >= 0, "the app filters same-address settings closes from switch guidance");
      const switchReasonEnd = source.indexOf(";", switchReasonStart) + 1;
      const switchReasonDeclaration = source.slice(switchReasonStart, switchReasonEnd);
      const handleAuthStart = source.indexOf("async function handleAuth(");
      const handleAuthEnd = source.indexOf("\n  async function ", handleAuthStart + 1);
      assert.ok(handleAuthStart >= 0 && handleAuthEnd > handleAuthStart, "the app has a bounded authentication success handler");
      const handleAuthBody = source.slice(handleAuthStart, handleAuthEnd);

      return `import { jsx, jsxs, Fragment } from "react/jsx-runtime";
        const ONE_TIME_CODE_SERVICE_CHECK_NOTICE = ${noticeConstant[1]};
        export const serviceCheckNotice = ONE_TIME_CODE_SERVICE_CHECK_NOTICE;
        const GUEST_SERVICE_SWITCH_NOTICE = ${guestSettingsNoticeConstant[1]};
        export const guestSettingsNotice = GUEST_SERVICE_SWITCH_NOTICE;
        export function applyGuestContinuation(guestContinuation, setNotice, setServiceSwitchLoginPrompt) {
          ${continuationCondition}
        }
        export function openSignedInAssistServiceSettings(pendingGuestServiceContinuationReason, setServerOpen) {
          const openSettings = ${settingsExpression};
          openSettings();
        }
        export function resolveGuestContinuationReason(previousServiceAddress, url, pendingGuestContinuationReason) {
          ${switchReasonDeclaration}
          return guestContinuationReason;
        }
        export function renderNotice({ notice, serviceSwitchLoginPrompt, authLoaded = true, requestLogin, setNotice, setServiceSwitchLoginPrompt }) {
          return ${noticeExpression};
        }
        export const authSuccessClearsPrompt = ${/setServiceSwitchLoginPrompt\(false\)/.test(handleAuthBody)};
      `;
    },
  }],
});
after(async () => { await server.close(); });

const { applyGuestContinuation, authSuccessClearsPrompt, openSignedInAssistServiceSettings, resolveGuestContinuationReason, renderNotice, serviceCheckNotice, guestSettingsNotice } = await server.ssrLoadModule("/src/App.tsx") as {
  applyGuestContinuation: (continuation: { view?: string; reason: string | null }, setNotice: (notice: string) => void, setPrompt: (show: boolean) => void) => void;
  authSuccessClearsPrompt: boolean;
  openSignedInAssistServiceSettings: (pendingReason: { current: string | null }, setServerOpen: (open: boolean) => void) => void;
  resolveGuestContinuationReason: (previousServiceAddress: string, url: string, pendingReason: string | null) => string | null;
  renderNotice: (props: Record<string, unknown>) => ElementNode | false | "";
  serviceCheckNotice: string;
  guestSettingsNotice: string;
};

function elements(node: unknown): ElementNode[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ElementNode;
  return [element, ...elements(element.props.children)];
}

function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return node && typeof node === "object" && "props" in node
    ? text((node as ElementNode).props.children)
    : "";
}

function button(tree: unknown, label: string): ElementNode | undefined {
  return elements(tree).find(element => element.type === "button" && text(element.props.children) === label);
}

function clickButton(element: ElementNode | undefined): void {
  if (!element?.props.disabled) element?.props.onClick?.();
}

test("only the one-time-code service-check notice exposes the current-service login action", () => {
  let notice = "";
  let prompt = false;
  applyGuestContinuation({ reason: "ordinary" }, value => { notice = value; }, value => { prompt = value; });
  assert.equal(prompt, false, "ordinary guest continuations do not enable the login CTA");
  const ordinaryTree = renderNotice({ notice: "An ordinary notice", serviceSwitchLoginPrompt: prompt });
  assert.equal(button(ordinaryTree, "登录当前服务"), undefined);
  const stalePromptTree = renderNotice({ notice: "An ordinary notice", serviceSwitchLoginPrompt: true });
  assert.equal(button(stalePromptTree, "登录当前服务"), undefined, "an unrelated notice cannot inherit the login CTA");

  applyGuestContinuation({ reason: "one_time_code_service_check" }, value => { notice = value; }, value => { prompt = value; });
  assert.equal(notice, serviceCheckNotice);
  assert.equal(prompt, true);
  const serviceSwitchTree = renderNotice({ notice, serviceSwitchLoginPrompt: prompt });
  assert.ok(button(serviceSwitchTree, "登录当前服务"));
});

test("a successful guest service-settings switch shows the same-page login action", () => {
  let notice = "";
  let prompt = false;
  applyGuestContinuation({ view: "Remote Assist", reason: "guest_service_settings" }, value => { notice = value; }, value => { prompt = value; });
  assert.equal(notice, guestSettingsNotice);
  assert.equal(prompt, true);
  assert.match(notice, /请登录当前服务/);
  assert.match(notice, /尚未验证远程桌面连接/);
  const tree = renderNotice({ notice, serviceSwitchLoginPrompt: prompt });
  assert.ok(button(tree, "登录当前服务"));
});

test("signed-in Remote Assist service settings continues with guest login guidance after a service switch", () => {
  const pendingReason = { current: null as string | null };
  let settingsOpened = false;
  openSignedInAssistServiceSettings(pendingReason, value => { settingsOpened = value; });
  assert.equal(settingsOpened, true, "the existing settings dialog still opens");
  assert.equal(pendingReason.current, "guest_service_settings", "the signed-in assist path records the intended continuation");

  const reason = resolveGuestContinuationReason("https://old.example.test", "https://new.example.test", pendingReason.current);
  assert.equal(reason, "guest_service_settings", "changing services keeps the guest guidance reason");
  let notice = "";
  let prompt = false;
  applyGuestContinuation({ view: "Remote Assist", reason }, value => { notice = value; }, value => { prompt = value; });
  assert.equal(notice, guestSettingsNotice);
  assert.equal(prompt, true);

  const calls: string[] = [];
  let connections = 0;
  let codeSubmissions = 0;
  const login = button(renderNotice({
    notice,
    serviceSwitchLoginPrompt: prompt,
    requestLogin: (target: string, newAssistCode: boolean) => { calls.push(`${target}:${newAssistCode}`); },
    connect: () => { connections++; },
    submitCode: () => { codeSubmissions++; },
  }), "登录当前服务");
  assert.ok(login, "the returned Remote Assist page exposes the current-service login action");
  login.props.onClick();
  assert.deepEqual(calls, ["Remote Assist:false"], "the action asks for Remote Assist login only");
  assert.equal(connections, 0, "service recovery does not start a remote connection");
  assert.equal(codeSubmissions, 0, "service recovery does not submit an old assist code");
});

test("closing unchanged signed-in Remote Assist service settings does not show switch guidance", () => {
  const pendingReason = { current: null as string | null };
  openSignedInAssistServiceSettings(pendingReason, () => {});
  const reason = resolveGuestContinuationReason("https://same.example.test", "https://same.example.test", pendingReason.current);
  assert.equal(reason, null, "only a changed service address receives guest switch guidance");

  let notice = "";
  let prompt = false;
  applyGuestContinuation({ view: "Remote Assist", reason }, value => { notice = value; }, value => { prompt = value; });
  assert.equal(notice, "");
  assert.equal(prompt, false);
  assert.equal(button(renderNotice({ notice, serviceSwitchLoginPrompt: prompt }), "登录当前服务"), undefined);
});

test("the current-service action targets Remote Assist login without connecting or submitting a code", () => {
  const calls: string[] = [];
  let connections = 0;
  let codeSubmissions = 0;
  const tree = renderNotice({
    notice: serviceCheckNotice,
    serviceSwitchLoginPrompt: true,
    requestLogin: (target: string, newAssistCode: boolean) => { calls.push(`login:${target}:${newAssistCode}`); },
    connect: () => { connections++; },
    submitCode: () => { codeSubmissions++; },
  });
  const login = button(tree, "登录当前服务");
  assert.ok(login, "the service-check notice shows the login action");
  login.props.onClick();

  assert.deepEqual(calls, ["login:Remote Assist:true"]);
  assert.equal(connections, 0);
  assert.equal(codeSubmissions, 0);
});

test("guest service-switch login action does not connect or submit a code", () => {
  const calls: string[] = [];
  let connections = 0;
  let codeSubmissions = 0;
  const tree = renderNotice({
    notice: guestSettingsNotice,
    serviceSwitchLoginPrompt: true,
    requestLogin: (target: string, newAssistCode: boolean) => { calls.push(`login:${target}:${newAssistCode}`); },
    connect: () => { connections++; },
    submitCode: () => { codeSubmissions++; },
  });
  const login = button(tree, "登录当前服务");
  assert.ok(login, "the guest settings notice shows the login action");
  login.props.onClick();

  assert.deepEqual(calls, ["login:Remote Assist:false"]);
  assert.equal(connections, 0);
  assert.equal(codeSubmissions, 0);
});

test("service-switch login stays unavailable while local authentication is restoring", () => {
  const calls: string[] = [];
  const tree = renderNotice({
    notice: guestSettingsNotice,
    serviceSwitchLoginPrompt: true,
    authLoaded: false,
    requestLogin: (target: string) => { calls.push(target); },
  });
  const login = button(tree, "正在恢复登录…");

  assert.ok(login, "the CTA explains that local authentication is still restoring");
  assert.equal(login.props.disabled, true, "the CTA cannot replace the service-switch guidance during restoration");
  clickButton(login);
  assert.deepEqual(calls, [], "a disabled CTA cannot start a login request");
});

test("closing the notice clears its login prompt and successful login also resets the prompt", () => {
  const changes: unknown[] = [];
  const tree = renderNotice({
    notice: serviceCheckNotice,
    serviceSwitchLoginPrompt: true,
    setNotice: (value: string) => changes.push(["notice", value]),
    setServiceSwitchLoginPrompt: (value: boolean) => changes.push(["prompt", value]),
  });
  const close = button(tree, "关闭提示");
  assert.ok(close);
  close.props.onClick();
  assert.deepEqual(changes, [["notice", ""], ["prompt", false]]);
  assert.equal(authSuccessClearsPrompt, true, "authentication success resets the service-switch prompt");
});
