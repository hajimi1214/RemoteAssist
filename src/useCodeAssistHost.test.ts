import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test, { after } from "node:test";

const bridgeKey = Symbol.for("remoteassist.useCodeAssistHost.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const bridgeSource = 'globalThis[Symbol.for("remoteassist.useCodeAssistHost.test")].current';
const stubs = new Map([
  ["react", `export const useRef = value => ${bridgeSource}.useRef(value);
    export const useState = value => ${bridgeSource}.useState(value);
    export const useCallback = value => value;
    export const useEffect = () => {};`],
  ["@tauri-apps/api/core", `export const invoke = command => ${bridgeSource}.invoke(command);`],
  ["./platform", "export const nativeDesktop = true;"],
  ["./sessionJournal", "export const createSessionRecorder = () => ({ connected() {}, finish() {} });"],
  ["./webrtc", `export class HostPeer { constructor(...args) { return ${bridgeSource}.createPeer(...args); } }`],
  ["./inputEvents", "export class InputEventGate {}"],
  ["./hostDisplaySwitch", "export const switchHostDisplay = async () => {};"],
  ["./clipboardTransfer.ts", "export const CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS = 15000;"],
  ["./nativeCapture.ts", `export const startNativeStream = (...args) => ${bridgeSource}.startNativeStream(...args);`],
  ["./HostVoiceShare", "export const registerHostVoicePeer = () => {}; export const unregisterHostVoicePeer = () => {};"],
  ["./directHostWebSocketRecovery", `export const DIRECT_HOST_SIGNALING_RECOVERY_MS = 5000;
    export const retrySignalingResume = (...args) => ${bridgeSource}.retrySignalingResume(...args);
    export const waitForDirectHostResume = (...args) => ${bridgeSource}.waitForDirectHostResume(...args);`],
]);
const hookURL = new URL("./useCodeAssistHost.ts", import.meta.url).href;
const registration = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === hookURL || context.parentURL?.endsWith("/sessionLifecycle.ts")) {
      const stub = stubs.get(specifier) ?? (specifier === "./platform.ts" ? stubs.get("./platform") : undefined);
      if (stub !== undefined) return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
      if (specifier === "./sessionLifecycle" || specifier === "./codeAssistHostSignals" ||
          specifier === "./iceServerPreload" || specifier === "./transportTiming" || specifier === "./manualFileQueue" ||
          specifier === "./clipboardSync") {
        return { url: new URL(`${specifier}.ts`, hookURL).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === hookURL) {
      return { format: "module", source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
after(() => registration.deregister());
let useCodeAssistHost: typeof import("./useCodeAssistHost.ts").useCodeAssistHost;
({ useCodeAssistHost } = await import(hookURL));

function createHarness(cleanupFails = false, nextStartFails = false, captureEnabled = false, autoReady = true) {
  const slots: { value?: unknown; current?: unknown }[] = [];
  let cursor = 0;
  let clearCalls = 0;
  let createCalls = 0;
  let captureStarts = 0;
  let captureFailure: (() => void) | undefined;
  const sockets: FakeSocket[] = [];
  const events: string[] = [];
  let sendFails = false;
  let recoverySignal: AbortSignal | undefined;
  let peerCallbacks: { onConnectionStatus: (status: string) => void; onClipboardTextSupport: (supported: boolean) => void } | undefined;
  let resolveIceConfiguration: ((configuration: { iceServers: { urls: string[] }[] }) => void) | undefined;
  let iceConfigurationCalls = 0;
  const iceSignals: AbortSignal[] = [];
  const iceConfiguration = new Promise<{ iceServers: { urls: string[] }[] }>(resolve => { resolveIceConfiguration = resolve; });
  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    closed = false;
    readonly sessionId = `synthetic-session-${createCalls}`;
    constructor() {
      sockets.push(this);
      if (autoReady) queueMicrotask(() => { if (!this.closed) this.message("ready"); });
    }
    message(type: string, sessionId = this.sessionId) {
      this.onmessage?.({ data: JSON.stringify({ type, sessionId, peerConnected: false }) });
    }
    close() { this.closed = true; this.readyState = 3; events.push("socket.close"); }
    send(data: string) {
      const message = JSON.parse(data);
      assert.equal(message.type, "disconnect");
      assert.equal(message.sessionId, "synthetic-session-1");
      assert.equal(message.sessionToken, "synthetic-invalid-host-token");
      events.push("socket.terminate");
      if (sendFails) throw new Error("synthetic-send-failure");
    }
  }
  const auth = { user: { id: "", username: "", email: "", role: "user" as const }, accessToken: "", refreshToken: "", expiresAt: "" };
  const signaling = {
    async createCodeSession() {
      if (++createCalls > 1 && nextStartFails) throw new Error("injected_create_failure");
      return { id: `synthetic-session-${createCalls}`, code: "fixture-code", hostToken: "synthetic-invalid-host-token", expiresAt: "" };
    },
    async disconnect() { events.push("http.disconnect"); },
    iceConfiguration(_accessToken: string, signal: AbortSignal) {
      iceConfigurationCalls++;
      iceSignals.push(signal);
      events.push("ice.config.start");
      return iceConfiguration;
    },
    wsURL: () => "wss://unused.invalid",
    serviceURL: () => "https://unused.invalid",
  };
  return {
    FakeSocket,
    sockets,
    events,
    failSocketSend() { sendFails = true; },
    get createCalls() { return createCalls; },
    get clearCalls() { return clearCalls; },
    get captureStarts() { return captureStarts; },
    failCapture() { assert.ok(captureFailure); captureFailure(); },
    get iceRequests() { return iceConfigurationCalls; },
    get iceSignals() { return iceSignals; },
    get recoverySignal() { return recoverySignal; },
    peerConnectionStatus(status: string) { assert.ok(peerCallbacks); peerCallbacks.onConnectionStatus(status); },
    peerClipboardSupport(supported: boolean) { assert.ok(peerCallbacks); peerCallbacks.onClipboardTextSupport(supported); },
    resolveIceConfiguration() { resolveIceConfiguration?.({ iceServers: [{ urls: ["stun:relay.example.test"] }] }); },
    createPeer(...args: unknown[]) {
      if (!captureEnabled) throw new Error("unexpected_peer_start");
      const callbacks = args[4] as { onConnectionStatus: (status: string) => void; onClipboardTextSupport: (supported: boolean) => void };
      peerCallbacks = callbacks;
      const options = args[5] as { loadIceServers: () => Promise<{ urls: string[] }[]> };
      let closed = false;
      return {
        setPeerSignalingAvailable() {},
        suspendSignaling() { events.push("peer.suspend"); return true; },
        waitForSignalingSuspension() { return Promise.resolve(true); },
        resumeSignaling() { events.push("peer.resume"); return true; },
        async start() {
          events.push("peer.ice.wait");
          const servers = await options.loadIceServers();
          if (closed) return;
          assert.deepEqual(servers, [{ urls: ["stun:relay.example.test"] }]);
          events.push("peer.ice.ready");
          assert.deepEqual(await options.loadIceServers(), [{ urls: ["stun:relay.example.test"] }]);
          if (closed) return;
          events.push("peer.ice.restart.ready");
          callbacks.onConnectionStatus("connected");
        },
        async stopVoiceShare() {},
        close() { closed = true; events.push("peer.close"); },
      };
    },
    retrySignalingResume(...args: unknown[]) {
      recoverySignal = args[5] as AbortSignal | undefined;
      return new Promise<void>(() => {});
    },
    waitForDirectHostResume() {
      return Promise.resolve();
    },
    async startNativeStream(_controllerToken: string, onFailure?: () => void) {
      if (!captureEnabled) throw new Error("unexpected_capture_start");
      captureStarts++;
      captureFailure = onFailure;
      events.push("capture.start");
      return { stream: {}, setFrameRate() {}, stop() { events.push("capture.stop"); } };
    },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value };
      return [slots[index].value, (next: unknown) => { slots[index].value = next; }];
    },
    async invoke(command: string) {
      if (command === "accept_code_capture") {
        if (!captureEnabled) throw new Error("injected_accept_failure");
        events.push("native.accepted");
        return { controllerToken: "synthetic-invalid-controller-token", expiresAt: "" };
      }
      assert.equal(command, "clear_direct_capture");
      if (++clearCalls === 2 && cleanupFails) throw new Error("injected_clear_failure");
    },
    render() {
      cursor = 0;
      return useCodeAssistHost(auth, {} as never, signaling as never, () => {}, () => {}, () => {});
    },
    ping() {
      const code = this.render().code;
      assert.ok(code, `start did not create a code session (calls=${createCalls})`);
      const socket = sockets.at(-1)!;
      const onmessage = socket.onmessage;
      onmessage?.({ data: JSON.stringify({ type: "ping", sessionId: code.id }) });
      return onmessage;
    },
    close(code: number) { sockets.at(-1)!.onclose?.({ code }); },
  };
}

function installHarness(t: { after: (cleanup: () => void | Promise<void>) => void }, cleanupFails = false, nextStartFails = false, captureEnabled = false, autoReady = true) {
  const harness = createHarness(cleanupFails, nextStartFails, captureEnabled, autoReady);
  const previousSocket = globalThis.WebSocket;
  const nodeGlobal = globalThis as unknown as Record<string, unknown>;
  const previousWindow = nodeGlobal.window;
  nodeGlobal.window = globalThis;
  bridge.current = harness;
  globalThis.WebSocket = harness.FakeSocket as unknown as typeof WebSocket;
  t.after(async () => {
    await harness.render().stop().catch(() => undefined);
    globalThis.WebSocket = previousSocket;
    if (previousWindow === undefined) delete nodeGlobal.window;
    else nodeGlobal.window = previousWindow;
    bridge.current = undefined;
  });
  return harness;
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("preloads authenticated ICE configuration alongside the first authorized host frame", async t => {
  const harness = installHarness(t, false, false, true);
  await harness.render().start();
  harness.ping();
  await settle();

  assert.ok(harness.events.indexOf("ice.config.start") < harness.events.indexOf("native.accepted"));
  assert.ok(harness.events.indexOf("ice.config.start") < harness.events.indexOf("capture.start"));
  assert.ok(!harness.events.includes("peer.ice.ready"));

  harness.resolveIceConfiguration();
  await settle();
  assert.ok(harness.events.indexOf("capture.start") < harness.events.indexOf("peer.ice.ready"));
  assert.ok(harness.events.includes("peer.ice.ready"));
  assert.equal(harness.iceRequests, 2, "ICE restart must fetch fresh server credentials");
  assert.ok(harness.events.includes("peer.ice.restart.ready"));
});

test("one-time-code host preserves clipboard support across recovery and clears it on terminal loss", async t => {
  const harness = installHarness(t, false, false, true);
  await harness.render().start();
  harness.ping();
  await settle();
  harness.resolveIceConfiguration();
  await settle();
  harness.peerClipboardSupport(true);
  assert.equal(harness.render().clipboardTextSupported, true);

  harness.peerConnectionStatus("recovering");
  assert.equal(harness.render().clipboardTextSupported, true, "temporary recovery retains the negotiated peer capability");
  assert.equal(harness.render().recovering, true);

  harness.peerConnectionStatus("connected");
  assert.equal(harness.render().clipboardTextSupported, true, "resume does not depend on another capability notification");
  assert.equal(harness.render().recovering, false);

  harness.peerConnectionStatus("failed");
  assert.equal(harness.render().clipboardTextSupported, false);
  assert.equal(harness.render().recovering, false);
});

test("native capture failure ends one-time-code sharing with a manual recovery notice", async t => {
  const harness = installHarness(t, false, false, true);
  await harness.render().start();
  harness.ping();
  await settle();
  await settle();

  assert.equal(harness.captureStarts, 1);
  harness.failCapture();
  await settle();
  await settle();

  const state = harness.render();
  assert.equal(state.code, null);
  assert.equal(state.error, "屏幕采集已中断，本次共享和远程输入已停止。请检查被控桌面状态，再重新生成操控码；不会自动重连。");
  assert.ok(harness.events.includes("socket.close"));
  assert.ok(harness.events.includes("http.disconnect"));
});

test("stopping an authorized host aborts its in-flight ICE configuration request", async t => {
  const harness = installHarness(t, false, false, true);
  await harness.render().start();
  harness.ping();
  await settle();

  assert.equal(harness.iceSignals.length, 1);
  assert.equal(harness.iceSignals[0]!.aborted, false);
  await harness.render().stop();
  assert.equal(harness.iceSignals[0]!.aborted, true);

  harness.resolveIceConfiguration();
  await settle();
  assert.ok(!harness.events.includes("peer.ice.ready"));
});

test("stopping during signaling recovery aborts the pending replacement handshake", async t => {
  const harness = installHarness(t, false, false, true);
  await harness.render().start();
  harness.ping();
  await settle();
  harness.close(1006);
  await settle();

  assert.ok(harness.recoverySignal, "the interrupted host should start a bounded resume attempt");
  assert.equal(harness.recoverySignal!.aborted, false);
  await harness.render().stop();
  assert.equal(harness.recoverySignal!.aborted, true, "manual stop cancels the pending replacement handshake");
});

test("activation failure remains visible after successful native cleanup", async t => {
  const harness = installHarness(t);
  await harness.render().start();
  harness.ping();
  await settle();

  const state = harness.render();
  assert.equal(state.error, "操控码连接准备失败，请重新生成操控码后再试。");
  assert.equal(state.code, null);
  assert.equal(harness.clearCalls, 2);
  assert.equal(harness.iceRequests, 1);
  assert.equal(harness.iceSignals[0]!.aborted, true, "failed authorization aborts the parallel ICE configuration request");
  assert.equal(harness.sockets[0].closed, true);
});

test("a generated code stays hidden and busy until this session receives ready", async t => {
  const harness = installHarness(t, false, false, false, false);
  await harness.render().start();

  const waiting = harness.render();
  assert.equal(waiting.code, null);
  assert.equal(waiting.busy, true);
  assert.equal(waiting.waitingForReady, true);

  const socket = harness.sockets[0]!;
  socket.message("ready", "synthetic-other-session");
  const stillWaiting = harness.render();
  assert.equal(stillWaiting.code, null);
  assert.equal(stillWaiting.busy, true);

  socket.message("ready", "synthetic-session-1");
  const ready = harness.render();
  assert.equal(ready.code?.id, "synthetic-session-1");
  assert.equal(ready.busy, false);
  assert.equal(ready.waitingForReady, false);
});

test("a socket failure before ready hides the code and cleans the session with a fixed retry notice", async t => {
  const harness = installHarness(t, false, false, false, false);
  await harness.render().start();
  const socket = harness.sockets[0]!;
  assert.equal(harness.render().code, null);

  socket.onerror?.();
  await settle();
  await settle();

  const failed = harness.render();
  assert.equal(failed.code, null);
  assert.equal(failed.busy, false);
  assert.equal(failed.error, "协助连接已中断。请检查网络和服务状态，再重新生成操控码。");
  assert.equal(harness.clearCalls, 2);
  assert.ok(harness.events.includes("socket.close"));
  assert.ok(harness.events.includes("http.disconnect"));

  socket.message("ready", "synthetic-session-1");
  assert.equal(harness.render().code, null, "a late ready event cannot resurrect a stopped code");
});

test("a bounded ready timeout hides the code and finishes cleanup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = installHarness(t, false, false, false, false);
  await harness.render().start();
  assert.equal(harness.render().code, null);
  t.mock.timers.tick(5_001);
  await settle();
  await settle();

  const failed = harness.render();
  assert.equal(failed.code, null);
  assert.equal(failed.busy, false);
  assert.equal(failed.error, "协助连接已中断。请检查网络和服务状态，再重新生成操控码。");
  assert.equal(harness.clearCalls, 2);
  assert.ok(harness.events.includes("socket.close"));
  assert.ok(harness.events.includes("http.disconnect"));
});

test("activation failure preserves the more important native cleanup error", async t => {
  const harness = installHarness(t, true);
  await harness.render().start();
  harness.ping();
  await settle();

  const state = harness.render();
  assert.equal(state.error, "无法安全释放远程输入，请重试结束本次远程协助。");
  assert.ok(state.code);
  assert.equal(harness.clearCalls, 2);
});

test("a stale socket callback cannot replace a newer start error", async t => {
  const harness = installHarness(t, false, true);
  await harness.render().start();
  const oldMessage = harness.ping();
  await settle();
  await harness.render().start();
  oldMessage?.({ data: JSON.stringify({ type: "ping", sessionId: "synthetic-session-1" }) });

  const state = harness.render();
  assert.equal(state.error, "无法生成操控码，请检查服务是否在线并重新登录。");
  assert.equal(state.code, null);
  assert.equal(state.busy, false);
});

test("a 1001 socket close tells the host the signaling service is unavailable", async t => {
  const harness = installHarness(t);
  await harness.render().start();
  harness.close(1001);
  await settle();

  const state = harness.render();
  assert.equal(state.error, "信令服务已关闭或正在重启。请等服务恢复后重新生成操控码。");
  assert.equal(state.code, null);
});

test("a socket loss before the peer is ready gives a recoverable next step", async t => {
  const harness = installHarness(t);
  await harness.render().start();
  harness.close(1006);
  await settle();

  const state = harness.render();
  assert.equal(state.error, "协助连接已中断。请检查网络和服务状态，再重新生成操控码。");
  assert.equal(state.code, null);
});

for (const [type, expectedNotice] of [
  ["disconnect", "协助者已结束本次远程协助，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。"],
  ["rejected", "本次远程协助请求已被拒绝，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。"],
  ["expired", "本次操控码或远程协助授权已到期，屏幕共享和远程输入已停止。如需继续，请重新生成操控码。"],
] as const) {
  test(`one-time-code terminal event ${type} stops capture and shows a fixed notice`, async t => {
    const harness = installHarness(t, false, false, true);
    await harness.render().start();
    harness.ping();
    await settle();
    assert.equal(harness.captureStarts, 1, "the host should have started its single capture before the terminal event");

    harness.sockets[0]!.onmessage?.({ data: JSON.stringify({
      type,
      sessionId: "synthetic-session-1",
      payload: { detail: "untrusted event detail" },
    }) });
    await settle();

    const state = harness.render();
    assert.equal(state.error, expectedNotice);
    assert.equal(state.code, null);
    assert.equal(harness.captureStarts, 1, "a terminal event must not restart capture");
    assert.equal(harness.createCalls, 1, "a terminal event must not create another code session");
    assert.ok(harness.events.includes("capture.stop"), "the local capture must stop");
    assert.ok(harness.events.includes("peer.close"), "the media peer must close");
    assert.equal(harness.clearCalls, 2, "native input authorization must be cleared before and after startup settles");
    assert.doesNotMatch(state.error, /synthetic-session-1|untrusted event detail/);
  });
}

for (const sendFails of [false, true]) {
  test(`stopping a code session sends a terminal signal and keeps native cleanup${sendFails ? " when sending fails" : ""}`, async t => {
    const harness = installHarness(t);
    await harness.render().start();
    harness.sockets[0]!.readyState = 1;
    if (sendFails) harness.failSocketSend();
    await harness.render().stop();
    assert.deepEqual(harness.events, ["socket.terminate", "socket.close", "http.disconnect"]);
    assert.equal(harness.clearCalls, 2);
    assert.equal(harness.render().code, null);
    assert.equal(harness.render().busy, false);
  });
}
