import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canReusePreloadedIceConfiguration, canUseFreshIceConfiguration, loadIceServersWithinNegotiationWindow, preloadIceConfiguration, preloadIceServers } from "./iceServerPreload.ts";

const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

test("starts authenticated ICE preload before session creation and WebSocket construction", () => {
  const preload = appSource.indexOf("const iceServerPreload = preloadIceConfiguration");
  const joinCodeSession = appSource.indexOf("await signaling.joinCodeSession", preload);
  const connectDevice = appSource.indexOf("await signaling.connectDevice", preload);
  const joined = appSource.indexOf("if (!joined) throw new Error(\"invalid_connection_target\")");
  const websocket = appSource.indexOf("const ws = new WebSocket(signaling.wsURL(joined.id, \"controller\"))", preload);

  assert.ok(preload >= 0);
  assert.ok(joinCodeSession > preload);
  assert.ok(connectDevice > preload);
  assert.ok(joined >= 0);
  assert.ok(websocket > preload);
  assert.match(appSource, /signaling\.iceConfiguration\(latestAuth\.current\.accessToken, signal\)/);
  assert.match(appSource, /loadIceServersWithinNegotiationWindow\(iceServerPreload,\s*NEGOTIATION_TIMEOUT_MS/);
});

test("starts the request eagerly and shares its successful result", async () => {
  const config = { servers: ["stun:relay.example.test"] };
  let requestCount = 0;
  let resolveRequest: (value: typeof config) => void = () => {
    throw new Error("ICE config request was not initialized");
  };
  const preload = preloadIceServers(() => {
    requestCount++;
    return new Promise<typeof config>(resolve => {
      resolveRequest = resolve;
    });
  });
  const sharedPromise = preload.promise;

  assert.equal(requestCount, 1);
  assert.strictEqual(preload.promise, sharedPromise);
  resolveRequest(config);
  assert.strictEqual(await sharedPromise, config);
  assert.equal(requestCount, 1);
});

test("preserves an early failure for the later ICE-config consumer", async () => {
  const config = { servers: ["stun:relay.example.test"] };
  let requestCount = 0;
  const preload = preloadIceServers(async () => {
    requestCount++;
    if (requestCount === 1) throw new Error("ice_config_unavailable");
    return config;
  });
  await assert.rejects(preload.promise, { message: "ice_config_unavailable" });
  assert.strictEqual(await preload.promise, config);
  assert.equal(requestCount, 2);
});

test("reuses a TURN preload only while credentials cover the negotiation timeout", () => {
  const preload = {
    configuration: { iceServers: [{ urls: ["turn:relay.example.test"] }], credentialLifetimeSeconds: 60 },
    requestStartedAt: 1_000,
  };

  assert.equal(canReusePreloadedIceConfiguration(preload, 35_999, 25_000), true);
  assert.equal(canReusePreloadedIceConfiguration(preload, 36_000, 25_000), false);
  assert.equal(canReusePreloadedIceConfiguration({
    configuration: { iceServers: [{ urls: ["turns:relay.example.test"] }] },
    requestStartedAt: 1_000,
  }, 2_000, 25_000), false);
  assert.equal(canUseFreshIceConfiguration({
    configuration: { iceServers: [{ urls: ["turns:relay.example.test"] }] },
    requestStartedAt: 1_000,
  }, 2_000, 25_000), true);
  assert.equal(canReusePreloadedIceConfiguration({
    configuration: { iceServers: [{ urls: ["stun:stun.example.test"] }] },
    requestStartedAt: 1_000,
  }, 86_400_000, 25_000), true);
  assert.equal(canReusePreloadedIceConfiguration({
    configuration: { iceServers: [{ urls: ["turn:relay.example.test"] }], credentialLifetimeSeconds: 59.5 },
    requestStartedAt: 1_000,
  }, 35_000, 25_000), true);
  assert.equal(canReusePreloadedIceConfiguration({
    configuration: { iceServers: [{ urls: ["turn:relay.example.test"] }], credentialLifetimeSeconds: 59.5 },
    requestStartedAt: 1_000,
  }, 35_500, 25_000), false);
  assert.equal(canReusePreloadedIceConfiguration({
    configuration: { iceServers: [{ urls: ["turn:relay.example.test"] }], credentialLifetimeSeconds: Number.MAX_VALUE },
    requestStartedAt: 1_000,
  }, 2_000, 25_000), false);
});

test("rejects malformed ICE server lists without throwing while checking credential freshness", () => {
  const malformedLists = [
    null,
    [null],
    [{}],
    [{ urls: "turn:relay.example.test" }],
    [{ urls: [] }],
    [{ urls: [" " ] }],
    [{ urls: [" stun:relay.example.test"] }],
    [{ urls: ["https://relay.example.test"] }],
    [{ urls: ["stun:relay.example.test"], username: 7 }],
  ];
  for (const iceServers of malformedLists) {
    const preload = {
      configuration: { iceServers: iceServers as never },
      requestStartedAt: 1_000,
    };
    assert.equal(canReusePreloadedIceConfiguration(preload, 2_000, 25_000), false);
    assert.equal(canUseFreshIceConfiguration(preload, 2_000, 25_000), false);
  }
});

test("reports malformed refreshed ICE configuration separately from expired TURN credentials", async () => {
  const preload = preloadIceConfiguration(async () => ({
    iceServers: [{ urls: [] }] as never,
  }));
  await assert.rejects(loadIceServersWithinNegotiationWindow(preload, 25_000, true), { message: "ice_configuration_invalid" });
});

test("reuses the initial ICE request for negotiation and refreshes for a later restart", async () => {
  let requestCount = 0;
  const preload = preloadIceConfiguration(async () => {
    requestCount++;
    return { iceServers: [{ urls: ["stun:relay.example.test"] }] };
  });

  assert.deepEqual(await loadIceServersWithinNegotiationWindow(preload, 25_000), [{ urls: ["stun:relay.example.test"] }]);
  assert.equal(requestCount, 1);
  assert.deepEqual(await loadIceServersWithinNegotiationWindow(preload, 25_000, true), [{ urls: ["stun:relay.example.test"] }]);
  assert.equal(requestCount, 2);
});

test("retries a preload that fails while negotiation is awaiting it", async () => {
  let rejectInitial: ((error: Error) => void) | undefined;
  let requestCount = 0;
  const preload = preloadIceConfiguration(async () => {
    requestCount++;
    if (requestCount === 1) return new Promise<never>((_resolve, reject) => { rejectInitial = reject; });
    return { iceServers: [{ urls: ["stun:relay.example.test"] }] };
  });
  const loading = loadIceServersWithinNegotiationWindow(preload, 25_000);

  rejectInitial?.(new Error("temporary_ice_config_failure"));
  assert.deepEqual(await loading, [{ urls: ["stun:relay.example.test"] }]);
  assert.equal(requestCount, 2);
});

test("does not retry an ICE configuration request aborted by session teardown", async () => {
  let requestCount = 0;
  const preload = preloadIceConfiguration(signal => {
    requestCount++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const loading = loadIceServersWithinNegotiationWindow(preload, 25_000);

  preload.abort();
  await assert.rejects(loading, { name: "AbortError" });
  assert.equal(requestCount, 1);
});

test("a forced refresh starts independently and wins over a late initial preload", async () => {
  const signals: AbortSignal[] = [];
  const resolveRequests: ((value: string) => void)[] = [];
  const preload = preloadIceServers(signal => {
    signals.push(signal);
    return new Promise<string>(resolve => { resolveRequests.push(resolve); });
  });
  const initial = preload.promise;
  const refresh = preload.refresh();
  assert.equal(signals.length, 2);
  assert.notStrictEqual(refresh, initial);
  assert.strictEqual(preload.refresh(), refresh);

  resolveRequests[1]!("fresh");
  assert.equal(await refresh, "fresh");
  resolveRequests[0]!("stale");
  assert.equal(await initial, "stale");
  assert.equal(await preload.promise, "fresh");
});

test("abort cancels initial and refresh requests and discards late replies", async () => {
  const signals: AbortSignal[] = [];
  const resolveRequests: ((value: string) => void)[] = [];
  const preload = preloadIceServers(signal => {
    signals.push(signal);
    return new Promise<string>(resolve => { resolveRequests.push(resolve); });
  });
  const initial = preload.promise;
  const refresh = preload.refresh();

  preload.abort();
  assert.equal(signals.every(signal => signal.aborted), true);
  resolveRequests[0]!("late initial");
  resolveRequests[1]!("late refresh");
  await assert.rejects(initial, { name: "AbortError" });
  await assert.rejects(refresh, { name: "AbortError" });
  await assert.rejects(preload.promise, { name: "AbortError" });
});

test("coalesces explicit refresh reads and aborts the refreshed request on disconnect", async () => {
  const signals: AbortSignal[] = [];
  let resolveRefresh: ((value: string) => void) | undefined;
  const preload = preloadIceServers(signal => {
    signals.push(signal);
    if (signals.length === 1) return Promise.resolve("initial");
    return new Promise<string>(resolve => { resolveRefresh = resolve; });
  });
  await preload.promise;
  const refresh = preload.refresh();
  assert.strictEqual(preload.refresh(), refresh);
  assert.equal(signals.length, 2);

  preload.abort();
  assert.equal(signals[1].aborted, true);
  resolveRefresh?.("stale-after-abort");
  await assert.rejects(refresh, { name: "AbortError" });
  await assert.rejects(preload.promise, { name: "AbortError" });
});

test("aborts the preload when its owning connection is disconnected", () => {
  let requestSignal: AbortSignal | undefined;
  const preload = preloadIceServers(signal => {
    requestSignal = signal;
    return new Promise<never>(() => undefined);
  });
  const disconnectStart = appSource.indexOf("function disconnect(");
  const disconnectEnd = appSource.indexOf("\n  function sendPointer", disconnectStart);
  const disconnectSource = appSource.slice(disconnectStart, disconnectEnd);

  assert.ok(requestSignal);
  assert.match(disconnectSource, /iceServerPreloadRef\.current\?\.abort\(\)/);
  preload.abort();
  assert.equal(requestSignal.aborted, true);
});
