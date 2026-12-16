import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

function extractBlock(text: string, open: number): string {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth++;
    if (text[index] === "}" && --depth === 0) return text.slice(open, index + 1);
  }
  throw new Error("Could not find the end of the App block");
}

function functionSource(signature: string, nextSignature: string): string {
  const start = source.indexOf(signature);
  const end = source.indexOf(nextSignature, start + signature.length);
  assert.ok(start >= 0 && end > start, `find App function ${signature}`);
  return source.slice(start, end).trim();
}

const reauthenticateSource = functionSource(
  "async function reauthenticateAfterDeviceRejection(oneTimeCodeSession = false)",
  "function openServiceSettingsFromLoginError(",
);
const handleAuthSource = functionSource(
  "async function handleAuth(result: AuthResult, remember: boolean)",
  "async function signOut(",
).replace("async function handleAuth(result: AuthResult, remember: boolean)", "async function handleAuth(result, remember)");

function reauthenticateHandler(options: {
  auth: { user: { id: string } } | null;
  targetDevice: { userId: string; note: string; deviceName: string } | null;
  serviceAddress: string;
  events: unknown[][];
  currentIntent: () => unknown;
  clearPersistedAuthFails?: boolean;
}) {
  const handler = new Function(
    "reauthenticateDeviceConnection", "signOut", "requestLogin", "auth", "targetDevice", "currentServiceAddress", "setPendingDeviceReauthenticationSearch",
    `${reauthenticateSource}; return reauthenticateAfterDeviceRejection;`,
  )(
    async (clearPersistedAuth: () => Promise<void>, openLogin: () => void) => {
      options.events.push(["clearCredentials"]);
      try { await clearPersistedAuth(); } catch { return false; }
      openLogin();
      return true;
    },
    async (...args: unknown[]) => {
      options.events.push(["signOut", ...args]);
      if (options.clearPersistedAuthFails) throw new Error("synthetic credential store failure");
    },
    (...args: unknown[]) => options.events.push(["requestLogin", ...args]),
    options.auth,
    options.targetDevice,
    options.serviceAddress,
    (value: unknown) => { options.events.push(["pendingIntent", value]); },
  ) as () => Promise<boolean>;
  return handler;
}

function authHandler(options: {
  authResultUserId: string;
  serviceAddress: string;
  intent: { userId: string; serviceAddress: string; query: string } | null;
}) {
  const calls: unknown[][] = [];
  const current = { intent: options.intent, search: undefined as string | undefined };
  const setter = (name: string) => (value: unknown) => calls.push([name, value]);
  const handler = new Function(
    "loginTarget", "setTargetDevice", "setAssistCode", "pendingDeviceReauthenticationSearch", "currentServiceAddress",
    "setPendingDeviceSearch", "setPendingDeviceReauthenticationSearch", "setPendingAuthDialogDraft", "setRestoredAuthDialogDraft",
    "setServiceSwitchLoginPrompt", "setPromptForNewAssistCode", "setDevice", "setDevices", "setDevicePreparationError",
    "setDeviceRefreshError", "setServiceStatus", "setLoginTarget", "setLoginError", "setUser", "setError", "setNotice",
    "authSuccessNotice", "setView", "setAuth",
    `${handleAuthSource}; return handleAuth;`,
  )(
    { view: "My Devices" }, setter("targetDevice"), setter("assistCode"), options.intent, options.serviceAddress,
    (value: unknown) => { current.search = value as string | undefined; calls.push(["pendingSearch", value]); },
    (value: unknown) => { current.intent = value as typeof options.intent; calls.push(["pendingIntent", value]); },
    setter("pendingAuthDraft"), setter("restoredAuthDraft"), setter("serviceSwitchLoginPrompt"), setter("newAssistCodePrompt"),
    setter("device"), setter("devices"), setter("devicePreparationError"), setter("deviceRefreshError"), setter("serviceStatus"),
    setter("loginTarget"), setter("loginError"), setter("user"), setter("error"), setter("notice"),
    () => "Signed in", (value: unknown) => calls.push(["view", value]),
    async (result: { user: { id: string } }) => { calls.push(["persistAuth", result.user.id]); return true; },
  ) as (result: { user: { id: string } }, remember: boolean) => Promise<void>;
  return { handler, calls, current };
}

