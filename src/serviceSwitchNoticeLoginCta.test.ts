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
      const continuationFailureNoticeConstant = source.match(/const LOGIN_CONTINUATION_STORAGE_FAILURE_NOTICE = ("(?:[^"\\]|\\.)*");/);
      const reauthCancelledNoticeConstant = source.match(/const ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE = ("(?:[^"\\]|\\.)*");/);
      assert.ok(reauthCancelledNoticeConstant, "the app defines the one-time-code reauthentication cancellation notice");
      const deviceReauthCancelledNoticeConstant = source.match(/const DEVICE_REAUTH_CANCELLED_NOTICE = ("(?:[^"\\]|\\.)*");/);
      assert.ok(deviceReauthCancelledNoticeConstant, "the app defines the device reauthentication cancellation notice");
      assert.ok(continuationFailureNoticeConstant, "the app defines the login-continuation storage failure notice");
      const changeServerStart = source.indexOf("async function changeServer(");
      const continuationSaveStart = source.indexOf("let continuationSaveFailed = false;", changeServerStart);
      const reloadStart = source.indexOf("window.location.reload();", continuationSaveStart);
      assert.ok(changeServerStart >= 0 && continuationSaveStart > changeServerStart && reloadStart > continuationSaveStart, "the server-switch continuation save is ordered before reload");
      const continuationSaveBlock = source.slice(continuationSaveStart, reloadStart);
      assert.match(continuationSaveBlock, /if \(continuationSaveFailed\)/, "a failed login continuation save has an explicit recovery branch");
      const loginContinuationStart = continuationSaveBlock.indexOf("if (loginContinuation) {");
      assert.ok(loginContinuationStart >= 0, "the server switch saves the suspended login continuation before checking storage failure");
      const loginContinuationOpenBrace = continuationSaveBlock.indexOf("{", loginContinuationStart);
      const loginContinuationBlock = extractBalancedBlock(continuationSaveBlock, loginContinuationOpenBrace);
      const continuationAttempt = loginContinuationBlock.match(/continuationSaveFailed = !rememberLoginContinuation\(([^;]+)\);/);
      assert.ok(continuationAttempt, "the login recovery path derives its failure state from rememberLoginContinuation");
      const injectedContinuationAttempt = continuationAttempt[0].replace(", undefined,", ", getStorage,");
      assert.notEqual(injectedContinuationAttempt, continuationAttempt[0], "the test injects only the storage provider into the production continuation writer");
      const failureConditionStart = continuationSaveBlock.indexOf("if (continuationSaveFailed)");
      const failureOpenBrace = continuationSaveBlock.indexOf("{", failureConditionStart);
      const failureBranch = continuationSaveBlock.slice(failureConditionStart, failureOpenBrace) + extractBalancedBlock(continuationSaveBlock, failureOpenBrace);
      assert.match(failureBranch, /setSignaling\(new SignalingClient\(url\)\)/, "the selected service remains active when continuation storage prevents reload");
      assert.match(failureBranch, /setRestoreLoginAfterServerClose\(true\)/, "the failed switch preserves the original login route for the recovery action");
      assert.match(failureBranch, /setServerOpen\(false\)/, "the failure prompt becomes reachable without asking the user to dismiss service settings");
      assert.match(failureBranch, /return;/, "the failed switch stops before the reload path without turning recovery into a save error");

      const openLoginSettingsStart = source.indexOf("function openServiceSettingsFromLoginError(");
      const openLoginSettingsOpenBrace = source.indexOf("{", openLoginSettingsStart);
      const openLoginSettingsBody = extractBalancedBlock(source, openLoginSettingsOpenBrace).slice(1, -1);
      const closeSettingsStart = source.indexOf("function closeServerSettings()");
      const closeSettingsOpenBrace = source.indexOf("{", closeSettingsStart);
      const closeSettingsBody = extractBalancedBlock(source, closeSettingsOpenBrace).slice(1, -1);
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
        import { rememberLoginContinuation } from "./loginContinuation";
        const ONE_TIME_CODE_SERVICE_CHECK_NOTICE = ${noticeConstant[1]};
        export const serviceCheckNotice = ONE_TIME_CODE_SERVICE_CHECK_NOTICE;
        const GUEST_SERVICE_SWITCH_NOTICE = ${guestSettingsNoticeConstant[1]};
        export const guestSettingsNotice = GUEST_SERVICE_SWITCH_NOTICE;
        const LOGIN_CONTINUATION_STORAGE_FAILURE_NOTICE = ${continuationFailureNoticeConstant[1]};
        export const loginContinuationStorageFailureNotice = LOGIN_CONTINUATION_STORAGE_FAILURE_NOTICE;
        const ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE = ${reauthCancelledNoticeConstant[1]};
        const DEVICE_REAUTH_CANCELLED_NOTICE = ${deviceReauthCancelledNoticeConstant[1]};
        export function openLoginSettingsFromError({ loginTarget, authMode, draft, remember, setPendingAuthDialogDraft, setPendingLoginContinuation, setRestoreLoginAfterServerClose, setLoginTarget, setLoginError, setServerOpen }) {
          ${openLoginSettingsBody}
        }
        export function closeSettingsAndRestoreLogin({ restoreLoginAfterServerClose, pendingLoginContinuation, pendingAuthDialogDraft, clearLoginContinuation, clearGuestServiceContinuation, pendingGuestServiceContinuationReason, assistCodeServiceHealthResult = null, currentServiceAddress = "", setAssistCodeServiceHealthResult = () => {}, setPendingLoginContinuation, setPendingAuthDialogDraft, setRestoreLoginAfterServerClose, setServerOpen, setRestoredAuthDialogDraft, setAuthMode, setLoginError, setLoginTarget, setPendingDeviceReauthenticationSearch, setServiceSettingsCandidateAddress = () => {} }) {
          ${closeSettingsBody}
        }
        export function applyContinuationStorageFailure({ loginContinuation, url, getStorage, SignalingClient, setSignaling, setNotice, setServiceSwitchLoginPrompt, setRestoreLoginAfterServerClose, setServerOpen }) {
          let continuationSaveFailed = false;
          ${loginContinuationBlock.replace(continuationAttempt[0], injectedContinuationAttempt)}
          return (() => { ${failureBranch} return "reload"; })();
        }
        export function applyGuestContinuation(guestContinuation, setNotice, setServiceSwitchLoginPrompt) {
          ${continuationCondition}
        }
        export function openSignedInAssistServiceSettings(pendingGuestServiceContinuationReason, setServerOpen, openServiceSettings = () => { pendingGuestServiceContinuationReason.current = "guest_service_settings"; setServerOpen(true); }) {
          const openSettings = ${settingsExpression};
          openSettings();
        }
        export function resolveGuestContinuationReason(previousServiceAddress, url, pendingGuestContinuationReason) {
          ${switchReasonDeclaration}
          return guestContinuationReason;
        }
        export function renderNotice({ notice, serviceSwitchLoginPrompt, authLoaded = true, requestLogin, closeServerSettings = () => {}, setNotice = () => {}, setServiceSwitchLoginPrompt = () => {} }) {
          return ${noticeExpression};
        }
        export const authSuccessClearsPrompt = ${/setServiceSwitchLoginPrompt\(false\)/.test(handleAuthBody)};
      `;
    },
  }],
});
after(async () => { await server.close(); });

const { applyGuestContinuation, authSuccessClearsPrompt, openLoginSettingsFromError, closeSettingsAndRestoreLogin, applyContinuationStorageFailure, openSignedInAssistServiceSettings, resolveGuestContinuationReason, renderNotice, serviceCheckNotice, guestSettingsNotice, loginContinuationStorageFailureNotice } = await server.ssrLoadModule("/src/App.tsx") as {
  applyGuestContinuation: (continuation: { view?: string; reason: string | null }, setNotice: (notice: string) => void, setPrompt: (show: boolean) => void) => void;
  authSuccessClearsPrompt: boolean;
  openLoginSettingsFromError: (input: Record<string, any>) => void;
  closeSettingsAndRestoreLogin: (input: Record<string, any>) => void;
  applyContinuationStorageFailure: (input: Record<string, any>) => unknown;
  openSignedInAssistServiceSettings: (pendingReason: { current: string | null }, setServerOpen: (open: boolean) => void) => void;
  resolveGuestContinuationReason: (previousServiceAddress: string, url: string, pendingReason: string | null) => string | null;
  renderNotice: (props: Record<string, unknown>) => ElementNode | false | "";
  serviceCheckNotice: string;
  guestSettingsNotice: string;
  loginContinuationStorageFailureNotice: string;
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

test("continuation-storage failure exposes a manual route back to the original login form", () => {
  const transitions: Array<[string, unknown]> = [];
  const originalLoginTarget = { view: "Remote Assist", newAssistCode: true, oneTimeCodeReauthentication: true };
  const originalDraft = { login: "alice", username: "alice", email: "alice@example.test", registerStep: 0 as const };
  let pendingLoginContinuation: Record<string, unknown> | null = null;
  let pendingAuthDialogDraft: typeof originalDraft | null = null;
  let restoreLoginAfterServerClose = false;
  let loginTarget: typeof originalLoginTarget | null = originalLoginTarget;
  let authMode = "signin";
  let restoredAuthDialogDraft: typeof originalDraft | null = null;
  let notice = "";
  let serviceSwitchLoginPrompt = false;
  let serverOpen = true;
  let selectedService = "";
  const clears: string[] = [];
  const continuationWrites: Array<[string, string]> = [];

  openLoginSettingsFromError({
    loginTarget,
    authMode,
    draft: originalDraft,
    remember: true,
    setPendingAuthDialogDraft: value => { pendingAuthDialogDraft = value; },
    setPendingLoginContinuation: value => { pendingLoginContinuation = value; },
    setRestoreLoginAfterServerClose: value => { restoreLoginAfterServerClose = value; },
    setLoginTarget: value => { loginTarget = value; },
    setLoginError: value => { transitions.push(["loginError", value]); },
    setServerOpen: value => { serverOpen = value; },
  });
  assert.equal(serverOpen, true, "the original login form can open service settings after an auth error");
  assert.equal(loginTarget, null, "the dialog is suspended while service settings are open");
  assert.deepEqual(pendingLoginContinuation, {
    ...originalLoginTarget,
    mode: "signin",
    remember: true,
  });
  assert.deepEqual(pendingAuthDialogDraft, originalDraft, "the original non-secret login draft is held in memory");

  class SelectedServiceClient {
    constructor(private readonly url: string) { selectedService = url; }
    serviceURL() { return this.url; }
  }
  const switchResult = applyContinuationStorageFailure({
    loginContinuation: pendingLoginContinuation,
    url: "https://selected.example.test",
    getStorage: () => ({
      getItem: () => null,
      setItem: (key: string, value: string) => {
        continuationWrites.push([key, value]);
        throw new Error("session_storage_unavailable");
      },
      removeItem: () => undefined,
    }),
    SignalingClient: SelectedServiceClient,
    setSignaling: client => { transitions.push(["signaling", client.serviceURL()]); },
    setNotice: value => { notice = value; },
    setServiceSwitchLoginPrompt: value => { serviceSwitchLoginPrompt = value; },
    setRestoreLoginAfterServerClose: value => { restoreLoginAfterServerClose = value; },
    setServerOpen: value => { serverOpen = value; },
  });
  assert.equal(switchResult, undefined, "a continuation-storage failure stops the reload without surfacing a second settings error");
  assert.deepEqual(continuationWrites, [["remoteassist.loginContinuation", JSON.stringify({
    view: "Remote Assist",
    serviceAddress: "https://selected.example.test",
    mode: "signin",
    remember: true,
    newAssistCode: true,
    oneTimeCodeReauthentication: true,
  })]], "the production continuation writer attempts to persist the original login route and receives the storage failure");
  assert.equal(selectedService, "https://selected.example.test", "the live signaling client follows the address the user selected");
  assert.equal(serverOpen, false, "the failure notice appears after the settings dialog is closed by the app");
  assert.equal(restoreLoginAfterServerClose, true);
  assert.equal(notice, loginContinuationStorageFailureNotice);
  assert.equal(serviceSwitchLoginPrompt, true);

  const loginSubmissions: string[] = [];
  let connections = 0;
  let codeSubmissions = 0;
  const tree = renderNotice({
    notice,
    serviceSwitchLoginPrompt,
    closeServerSettings: () => closeSettingsAndRestoreLogin({
      restoreLoginAfterServerClose,
      pendingLoginContinuation,
      pendingAuthDialogDraft,
      clearLoginContinuation: () => clears.push("login"),
      clearGuestServiceContinuation: () => clears.push("guest"),
      pendingGuestServiceContinuationReason: { current: null },
      setAssistCodeServiceHealthResult() {},
      setPendingLoginContinuation: value => { pendingLoginContinuation = value; },
      setPendingAuthDialogDraft: value => { pendingAuthDialogDraft = value; },
      setRestoreLoginAfterServerClose: value => { restoreLoginAfterServerClose = value; },
      setServerOpen: value => { serverOpen = value; },
      setRestoredAuthDialogDraft: value => { restoredAuthDialogDraft = value; },
      setAuthMode: value => { authMode = value; },
      setLoginError: value => { transitions.push(["loginError", value]); },
      setLoginTarget: value => { loginTarget = value; },
      setPendingDeviceReauthenticationSearch: value => { transitions.push(["reauthSearch", value]); },
    }),
    requestLogin: (...args: unknown[]) => { loginSubmissions.push(args.join(":")); },
    connect: () => { connections++; },
    submitCode: () => { codeSubmissions++; },
  });
  const continueLogin = button(tree, "继续登录");
  assert.ok(continueLogin, "the failure notice exposes the manual recovery CTA");
  clickButton(continueLogin);

  assert.equal(serverOpen, false);
  assert.equal(authMode, "signin", "the original login mode is restored");
  assert.deepEqual(loginTarget, {
    view: "Remote Assist",
    remember: true,
    newAssistCode: true,
    oneTimeCodeReauthentication: true,
  }, "the original destination, remember choice, and new-code reauthentication intent are restored");
  assert.deepEqual(restoredAuthDialogDraft, originalDraft, "the original login draft is restored");
  assert.equal(restoreLoginAfterServerClose, false);
  assert.equal(pendingLoginContinuation, null);
  assert.equal(pendingAuthDialogDraft, null);
  assert.deepEqual(clears, ["login", "guest"]);
  assert.deepEqual(loginSubmissions, [], "showing the login entry does not submit credentials");
  assert.equal(connections, 0, "the recovery CTA does not connect");
  assert.equal(codeSubmissions, 0, "the recovery CTA does not submit a code");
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

test("closing service settings restores the device reauthentication cancellation intent", () => {
  let loginTarget: Record<string, unknown> | null = null;
  closeSettingsAndRestoreLogin({
    restoreLoginAfterServerClose: true,
    pendingLoginContinuation: {
      view: "My Devices",
      mode: "signin",
      deviceReauthentication: true,
    },
    pendingAuthDialogDraft: null,
    clearLoginContinuation() {},
    clearGuestServiceContinuation() {},
    pendingGuestServiceContinuationReason: { current: null },
    setAssistCodeServiceHealthResult() {},
    setPendingLoginContinuation() {},
    setPendingAuthDialogDraft() {},
    setRestoreLoginAfterServerClose() {},
    setServerOpen() {},
    setRestoredAuthDialogDraft() {},
    setAuthMode() {},
    setLoginError() {},
    setPendingDeviceReauthenticationSearch() {},
    setLoginTarget: value => { loginTarget = value; },
  });

  assert.deepEqual(loginTarget, {
    view: "My Devices",
    remember: undefined,
    newAssistCode: undefined,
    oneTimeCodeReauthentication: undefined,
    deviceReauthentication: true,
  });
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
