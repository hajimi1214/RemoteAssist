import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import { VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS } from "./videoStallRecovery.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
const bridgeKey = Symbol.for("remoteassist.assistJoinRecovery.test");
const bridge: { current?: ReturnType<typeof createHarness>; controls?: Record<string, any> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const hooks = `const current = () => globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].current;
  export const useRef = value => current().useRef(value);
  export const useState = value => current().useState(value);
  export const useCallback = (callback, dependencies) => current().useCallback(callback, dependencies);
  export const useEffect = effect => current().useEffect(effect);`;
const jsx = `const element = (type, props) => ({ type, props: props ?? {} });
  export const Fragment = Symbol.for("assist-join-test.fragment");
  export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
const prefix = `import { useState, useRef, useCallback, useEffect } from "react";
  import { ManualFileTransfer } from "./ManualFileTransferPanel";
  import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload.ts";
  import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming.ts";
  import { recoveryOperationLiveRegion } from "./recoveryOperationStatus.ts";
  import { InputNoticeLifetime, shouldAnnounceInputReleaseNotice } from "./inputNoticeLifetime.ts";
  import { SignalingHttpError } from "./signaling.ts";
  import { authErrorSuggestsServiceSettings } from "./authErrorMessage.ts";
  import { canOfferDeviceReauthentication, canOfferOneTimeCodeReauthentication } from "./connectionReauthentication.ts";
  import { friendlyError, isRemoteFrameReady, remoteConnectionLabel, connectionRouteLabel, connectionCloseNotice, connectionResumeFailureNotice, shouldOfferConnectionDiagnostics, transportFailure } from "./ux.ts";
  import { runIfCurrentGeneration } from "./sessionLifecycle.ts";
  import { beginFirstFrameTiming } from "./firstFrameTiming.ts";
  import { VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS, VideoPlaybackRetryGate, canDismissVideoStallRecovery, canRecoverFromPresentedVideoFrame, restartVideoPlayback, videoStallFailureNotice, videoStallFrameOutcome, watchPostFirstFrameVideoStall } from "./videoStallRecovery.ts";
  import { FIRST_FRAME_WAIT_NOTICE_DELAY_MS, firstFrameWaitAttemptKey, shouldShowFirstFrameWaitNotice } from "./firstFrameWaitNotice.ts";
  import { PEER_READY_WAIT_NOTICE_DELAY_MS, peerReadyWaitAttemptKey, shouldShowPeerReadyWaitNotice } from "./peerReadyWaitNotice.ts";
  import { shouldClearRecoveryOnSessionEnd } from "./recoveryCenterModel.ts";
  const signaling = { joinCodeSession: (...args) => globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].current.join(...args),
    connectDevice: (...args) => globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].current.join(...args) };
  const loadWebRtcModule = async () => ({ ControllerPeer: class {} });
  const readQualityPreference = () => "auto";
  const appVersion = "test-version";
  const createSessionRecorder = () => ({ finish() {}, targetName() {} });
  const StatusMessage = "status-message", RemoteScreen = "remote-screen", ConnectionDiagnostics = "connection-diagnostics", RecoveryCenter = "recovery-center";
  class WheelDeltaAccumulator { reset() {} sample() { return undefined; } }
  class RelativeMouseFrameQueue { constructor(send) { this.send = send; } push(dx, dy) { return this.send(dx, dy); } flush() { return true; } reset() {} }
  const shouldOfferQueueEconomyAction = () => false;
  const watchVideoPlaybackProgress = (_video, _onProgress) => () => {};
  const watchVideoFrameCallbackSilence = () => ({ stop() {}, noteCallback() {} });
  const requestVideoPresentationCallback = () => undefined;
  const cancelVideoPresentationCallback = () => {};
  const isCurrentVideoPresentation = () => true;
  class VideoPresentationWindow { add() { return undefined; } reset() {} }
  const window = { clearTimeout, setTimeout, addEventListener() {}, removeEventListener() {} };
  const document = { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} };