test("direct-device reauthentication carries a trimmed target bound to the current account and service", async () => {
  const events: unknown[][] = [];
  const intentUpdates: unknown[] = [];
  const handler = reauthenticateHandler({
    auth: { user: { id: "user-a" } },
    targetDevice: { userId: "user-a", note: "  Workstation note  ", deviceName: "Spare PC" },
    serviceAddress: "https://assist-a.example.test",
    events,
    currentIntent: () => null,
  });

  assert.equal(await handler(), true);
  const intent = events.find(([name]) => name === "pendingIntent")?.[1];
  intentUpdates.push(intent);
  assert.deepEqual(intentUpdates, [{ userId: "user-a", serviceAddress: "https://assist-a.example.test", query: "Workstation note" }]);
  assert.deepEqual(events.slice(1), [
    ["clearCredentials"],
    ["signOut", true, true],
    ["requestLogin", "My Devices", false, false, true],
  ]);
});

test("reauthentication falls back from a blank note to device name and rejects another account's target", async () => {
  for (const [authId, targetUserId, expected] of [
    ["user-a", "user-a", { userId: "user-a", serviceAddress: "https://assist-a.example.test", query: "Workstation" }],
    ["user-a", "user-b", null],
  ] as const) {
    const events: unknown[][] = [];
    const handler = reauthenticateHandler({
      auth: { user: { id: authId } },
      targetDevice: { userId: targetUserId, note: "   ", deviceName: " Workstation " },
      serviceAddress: "https://assist-a.example.test",
      events,
      currentIntent: () => null,
    });
    assert.equal(await handler(), true);
    assert.deepEqual(events.find(([name]) => name === "pendingIntent")?.[1], expected);
  }
});

