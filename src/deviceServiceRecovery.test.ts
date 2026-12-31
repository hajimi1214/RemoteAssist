import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import { INPUT_RELEASED_AFTER_DISCONNECT_NOTICE } from "./inputNoticeLifetime.ts";

type ElementNode = { type: unknown; props: Record<string, any>; key?: unknown };
const bridgeKey = Symbol.for("remoteassist.deviceServiceRecovery.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const hooks = `const current = () => globalThis[Symbol.for("remoteassist.deviceServiceRecovery.test")].current;
  export const useRef = value => current().useRef(value);
  export const useState = value => current().useState(value);
  export const useCallback = (callback, dependencies) => current().useCallback(callback, dependencies);
  export const useEffect = effect => current().useEffect(effect);`;
const jsx = `const element = (type, props, key) => ({ type, props: props ?? {}, key });
  export const Fragment = Symbol.for("device-service-recovery.fragment");
  export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
const testSessionId = "test-session";
const testSessionToken = "invalid-test-session-token";
const prefix = `import { useState, useRef, useCallback, useEffect } from "react";
  import { ManualFileTransfer } from "./ManualFileTransferPanel";
  import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload.ts";
  import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming.ts";
  import { recoveryOperationLiveRegion } from "./recoveryOperationStatus.ts";
  import { SignalingHttpError } from "./signaling.ts";
  import { authErrorSuggestsServiceSettings } from "./authErrorMessage.ts";
  import { friendlyError, isRemoteFrameReady, remoteConnectionLabel, connectionRouteLabel, connectionCloseNotice, shouldOfferConnectionDiagnostics } from "./ux.ts";
  import { runIfCurrentGeneration } from "./sessionLifecycle.ts";
  import { beginFirstFrameTiming, bindFirstFrameTiming, markFirstFramePresented } from "./firstFrameTiming.ts";
  import { VideoPlaybackRetryGate, videoStallFailureNotice, videoStallFrameOutcome, watchPostFirstFrameVideoStall } from "./videoStallRecovery.ts";
  import { FIRST_FRAME_WAIT_NOTICE_DELAY_MS, firstFrameWaitAttemptKey, shouldShowFirstFrameWaitNotice } from "./firstFrameWaitNotice.ts";
  import { PEER_READY_WAIT_NOTICE_DELAY_MS, peerReadyWaitAttemptKey, shouldShowPeerReadyWaitNotice } from "./peerReadyWaitNotice.ts";
  import { shouldSuggestServiceSettingsAfterClose } from "./joinServiceRecovery.ts";
  import { canOfferOneTimeCodeReauthentication } from "./connectionReauthentication.ts";
  import { clipboardTextSupportAfterConnection } from "./clipboardSync.ts";
  import { manualFileTransferConnectionState } from "./manualFileQueue.ts";
  import { controlSessionEndNotice } from "./controlSessionEndNotice.ts";
  import { INPUT_RELEASED_AFTER_DISCONNECT_NOTICE, InputNoticeLifetime, shouldAnnounceInputReleaseNotice } from "./inputNoticeLifetime.ts";
  import { shouldClearRecoveryOnSessionEnd } from "./recoveryCenterModel.ts";
  const DIRECT_HOST_SIGNALING_RECOVERY_MS = 5_000;
  const pendingGuestServiceContinuationReason = { current: null };
  const canOfferDeviceReauthentication = () => false;
  const reauthenticateAfterDeviceRejection = async () => false;
  const current = () => globalThis[Symbol.for("remoteassist.deviceServiceRecovery.test")].current;
  const signaling = { connectDevice: () => current().connect(), joinCodeSession: () => current().connect(), wsURL: () => "wss://unused.invalid",
    iceConfiguration: async () => ({ iceServers: [] }),
    disconnect: async (sessionId, sessionToken) => {
      current().calls.push("disconnect");
      current().events.push({ action: "http.disconnect", sessionId, sessionToken });
      if (current().httpDisconnectFails) throw new Error("synthetic_http_disconnect_failure");
    } };
  class WebSocket {
    static OPEN = 1;
    readyState = 0;
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    constructor() { current().socket = this; }
    send(data) { current().events.push({ action: "socket.send", message: JSON.parse(data) }); }
    open() { this.readyState = WebSocket.OPEN; this.onopen?.(); }
    message(data) { this.onmessage?.({ data }); }
    close() { this.readyState = 3; current().calls.push("socket.close"); current().events.push({ action: "socket.close" }); }
  }
  class ControllerPeer {
    constructor(_sessionId, _sessionToken, _socket, _iceServers, callbacks) { current().peer = this; this.onState = callbacks.onConnectionStatus; this.onRemoteStream = callbacks.onRemoteStream; }
    onRemoteStream;
    presentationRevision = 0;
    presentedFrameCount;
    frameReady = false;
    setPresentationStreamRevision(revision) { this.presentationRevision = revision; this.presentedFrameCount = undefined; this.frameReady = false; }
    observePresentedVideoFrame(frameCount, revision) {
      if (revision !== this.presentationRevision || !Number.isSafeInteger(frameCount) || frameCount < 1 || frameCount <= this.presentedFrameCount) return false;
      this.presentedFrameCount = frameCount;
      this.frameReady = true;
      return true;
    }
    observeFirstFramePresented() { return this.frameReady; }
    setPresentationVisible(_visible) {}
    setPeerSignalingAvailable(available) { current().events.push({ action: "peer.setPeerSignalingAvailable", available }); }
    suspendSignaling() { return true; }
    sendInput(input) {
      current().events.push({ action: "peer.sendInput", input });
      if (input.type === "release_all" && current().failOnRelease && !current().releaseFailureTriggered) {
        current().releaseFailureTriggered = true;
        this.onState?.("failed");
      }
      return true;
    }
    close() { current().calls.push("peer.close"); current().events.push({ action: "peer.close" }); }
  }
  const loadWebRtcModule = async () => ({ ControllerPeer });
  const readQualityPreference = () => "auto";
  const appVersion = "test-version";
  const createSessionRecorder = () => ({ finish() {}, connected() {}, targetName() {} });
  const StatusMessage = "status-message", RemoteScreen = "remote-screen", ConnectionDiagnostics = "connection-diagnostics", RecoveryCenter = "recovery-center";
  class WheelDeltaAccumulator {
    reset() {}
    sample() { return undefined; }
  }
  class RelativeMouseFrameQueue {
    constructor(send) { this.send = send; }
    push(dx, dy) { return this.send(dx, dy); }
    flush() { return true; }
    reset() {}
  }
  const watchVideoPlaybackProgress = (_video, _onProgress) => () => {};
  const watchVideoFrameCallbackSilence = () => ({ stop() {}, noteCallback() {} });
  const shouldOfferQueueEconomyAction = () => false;
  const requestVideoPresentationCallback = () => undefined;
  const cancelVideoPresentationCallback = () => {};
  const isCurrentVideoPresentation = () => true;
  class VideoPresentationWindow {
    add() { return undefined; }
    reset() {}
  }
  const window = {
    addEventListener() {},
    removeEventListener() {},
    clearTimeout(id) { current().windowTimers.delete(id); },
    setTimeout(callback, delay) {
      const harness = current();
      const id = harness.nextWindowTimer++;
      harness.windowTimers.set(id, { callback, delay });
      return id;
    },
  };
  const document = { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} };
`;

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "device-service-recovery-test-seam",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith("react")) return `\0device-service-test:${source}`;
      if (source === "./ManualFileTransferPanel") return "\0device-service-test:ManualFileTransferPanel";
      return null;
    },
    load(id) {
      if (id === "\0device-service-test:react") return hooks;
      if (id.startsWith("\0device-service-test:react/jsx")) return jsx;
      if (id === "\0device-service-test:ManualFileTransferPanel") return "export const ManualFileTransfer = null;";
      return null;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;
      const start = source.indexOf("function ControlComputer(");
      const end = source.indexOf("type StoredAuth", start);
      assert.ok(start >= 0 && end > start, "locate the actual ControlComputer implementation");
      const callers = [...source.matchAll(/<ControlComputer\b[\s\S]*?\/>/g)].map(match => match[0]);
      assert.equal(callers.length, 2, "locate both actual App ControlComputer call sites");
      return prefix + source.slice(start, end) + `
        export { ControlComputer };
        export function controlEntries({ view, signedIn, auth, device, assistCode, targetDevice, serviceProfile, currentServiceVersion,
          updateActivity, journal, leaveControlFullscreen, setServerOpen, setAssistCode, setView, returnToDevices }) {
          return [${callers.join(",")}];
        }`;
    },
  }],
});
after(async () => { await server.close(); });
const [{ ControlComputer, controlEntries }, { SignalingHttpError }] = await Promise.all([
  server.ssrLoadModule("/src/App.tsx"),
  server.ssrLoadModule("/src/signaling.ts"),
]) as [{
  ControlComputer: (props: Record<string, unknown>) => ElementNode;
  controlEntries: (props: Record<string, unknown>) => ElementNode[];
}, { SignalingHttpError: new (status: number, message: string) => Error }];