`;

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "assist-join-recovery-test-seam",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("react")) return `\0assist-join-test:${source}`;
      if (source === "./ManualFileTransferPanel") return "\0assist-join-test:ManualFileTransferPanel";
      return null;
    },
    load(id) {
      if (id === "\0assist-join-test:react") return hooks;
      if (id.startsWith("\0assist-join-test:react/jsx")) return jsx;
      if (id === "\0assist-join-test:ManualFileTransferPanel") return "export const ManualFileTransfer = null;";
      return null;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;
      const start = source.indexOf("function ControlComputer(");
      const end = source.indexOf("type StoredAuth", start);
      assert.ok(start >= 0 && end > start, "locate the actual ControlComputer implementation");
      const controls = `globalThis[Symbol.for("remoteassist.assistJoinRecovery.test")].controls = {
        handleRemoteVideoTrackLifecycleState, markVideoRecoverySucceeded, retryStalledVideoPlayback, updateVideoStallRecovery, setStatus, setSession, setFrameReadySessionId, setVideoStallRecovery, sessionRef, videoRef, videoStallWatcherRef, testWindow: window
      };`;
      const implementation = source.slice(start, end).replace("\n  return (", `\n  ${controls}\n  return (`);
      return prefix + implementation + "\nexport { ControlComputer };";
    },
  }],
});
after(async () => { await server.close(); });
const { ControlComputer } = await server.ssrLoadModule("/src/App.tsx") as {
  ControlComputer: (props: Record<string, unknown>) => ElementNode;
};
const { SignalingHttpError } = await server.ssrLoadModule("/src/signaling.ts");

function createHarness(failure: Error, joinCode: string | null = "00000000") {
  const slots: { value?: any; current?: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  let cursor = 0;
  let requests = 0;
  let settings = 0;
  let reauthentications = 0;
  const props = {
    auth: { accessToken: "synthetic-invalid-access-token" },
    signaling: {
      connectDevice: () => harness.join(),
      joinCodeSession: () => harness.join(),
      wsURL: () => "wss://unused.invalid",
      disconnect: async () => undefined,
      iceServers: async () => [],
    },
    controller: { id: "invalid-controller" },
    joinCode: joinCode ?? undefined,
    target: joinCode ? undefined : { id: "invalid-device", note: "", deviceName: "Test device" },
    serviceProfile: "public-https",
    serviceVersion: null,
    onBack() {}, onExitFullscreen() {}, onActivity() {}, onRecord() {},
    onOpenServiceSettings() { settings++; },
    onReauthenticate() { reauthentications++; return Promise.resolve(true); },
  };
  const harness = {
    get requests() { return requests; },
    get settings() { return settings; },
    get reauthentications() { return reauthentications; },
    async join() { requests++; throw failure; },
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
    async mount() {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => setTimeout(resolve, 0));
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

function settingsAction(tree: ElementNode) {
  return elements(tree).find(element => element.type === "button" && text(element.props.children) === "检查服务地址");
}

test("manual playback retry stays pending until a presented frame confirms recovery", async () => {
  const harness = createHarness(new Error("unused synthetic join failure"));
  harness.render();
  let controls = bridge.controls!;
  const activeSession = { id: "session-1", controllerToken: "test-token" };
  controls.sessionRef.current = activeSession;
  controls.videoRef.current = { srcObject: {} as MediaStream, pause() {}, play: () => Promise.resolve() };
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  controls.testWindow.setTimeout = (callback: () => void) => {
    const handle = ++nextTimer;
    timers.set(handle, callback);
    return handle;
  };
  controls.testWindow.clearTimeout = (handle: number) => { timers.delete(handle); };
  controls.setSession(activeSession);
  controls.setStatus("connected");
  controls.updateVideoStallRecovery("frozen");
  harness.render();
  controls = bridge.controls!;

  await controls.retryStalledVideoPlayback();
  let tree = harness.render();
  assert.match(text(tree), /正在按你的请求恢复视频播放；等待首个新画面。/);
  assert.ok(elements(tree).some(element => element.type === "button" && text(element.props.children) === "等待新画面…" && element.props.disabled));
  const firstFrameDeadline = timers.entries().next().value as [number, () => void] | undefined;
  assert.ok(firstFrameDeadline);
  timers.delete(firstFrameDeadline[0]);
  firstFrameDeadline[1]();
  tree = harness.render();
  assert.match(text(tree), /手动重试播放后仍未收到新画面/);
  const retryAction = elements(tree).find(element => element.type === "button" && text(element.props.children) === "手动重试播放");
  assert.ok(retryAction, "timeout keeps a manual retry available");
  await retryAction.props.onClick();
  tree = harness.render();
  assert.match(text(tree), /正在按你的请求恢复视频播放；等待首个新画面。/);

  controls.markVideoRecoverySucceeded(activeSession.id);
  tree = harness.render();
  assert.match(text(tree), /远程画面已恢复。/);
  assert.equal(elements(tree).find(element => element.type === "button" && text(element.props.children) === "手动重试播放"), undefined);
  controls.updateVideoStallRecovery(null);
});

test("remote track resume waits for a presented frame and keeps manual recovery available", () => {
  const harness = createHarness(new Error("unused synthetic join failure"));
  harness.render();
  let controls = bridge.controls!;
  const activeSession = { id: "session-resume", controllerToken: "test-token" };
  controls.sessionRef.current = activeSession;
  controls.setSession(activeSession);
  controls.setStatus("connected");
  controls.setFrameReadySessionId(activeSession.id);
  harness.render();
  controls = bridge.controls!;

  let watcherState = "pending";
  let resumeCalls = 0;
  controls.videoStallWatcherRef.current = {
    getState: () => watcherState,
    reportResume() { watcherState = "clear"; resumeCalls++; },
    stop() {},
  };
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  let nextTimer = 0;
  controls.testWindow.setTimeout = (callback: () => void, delayMs: number) => {
    const handle = ++nextTimer;
    timers.set(handle, { callback, delayMs });
    return handle;
  };
  controls.testWindow.clearTimeout = (handle: number) => { timers.delete(handle); };
  controls.updateVideoStallRecovery("frozen");
  controls.handleRemoteVideoTrackLifecycleState(activeSession.id, "unmuted", true);

  let tree = harness.render();
  controls = bridge.controls!;
  assert.equal(resumeCalls, 1);
  assert.match(text(tree), /远程视频轨道已恢复，正在等待实际显示的新画面。/);
  const frameDeadline = timers.entries().next().value as [number, { callback: () => void; delayMs: number }] | undefined;
  assert.ok(frameDeadline);
  assert.equal(frameDeadline[1].delayMs, VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS);

  timers.delete(frameDeadline[0]);
  frameDeadline[1].callback();
  tree = harness.render();
  controls = bridge.controls!;
  assert.match(text(tree), /检测到视频暂时未前进/);
  assert.ok(elements(tree).some(element => element.type === "button" && text(element.props.children) === "手动重试播放"));

  controls.markVideoRecoverySucceeded(activeSession.id);
  tree = harness.render();
  assert.match(text(tree), /远程画面已恢复。/);
});

for (const [label, failure] of [
  ["network failure", new TypeError("synthetic network failure")],
  ["timeout", Object.assign(new Error("synthetic timeout"), { name: "TimeoutError" })],
  ["HTTP timeout", new SignalingHttpError(408, "synthetic timeout")],
  ["server failure", new SignalingHttpError(503, "synthetic server failure")],
] as const) {
  test(`one-time-code ${label} lets the user open settings without retrying the code`, async () => {
    const harness = createHarness(failure);
    const action = settingsAction(await harness.mount());
    assert.ok(action, "service settings should be available after the join request fails");
    assert.equal(action.props.type, "button");
    action.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual({ settings: harness.settings, requests: harness.requests }, { settings: 1, requests: 1 });
  });
}

for (const [label, failure] of [
  ["invalid request", new SignalingHttpError(400, "synthetic invalid request")],
  ["unclassified failure", new Error("synthetic failure")],
] as const) {
  test(`one-time-code ${label} does not offer changing the service address`, async () => {
    const harness = createHarness(failure);
    assert.equal(settingsAction(await harness.mount()), undefined);
  });
}

test("one-time-code 404 lets the user check the service address without retrying the used code", async () => {
  const harness = createHarness(new SignalingHttpError(404, "synthetic invalid code"));
  const action = settingsAction(await harness.mount());
  assert.ok(action, "404 can mean the two sides selected different services");
  action.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ settings: harness.settings, requests: harness.requests }, { settings: 1, requests: 1 });
});

test("one-time-code HTTP 401 offers reauthentication without retrying the used code", async () => {
  const harness = createHarness(new SignalingHttpError(401, "synthetic unauthorized"));
  const tree = await harness.mount();
  const action = elements(tree).find(element => element.type === "button" && text(element.props.children) === "退出并重新登录");
  assert.ok(action, "HTTP 401 offers an explicit login recovery action");
  assert.equal(settingsAction(tree), undefined);
  action.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ settings: harness.settings, requests: harness.requests, reauthentications: harness.reauthentications }, { settings: 0, requests: 1, reauthentications: 1 });
});

test("same-account device network failure offers settings without retrying the connection", async () => {
  const harness = createHarness(new TypeError("synthetic network failure"), null);
  const tree = await harness.mount();
  const action = settingsAction(tree);
  assert.ok(action, "service settings should be available after a device network failure");
  assert.equal(action.props.type, "button");
  assert.ok(elements(tree).some(element => element.type === "button" && text(element.props.children) === "重新连接"));
  action.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ settings: harness.settings, requests: harness.requests }, { settings: 1, requests: 1 });
});

test("an invalid same-account device does not offer changing the service address", async () => {
  const harness = createHarness(new SignalingHttpError(404, "synthetic invalid device"), null);
  const tree = await harness.mount();
  assert.equal(settingsAction(tree), undefined);
  assert.ok(elements(tree).some(element => element.type === "button" && text(element.props.children) === "重新连接"));
});
