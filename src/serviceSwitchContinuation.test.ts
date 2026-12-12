import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { createServer, type ViteDevServer } from "vite";

const loginKey = "remoteassist.loginContinuation";
const guestKey = "remoteassist.guestServiceContinuation";
const newAddress = "https://new-service.example.invalid";
const oldAddress = "https://old-service.example.invalid";
let server: ViteDevServer;
let createContinuationStorage: typeof import("./serviceSwitchContinuation.ts").createContinuationStorage;
let rememberLoginContinuation: typeof import("./loginContinuation.ts").rememberLoginContinuation;
let consumeLoginContinuation: typeof import("./loginContinuation.ts").consumeLoginContinuation;
let rememberGuestServiceContinuation: typeof import("./guestServiceContinuation.ts").rememberGuestServiceContinuation;
let consumeGuestServiceContinuation: typeof import("./guestServiceContinuation.ts").consumeGuestServiceContinuation;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  const [continuationModule, loginModule, guestModule] = await Promise.all([
    server.ssrLoadModule("/src/serviceSwitchContinuation.ts"),
    server.ssrLoadModule("/src/loginContinuation.ts"),
    server.ssrLoadModule("/src/guestServiceContinuation.ts"),
  ]);
  createContinuationStorage = continuationModule.createContinuationStorage;
  rememberLoginContinuation = loginModule.rememberLoginContinuation;
  consumeLoginContinuation = loginModule.consumeLoginContinuation;
  rememberGuestServiceContinuation = guestModule.rememberGuestServiceContinuation;
  consumeGuestServiceContinuation = guestModule.consumeGuestServiceContinuation;
});

after(async () => { await server?.close(); });

function createFixture(sessionAvailable: boolean, initialHistoryState: Record<string, unknown> = { unrelatedRoute: "keep-this-state" }) {
  const sessionValues = new Map<string, string>();
  let historyState: unknown = initialHistoryState;
  const sessionStorage = {
    getItem(key: string) {
      if (!sessionAvailable) throw new Error("synthetic_session_storage_denied");
      return sessionValues.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (!sessionAvailable) throw new Error("synthetic_session_storage_denied");
      sessionValues.set(key, value);
    },
    removeItem(key: string) {
      if (!sessionAvailable) throw new Error("synthetic_session_storage_denied");
      sessionValues.delete(key);
    },
  };
  const history = {
    get state() { return historyState; },
    replaceState(data: unknown, _unused: string) { historyState = data; },
  };
  const storage = createContinuationStorage(() => sessionStorage, () => history);
  return {
    storage,
    sessionValues,
    get historyState() { return historyState as Record<string, unknown>; },
  };
}

test("history fallback preserves login page and mode for the selected service and consumes once", () => {
  const fixture = createFixture(false);
  const getStorage = () => fixture.storage;

  assert.equal(rememberLoginContinuation("Remote Assist", newAddress, "register", getStorage), true);
  const historyData = fixture.historyState.remoteassistContinuations as Record<string, string>;
  const storedJson = historyData[loginKey];
  assert.deepEqual(JSON.parse(storedJson), { view: "Remote Assist", serviceAddress: newAddress, mode: "register" });
  assert.equal(fixture.historyState.unrelatedRoute, "keep-this-state");
  assert.doesNotMatch(storedJson, /password|credential|token|form/i);

  assert.deepEqual(consumeLoginContinuation(newAddress, getStorage), { view: "Remote Assist", mode: "register" });
  assert.equal(consumeLoginContinuation(newAddress, getStorage), null);
  assert.equal(fixture.historyState.unrelatedRoute, "keep-this-state");
  assert.equal(fixture.historyState.remoteassistContinuations, undefined);
});

test("history fallback preserves a guest page for the selected service and consumes once", () => {
  const fixture = createFixture(false);
  const getStorage = () => fixture.storage;

  assert.equal(rememberGuestServiceContinuation("Sessions", newAddress, getStorage), true);
  const historyData = fixture.historyState.remoteassistContinuations as Record<string, string>;
  const storedJson = historyData[guestKey];
  assert.deepEqual(JSON.parse(storedJson), { view: "Sessions", serviceAddress: newAddress });
  assert.equal(fixture.historyState.unrelatedRoute, "keep-this-state");
  assert.doesNotMatch(storedJson, /password|credential|token|form/i);

  assert.equal(consumeGuestServiceContinuation(newAddress, getStorage), "Sessions");
  assert.equal(consumeGuestServiceContinuation(newAddress, getStorage), null);
  assert.equal(fixture.historyState.unrelatedRoute, "keep-this-state");
  assert.equal(fixture.historyState.remoteassistContinuations, undefined);
});

test("history fallback discards login and guest continuations bound to another service", () => {
  const loginFixture = createFixture(false);
  const loginStorage = () => loginFixture.storage;
  assert.equal(rememberLoginContinuation("My Devices", oldAddress, "signin", loginStorage), true);
  assert.equal(consumeLoginContinuation(newAddress, loginStorage), null);
  assert.equal(loginFixture.historyState.remoteassistContinuations, undefined);

  const guestFixture = createFixture(false);
  const guestStorage = () => guestFixture.storage;
  assert.equal(rememberGuestServiceContinuation("Remote Assist", oldAddress, guestStorage), true);
  assert.equal(consumeGuestServiceContinuation(newAddress, guestStorage), null);
  assert.equal(guestFixture.historyState.remoteassistContinuations, undefined);
});

test("available session storage takes precedence and removes stale history continuation", () => {
  const staleHistoryEntry = JSON.stringify({ view: "My Devices", serviceAddress: oldAddress, mode: "signin" });
  const fixture = createFixture(true, {
    unrelatedRoute: "keep-this-state",
    remoteassistContinuations: { [loginKey]: staleHistoryEntry },
  });
  const getStorage = () => fixture.storage;
  fixture.sessionValues.set(loginKey, JSON.stringify({ view: "Sessions", serviceAddress: newAddress, mode: "register" }));

  assert.deepEqual(JSON.parse(fixture.storage.getItem(loginKey)!), { view: "Sessions", serviceAddress: newAddress, mode: "register" });
  assert.equal(rememberLoginContinuation("Remote Assist", newAddress, "register", getStorage), true);
  assert.equal((fixture.historyState.remoteassistContinuations as Record<string, string> | undefined)?.[loginKey], undefined);
  assert.equal(fixture.historyState.unrelatedRoute, "keep-this-state");
  assert.deepEqual(consumeLoginContinuation(newAddress, getStorage), { view: "Remote Assist", mode: "register" });
});

test("server switching always reloads instead of resuming against the previous signaling client", () => {
  const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  const changeServerStart = appSource.indexOf("async function changeServer(");
  const nextFunctionStart = appSource.indexOf("async function stopNativeSessionBeforeServerSwitch(", changeServerStart);
  assert.ok(changeServerStart >= 0 && nextFunctionStart > changeServerStart, "locate the actual server-switch handler");
  const handler = appSource.slice(changeServerStart, nextFunctionStart);

  assert.match(handler, /window\.location\.reload\(\)/);
  assert.doesNotMatch(handler, /resume-login|resume-guest|setLoginTarget\(|setView\(/);
});