function createHarness(options: { oneTimeCode?: boolean; failure?: Error } = {}) {
  const slots: { value?: any; current?: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  let cursor = 0;
  const props = {
    auth: { accessToken: "invalid-test-access" },
    signaling: {
      connectDevice: () => harness.connect(),
      joinCodeSession: () => harness.connect(),
      wsURL: () => "wss://unused.invalid",
      disconnect: async (sessionId: string, sessionToken: string) => {
        harness.calls.push("disconnect");
        harness.events.push({ action: "http.disconnect", sessionId, sessionToken });
        if (harness.httpDisconnectFails) throw new Error("synthetic_http_disconnect_failure");
      },
      iceConfiguration: async () => ({ iceServers: [] }),
      iceServers: async () => [],
    },
    controller: { id: "test-controller" },
    target: options.oneTimeCode ? undefined : { id: "test-target", note: "", deviceName: "Test device" },
    joinCode: options.oneTimeCode ? "31415926" : undefined,
    serviceProfile: "self-hosted",
    serviceVersion: null,
    onBack(notice: string) { harness.events.push({ action: "navigation.onBack", notice }); }, onActivity() {}, onRecord() {},
    onExitFullscreen() { harness.calls.push("exit-fullscreen"); harness.events.push({ action: "exit-fullscreen" }); },
    onOpenServiceSettings() { harness.calls.push("settings"); },
    onOpenConnectionDiagnostics() { harness.calls.push("diagnostics"); },
  };
  const harness = {
    calls: [] as string[],
    events: [] as Record<string, any>[],
    nextWindowTimer: 1,
    windowTimers: new Map<number, { callback: () => void; delay: number }>(),
    httpDisconnectFails: false,
    failOnRelease: false,
    releaseFailureTriggered: false,
    socket: null as { readyState: number; open(): void; message(data: string): void; onopen: (() => void) | null; onmessage: ((event: { data: string }) => void) | null; onclose: ((event: { code: number }) => void) | null } | null,
    peer: null as { sendInput(input: Record<string, unknown>): boolean; close(): void; onState(status: string): void; onRemoteStream(stream: unknown): void; presentationRevision: number; observePresentedVideoFrame(frameCount: number, revision: number): boolean } | null,
    async connect() {
      this.calls.push("connect");
      if (options.failure) throw options.failure;
      return { id: testSessionId, controllerToken: testSessionToken };
    },
    useRef(value: unknown) { const index = cursor++; slots[index] ??= { current: value }; return slots[index]; },
    useState(value: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof value === "function" ? value() : value };
      return [slots[index].value, (next: unknown) => {
        slots[index]!.value = typeof next === "function" ? next(slots[index]!.value) : next;
      }];
    },
    useCallback(callback: unknown) { const index = cursor++; slots[index] ??= { value: callback }; return slots[index]!.value; },
    useEffect(effect: () => unknown) { const index = cursor++; if (!slots[index]) { slots[index] = {}; effects.push(effect); } },
    render() { cursor = 0; bridge.current = harness; return ControlComputer(props); },
    async connectAndFail() {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => setTimeout(resolve, 5));
      return this.render();
    },
    async connectAndWaitForReady() {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(this.socket, "the real connect flow creates a signaling socket");
      return this.render();
    },
    takeWindowTimer(delay: number) {
      return [...this.windowTimers.entries()].find(([, timer]) => timer.delay === delay);
    },
    fireWindowTimer(delay: number) {
      const timer = this.takeWindowTimer(delay);
      assert.ok(timer, `the connect flow scheduled a ${delay}ms timer`);
      this.windowTimers.delete(timer[0]);
      timer[1].callback();
    },
    async connectAndReady() {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(this.socket, "the real connect flow creates a signaling socket");
      this.socket!.open();
      this.socket!.message(JSON.stringify({ type: "ready", sessionId: testSessionId, peerConnected: true }));
      return this.render();
    },
    async close(code: number) {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(typeof this.socket?.onclose, "function", "the real connect flow installs a socket close handler");
      this.socket!.onclose!({ code });
      return this.render();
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
  return node && typeof node === "object" && "props" in node ? text((node as ElementNode).props.children) : "";
}

function button(tree: ElementNode, label: string) {
  return elements(tree).find(element => element.type === "button" && text(element.props.children) === label);
}

test("replacement remote video streams require a new presented frame before the session is ready", async () => {
  const harness = createHarness();
  let tree = await harness.connectAndReady();
  harness.peer!.onState("connected");
  tree = harness.render();
  let screen = elements(tree).find(element => element.type === "remote-screen");
  assert.ok(screen);
  screen.props.videoRef.current = { srcObject: null };
  const initialStreamKey = screen.props.sessionKey as string;

  harness.peer!.onRemoteStream({ id: "first-video-stream" });
  tree = harness.render();
  screen = elements(tree).find(element => element.type === "remote-screen");
  assert.ok(screen);
  const firstStreamKey = screen.props.sessionKey as string;
  assert.notEqual(firstStreamKey, initialStreamKey);
  const staleFrameReadyCallback = screen.props.onFrameReady;
  staleFrameReadyCallback(firstStreamKey);
  tree = harness.render();
  assert.match(text(tree), /已连接，等待首帧/, "an old element frame cannot report the new stream ready");
  assert.equal(harness.peer!.observePresentedVideoFrame(1, harness.peer!.presentationRevision), true);
  staleFrameReadyCallback(firstStreamKey);
  tree = harness.render();
  assert.match(text(tree), /画面已就绪/);

  harness.peer!.onRemoteStream({ id: "replacement-video-stream" });
  tree = harness.render();
  screen = elements(tree).find(element => element.type === "remote-screen");
  assert.ok(screen);
  const replacementStreamKey = screen.props.sessionKey as string;
  assert.notEqual(replacementStreamKey, firstStreamKey);
  assert.match(text(tree), /已连接，等待首帧/);
  assert.equal(harness.events.filter(event => event.action === "peer.sendInput" && event.input.type === "release_all").length, 1, "replacing a stream releases remote inputs before readiness is cleared");

  staleFrameReadyCallback(firstStreamKey);
  tree = harness.render();
  assert.match(text(tree), /已连接，等待首帧/, "a late callback from the prior stream cannot restore readiness");

  screen = elements(tree).find(element => element.type === "remote-screen");
  assert.ok(screen);
  screen.props.onFrameReady(replacementStreamKey);
  tree = harness.render();
  assert.match(text(tree), /已连接，等待首帧/, "the replacement is not ready until its own stream frame arrives");
  assert.equal(harness.peer!.observePresentedVideoFrame(1, harness.peer!.presentationRevision), true);
  screen = elements(harness.render()).find(element => element.type === "remote-screen");
  assert.ok(screen);
  screen.props.onFrameReady(replacementStreamKey);
  tree = harness.render();
  assert.match(text(tree), /画面已就绪/, "the replacement stream becomes ready after its own frame callback");
});

test("same-account service closure offers settings only after disconnect and keeps manual reconnect", async () => {
  const harness = createHarness();
  const tree = await harness.close(1001);
  const settings = button(tree, "检查服务地址");
  assert.ok(settings);
  assert.ok(button(tree, "重新连接"));
  assert.equal(settings.props.type, "button");
  assert.deepEqual(harness.calls, ["connect", "disconnect", "peer.close", "socket.close", "exit-fullscreen"]);
  settings.props.onClick();
  assert.deepEqual(harness.calls, ["connect", "disconnect", "peer.close", "socket.close", "exit-fullscreen", "settings"]);
});

test("authentication rejection keeps manual reconnect without offering service settings", async () => {
  const harness = createHarness();
  const tree = await harness.close(1008);
  assert.equal(button(tree, "检查服务地址"), undefined);
  assert.ok(button(tree, "重新连接"));
});

test("one-time-code 404 suggests a service-address mismatch and opens settings", async () => {
  const harness = createHarness({ oneTimeCode: true, failure: new SignalingHttpError(404, "synthetic missing code") });
  const tree = await harness.connectAndFail();

  assert.match(text(tree), /两端服务地址不一致/);
  const settings = button(tree, "检查服务地址");
  assert.ok(settings, "one-time-code 404 exposes the service settings CTA");
  settings.props.onClick();
  assert.equal(harness.calls.at(-1), "settings", "CTA opens the existing service settings flow");
  assert.equal(harness.calls.filter(call => call === "connect").length, 1, "opening service settings does not retry the failed code");
  assert.match(text(harness.render()), /两端服务地址不一致/, "the failed join context remains visible when the settings dialog is opened");
});

test("one-time-code connection timeout offers settings without retrying the submitted code", async () => {
  const harness = createHarness({ oneTimeCode: true });
  await harness.connectAndWaitForReady();
  harness.fireWindowTimer(55_000);

  const failed = harness.render();
  assert.match(text(failed), /本次操控码已使用但未能建立连接/);
  assert.ok(button(failed, "返回输入新操控码"), "timeout keeps the explicit fresh-code path");
  const diagnostics = button(failed, "打开连接诊断");
  assert.ok(diagnostics, "timeout exposes the explicit connection diagnostics path");
  diagnostics.props.onClick();
  assert.equal(harness.calls.at(-1), "diagnostics", "opening diagnostics does not reconnect the submitted code");
  const settings = button(failed, "检查服务地址");
  assert.ok(settings, "one-time-code timeout exposes service diagnostics");
  settings.props.onClick();
  assert.equal(harness.calls.at(-1), "settings", "the CTA opens existing settings only");
  assert.equal(harness.calls.filter(call => call === "connect").length, 1, "settings never retries the submitted code");
});

test("a late one-time-code timeout after user exit is ignored by the generation guard", async () => {
  const harness = createHarness({ oneTimeCode: true });
  const waiting = await harness.connectAndWaitForReady();
  const timer = harness.takeWindowTimer(55_000);
  assert.ok(timer, "one-time-code connection schedules its bounded timeout");

  const back = button(waiting, "返回远程协助");
  assert.ok(back);
  back.props.onClick();
  timer[1].callback();

  const afterLateTimeout = harness.render();
  assert.equal(button(afterLateTimeout, "检查服务地址"), undefined);
  assert.doesNotMatch(text(afterLateTimeout), /本次操控码已使用但未能建立连接/);
  assert.equal(harness.calls.filter(call => call === "exit-fullscreen").length, 1);
});

for (const [description, failure, expectedSettings] of [
  ["network failure", new TypeError("synthetic network failure"), true],
  ["HTTP 503", new SignalingHttpError(503, "synthetic unavailable"), true],
  ["HTTP 500", new SignalingHttpError(500, "synthetic server failure"), true],
  ["HTTP 401", new SignalingHttpError(401, "synthetic unauthorized"), false],
  ["HTTP 429", new SignalingHttpError(429, "synthetic rate limit"), false],
] as const) {
  test(`one-time-code ${description} ${expectedSettings ? "offers" : "does not offer"} service settings`, async () => {
    const harness = createHarness({ oneTimeCode: true, failure });
    const tree = await harness.connectAndFail();
    assert.equal(Boolean(button(tree, "检查服务地址")), expectedSettings);
  });
}

test("terminal signaling replaces the stale recovery notice with a fixed session-end notice", async () => {
  const harness = createHarness();
  await harness.connectAndReady();
  harness.socket!.onclose!({ code: 1006 });
  assert.match(text(harness.render()), /连接暂时中断，正在尝试恢复/);

  harness.socket!.message(JSON.stringify({ type: "expired", sessionId: testSessionId }));
  const tree = harness.render();
  assert.match(text(tree), /本次连接授权已到期，远程输入已停止/);
  assert.doesNotMatch(text(tree), /连接暂时中断，正在尝试恢复/);
  assert.deepEqual(harness.calls, ["connect", "disconnect", "peer.close", "socket.close", "exit-fullscreen"]);
});

for (const [description, message] of [
  ["null", "null"],
  ["array", "[]"],
  ["object without type", JSON.stringify({ sessionId: testSessionId })],
] as const) {
  test(`invalid controller signaling ${description} uses normal disconnect cleanup`, async () => {
    const harness = createHarness();
    await harness.connectAndReady();
    harness.socket!.message(message);
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.deepEqual(harness.calls, ["connect", "disconnect", "peer.close", "socket.close", "exit-fullscreen"]);
    assert.equal(harness.events.filter(event => event.action === "peer.sendInput" && event.input.type === "release_all").length, 1);
    assert.equal(harness.events.filter(event => event.action === "socket.send" && event.message.type === "disconnect").length, 1);
  });
}

test("well-formed signaling for another session remains ignored", async () => {
  const harness = createHarness();
  await harness.connectAndReady();
  harness.socket!.message(JSON.stringify({ type: "ping", sessionId: "other-test-session" }));

  assert.deepEqual(harness.calls, ["connect"]);
  assert.equal(harness.events.filter(event => event.action === "peer.sendInput").length, 0);
  assert.equal(harness.events.filter(event => event.action === "socket.send" && event.message.type === "disconnect").length, 0);
});

for (const httpDisconnectFails of [false, true]) {
  test(`controller exit releases inputs and terminates signaling before cleanup${httpDisconnectFails ? " when HTTP fallback fails" : ""}`, async () => {
    const harness = createHarness();
    harness.httpDisconnectFails = httpDisconnectFails;
    const tree = await harness.connectAndReady();
    const oldPeer = harness.peer;
    const exit = button(tree, "返回我的设备");
    assert.ok(exit, "the mounted controller view exposes its normal exit button");
    exit.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 0));

    const back = harness.events.find(event => event.action === "navigation.onBack");
    assert.ok(String(back?.notice).includes(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE), "the parent route keeps a visible input-release recovery notice");
    oldPeer?.onState("failed");
    assert.equal(harness.events.filter(event => event.action === "peer.sendInput").length, 1, "a late old-peer state does not send another release");
    assert.equal(harness.events.filter(event => event.action === "navigation.onBack").length, 1, "a late old-peer state does not rewrite the return notice");

    const inputEvents = harness.events.filter(event => event.action === "peer.sendInput");
    assert.equal(inputEvents.length, 1, "exit releases held remote input exactly once");
    assert.equal(inputEvents[0]!.input.type, "release_all");
    assert.equal(inputEvents[0]!.input.sessionToken, testSessionToken);
    assert.equal(typeof inputEvents[0]!.input.ts, "number");

    const socketMessages = harness.events.filter(event => event.action === "socket.send").map(event => event.message);
    assert.deepEqual(socketMessages.map(message => message.type), ["authenticate", "ping", "disconnect"]);
    assert.equal(socketMessages[0]!.token, testSessionToken);
    assert.equal(socketMessages[1]!.sessionId, testSessionId);
    assert.equal(socketMessages[1]!.sessionToken, testSessionToken);
    assert.equal(socketMessages[2]!.sessionId, testSessionId);
    assert.equal(socketMessages[2]!.sessionToken, testSessionToken);

    const actionIndex = (action: string) => harness.events.findIndex(event => event.action === action);
    const disconnectMessageIndex = harness.events.findIndex(event => event.action === "socket.send" && event.message.type === "disconnect");
    const httpDisconnectIndex = actionIndex("http.disconnect");
    const peerCloseIndex = actionIndex("peer.close");
    const socketCloseIndex = actionIndex("socket.close");
    const backIndex = actionIndex("navigation.onBack");
    assert.ok(actionIndex("peer.sendInput") < disconnectMessageIndex, "held input is released before signaling termination");
    assert.ok(disconnectMessageIndex < httpDisconnectIndex, "WebSocket termination is sent before the HTTP fallback");
    assert.deepEqual(harness.events[httpDisconnectIndex], { action: "http.disconnect", sessionId: testSessionId, sessionToken: testSessionToken });
    assert.ok(httpDisconnectIndex < peerCloseIndex, "HTTP fallback runs before local peer cleanup");
    assert.ok(peerCloseIndex < socketCloseIndex, "the peer closes before its signaling socket");
    assert.ok(socketCloseIndex < backIndex, "navigation happens after local cleanup");
  });
}