test("failed credential clearing or cancelled login clears the temporary target intent", async () => {
  const events: unknown[][] = [];
  const failed = reauthenticateHandler({
    auth: { user: { id: "user-a" } },
    targetDevice: { userId: "user-a", note: "", deviceName: "Workstation" },
    serviceAddress: "https://assist-a.example.test",
    events,
    currentIntent: () => null,
    clearPersistedAuthFails: true,
  });
  assert.equal(await failed(), false);
  assert.equal(events.at(-1)?.[0], "pendingIntent");
  assert.equal(events.at(-1)?.[1], null);

  const loginStart = source.indexOf("{loginTarget && <AuthDialog");
  const closeStart = source.indexOf("onClose=", loginStart);
  assert.ok(loginStart >= 0 && closeStart > loginStart, "the login dialog has a close handler");
  const open = source.indexOf("{", closeStart);
  const expression = extractBlock(source, open).slice(1, -1);
  const closeHandler = new Function(
    "loginTarget", "setPendingDeviceReauthenticationSearch", "setLoginTarget", "setLoginError", "setPendingAuthDialogDraft", "setRestoredAuthDialogDraft",
    "setTargetDevice", "setAssistCode", "setPromptForNewAssistCode", "setView", "setNotice", "ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE", "DEVICE_REAUTH_CANCELLED_NOTICE", "setServiceSwitchLoginPrompt",
    `return (${expression});`,
  ) as (...args: unknown[]) => () => void;
  const makeClose = (loginTarget: unknown) => closeHandler(
    loginTarget,
    (value: unknown) => events.push(["pendingIntent", value]),
    (value: unknown) => events.push(["loginTarget", value]),
    (value: unknown) => events.push(["loginError", value]),
    (value: unknown) => events.push(["pendingAuthDraft", value]),
    (value: unknown) => events.push(["restoredAuthDraft", value]),
    (value: unknown) => events.push(["targetDevice", value]),
    (value: unknown) => events.push(["assistCode", value]),
    (value: unknown) => events.push(["newAssistCodePrompt", value]),
    (value: unknown) => events.push(["view", value]),
    (value: unknown) => events.push(["notice", value]),
    "重新登录已取消。旧操控码已丢弃，不会自动重试；请重新登录后让对方生成新码，再手动输入。",
    "重新登录已取消。当前未连接任何设备；请重新登录后从我的设备手动选择电脑，不会自动连接。",
    (value: unknown) => events.push(["serviceSwitchLoginPrompt", value]),
  ) as () => void;
  const close = makeClose({ view: "My Devices" });
  close();
  assert.deepEqual(events.slice(-5), [
    ["pendingIntent", null],
    ["loginTarget", null],
    ["loginError", ""],
    ["pendingAuthDraft", null],
    ["restoredAuthDraft", null],
  ]);

  events.length = 0;
  makeClose({ view: "Remote Assist", newAssistCode: true, oneTimeCodeReauthentication: true })();
  assert.deepEqual(events, [
    ["pendingIntent", null],
    ["loginTarget", null],
    ["loginError", ""],
    ["pendingAuthDraft", null],
    ["restoredAuthDraft", null],
    ["assistCode", null],
    ["newAssistCodePrompt", true],
    ["view", "Remote Assist"],
    ["notice", "重新登录已取消。旧操控码已丢弃，不会自动重试；请重新登录后让对方生成新码，再手动输入。"],
    ["serviceSwitchLoginPrompt", false],
  ]);
  assert.equal(events.some(([name]) => name === "connect" || name === "onJoin"), false, "cancelling must not retry or connect");
  assert.match(source, /notice === ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE && <button type="button" className="secondary-action" disabled=\{!authLoaded\} onClick=\{\(\)=>requestLogin\("Remote Assist", true\)\}>\{authLoaded\?"重新登录并输入新码"/);

  events.length = 0;
  makeClose({ view: "My Devices", deviceReauthentication: true })();
  assert.deepEqual(events, [
    ["pendingIntent", null],
    ["loginTarget", null],
    ["loginError", ""],
    ["pendingAuthDraft", null],
    ["restoredAuthDraft", null],
    ["targetDevice", null],
    ["assistCode", null],
    ["view", "My Devices"],
    ["notice", "重新登录已取消。当前未连接任何设备；请重新登录后从我的设备手动选择电脑，不会自动连接。"],
    ["serviceSwitchLoginPrompt", false],
  ]);
  assert.match(source, /notice === DEVICE_REAUTH_CANCELLED_NOTICE/);
  assert.match(source, /重新登录并查找设备/);
  assert.match(source, /onClick=\{\(\)=>requestLogin\("My Devices", false, false, true\)\}/, "the recovery action explicitly opens sign-in and carries only the reauthentication intent");
});

test("successful sign-in restores the search only for the same user and service", async () => {
  const intent = { userId: "user-a", serviceAddress: "https://assist-a.example.test", query: "Workstation" };
  for (const [userId, serviceAddress, expectedSearch] of [
    ["user-a", intent.serviceAddress, "Workstation"],
    ["user-b", intent.serviceAddress, undefined],
    ["user-a", "https://assist-b.example.test", undefined],
  ] as const) {
    const harness = authHandler({ authResultUserId: userId, serviceAddress, intent });
    await harness.handler({ user: { id: userId } }, true);
    assert.equal(harness.current.search, expectedSearch, `${userId} at ${serviceAddress}`);
    assert.equal(harness.current.intent, null, "the one-shot reauthentication target is consumed");
    assert.ok(harness.calls.some(([name, value]) => name === "view" && value === "My Devices"));
    assert.equal(harness.calls.some(([name]) => name === "connectDevice" || name === "onConnect"), false);
  }
});

test("direct-device and one-time-code ControlComputer receive explicit reauthentication callbacks", () => {
  const direct = source.match(/targetDevice && <ControlComputer[\s\S]*?\/>/)?.[0];
  const oneTimeCode = source.match(/assistCode && <ControlComputer[\s\S]*?\/>/)?.[0];
  assert.ok(direct && direct.includes("onReauthenticate={reauthenticateAfterDeviceRejection}"));
  assert.ok(oneTimeCode && oneTimeCode.includes("onReauthenticate={()=>reauthenticateAfterDeviceRejection(true)}"));
});