test("synchronous peer failure during input release cannot reenter controller teardown", async () => {
  const harness = createHarness();
  harness.failOnRelease = true;
  const tree = await harness.connectAndReady();
  const oldPeer = harness.peer;
  const exit = button(tree, "返回我的设备");
  assert.ok(exit, "the mounted controller view exposes its normal exit button");
  exit.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));

  const back = harness.events.find(event => event.action === "navigation.onBack");
  assert.ok(String(back?.notice).includes(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE));
  oldPeer?.onState("failed");
  assert.ok(String(back?.notice).includes(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE), "late peer status cannot overwrite the visible release notice");

  const count = (action: string) => harness.events.filter(event => event.action === action).length;
  assert.equal(count("peer.sendInput"), 1, "the reentrant failure cannot duplicate release_all");
  assert.equal(count("http.disconnect"), 1, "the HTTP fallback is invoked exactly once");
  assert.equal(count("peer.close"), 1, "the peer closes exactly once");
  assert.equal(count("socket.close"), 1, "the signaling socket closes exactly once");
  assert.equal(count("navigation.onBack"), 1, "the exit navigates exactly once");
  const disconnectMessageIndex = harness.events.findIndex(event => event.action === "socket.send" && event.message.type === "disconnect");
  const httpDisconnectIndex = harness.events.findIndex(event => event.action === "http.disconnect");
  assert.ok(disconnectMessageIndex >= 0, "the WebSocket terminal message is sent despite the peer callback");
  assert.ok(disconnectMessageIndex < httpDisconnectIndex);
  assert.ok(httpDisconnectIndex < harness.events.findIndex(event => event.action === "peer.close"));
  assert.ok(harness.events.findIndex(event => event.action === "peer.close") < harness.events.findIndex(event => event.action === "socket.close"));
  assert.ok(harness.events.findIndex(event => event.action === "socket.close") < harness.events.findIndex(event => event.action === "navigation.onBack"));
});

test("both App connection modes supply a working service-settings callback", () => {
  const calls: unknown[] = [];
  const entries = controlEntries({
    view: "Remote Assist", signedIn: true,
    auth: { user: { id: "test-user" } }, device: { id: "test-controller" },
    assistCode: "00000000", targetDevice: { id: "test-target" },
    serviceProfile: "self-hosted", currentServiceVersion: null,
    updateActivity() {}, journal: { add() {} }, setAssistCode() {}, setView() {}, returnToDevices() {},
    leaveControlFullscreen() { calls.push("exit-fullscreen"); },
    setServerOpen(value: boolean) { calls.push(value); },
  });
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(typeof entry.props.onOpenServiceSettings, "function");
    entry.props.onOpenServiceSettings();
  }
  assert.deepEqual(calls, ["exit-fullscreen", true, "exit-fullscreen", true]);
});
