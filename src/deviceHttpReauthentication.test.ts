import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
const bridgeKey = Symbol.for("remoteassist.deviceHttpReauthentication.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const hooks = `const current = () => globalThis[Symbol.for("remoteassist.deviceHttpReauthentication.test")].current;
  export const useRef = value => current().useRef(value);
  export const useState = value => current().useState(value);
  export const useCallback = (callback, dependencies) => current().useCallback(callback, dependencies);
  export const useEffect = effect => current().useEffect(effect);`;
const jsx = `const element = (type, props, key) => ({ type, props: props ?? {}, key });
  export const Fragment = Symbol.for("device-http-reauthentication.fragment");
  export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
const prefix = `import { useState, useRef, useCallback, useEffect } from "react";
  import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload.ts";
  import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming.ts";
  import { recoveryOperationLiveRegion } from "./recoveryOperationStatus.ts";
  import { SignalingHttpError } from "./signaling.ts";
  import { authErrorSuggestsServiceSettings } from "./authErrorMessage.ts";
  import { friendlyError, isRemoteFrameReady, remoteConnectionLabel, connectionRouteLabel, connectionCloseNotice, connectionResumeFailureNotice, shouldOfferConnectionDiagnostics, transportFailure } from "./ux.ts";
  import { runIfCurrentGeneration } from "./sessionLifecycle.ts";
  import { beginFirstFrameTiming, bindFirstFrameTiming, markFirstFramePresented } from "./firstFrameTiming.ts";
  import { VideoPlaybackRetryGate, videoStallFailureNotice, videoStallFrameOutcome, watchPostFirstFrameVideoStall } from "./videoStallRecovery.ts";
  import { InputNoticeLifetime, shouldAnnounceInputReleaseNotice } from "./inputNoticeLifetime.ts";
  import { FIRST_FRAME_WAIT_NOTICE_DELAY_MS, firstFrameWaitAttemptKey, shouldShowFirstFrameWaitNotice } from "./firstFrameWaitNotice.ts";
  import { PEER_READY_WAIT_NOTICE_DELAY_MS, peerReadyWaitAttemptKey, shouldShowPeerReadyWaitNotice } from "./peerReadyWaitNotice.ts";
  import { shouldSuggestServiceSettingsAfterClose } from "./joinServiceRecovery.ts";
  import { canOfferDeviceReauthentication, canOfferOneTimeCodeReauthentication } from "./connectionReauthentication.ts";
  import { shouldClearRecoveryOnSessionEnd } from "./recoveryCenterModel.ts";
  import { DIRECT_HOST_SIGNALING_RECOVERY_MS, retrySignalingResume, waitForDirectHostResume } from "./directHostWebSocketRecovery.ts";
  const current = () => globalThis[Symbol.for("remoteassist.deviceHttpReauthentication.test")].current;
  const signaling = { connectDevice: () => current().connect(), joinCodeSession: () => current().connect(), wsURL: () => "wss://unused.invalid",
    iceConfiguration: async () => ({ iceServers: [] }),
    disconnect: async () => { current().calls.push("disconnect"); } };
  class WebSocket { constructor() { current().socket = this; } close() { current().calls.push("socket.close"); } }
  class ControllerPeer { setPresentationVisible(_visible) {} close() { current().calls.push("peer.close"); } }
  const loadWebRtcModule = async () => ({ ControllerPeer });
  const readQualityPreference = () => "auto";
  const appVersion = "test-version";
  const createSessionRecorder = () => ({ finish() {}, targetName() {} });
  const StatusMessage = "status-message", RemoteScreen = "remote-screen", ConnectionDiagnostics = "connection-diagnostics", ManualFileTransfer = "manual-file-transfer", RecoveryCenter = "recovery-center";
  class WheelDeltaAccumulator { reset() {} sample() { return undefined; } }
  class RelativeMouseFrameQueue { constructor(send) { this.send = send; } push(dx, dy) { return this.send(dx, dy); } flush() { return true; } reset() {} }
  const shouldOfferQueueEconomyAction = () => false;
  const watchVideoPlaybackProgress = (_video, _onProgress) => () => {};
  const watchVideoFrameCallbackSilence = () => ({ stop() {}, noteCallback() {} });
  const requestVideoPresentationCallback = () => undefined;
  const cancelVideoPresentationCallback = () => {};
  const isCurrentVideoPresentation = () => true;
  class VideoPresentationWindow { add() { return undefined; } reset() {} }
  const window = {
    clearTimeout() {},
    setTimeout(callback, delay) { if (delay === 0) queueMicrotask(callback); return 1; },
    addEventListener() {}, removeEventListener() {},
  };
  const setTimeout = window.setTimeout;
  const clearTimeout = window.clearTimeout;
  const document = { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} };
`;

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "device-http-reauthentication-test-seam",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith("react")) return `\0device-http-reauth-test:${source}`;
      return null;
    },
    load(id) {
      if (id === "\0device-http-reauth-test:react") return hooks;
      if (id.startsWith("\0device-http-reauth-test:react/jsx")) return jsx;
      return null;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;
      const start = source.indexOf("function ControlComputer(");
      const end = source.indexOf("type StoredAuth", start);
      assert.ok(start >= 0 && end > start, "locate the real ControlComputer implementation");
      return prefix + source.slice(start, end) + "\nexport { ControlComputer };";
    },
  }],
});
after(async () => { await server.close(); });
const [{ ControlComputer }, { SignalingHttpError }] = await Promise.all([
  server.ssrLoadModule("/src/App.tsx"),
  server.ssrLoadModule("/src/signaling.ts"),
]) as [{ ControlComputer: (props: Record<string, unknown>) => ElementNode }, { SignalingHttpError: new (status: number, message: string) => Error }];

function createHarness(failure: Error, oneTimeCodeSession = false) {
  const slots: { value?: any; current?: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  let cursor = 0;
  let reauthenticationCalls = 0;
  const harness = {
    calls: [] as string[],
    socket: null as { onclose: ((event: { code: number }) => void) | null } | null,
    get reauthenticationCalls() { return reauthenticationCalls; },
    props: {
      auth: { accessToken: "synthetic-invalid-access-token" },
      signaling: {
        connectDevice: () => harness.connect(),
        joinCodeSession: () => harness.connect(),
        wsURL: () => "wss://unused.invalid",
        disconnect: async () => { harness.calls.push("disconnect"); },
        iceServers: async () => [],
      },
      controller: { id: "synthetic-controller" },
      target: oneTimeCodeSession ? undefined : { id: "synthetic-device", note: "", deviceName: "Synthetic device" },
      joinCode: oneTimeCodeSession ? "31415926" : undefined,
      serviceProfile: "self-hosted",
      serviceVersion: null,
      onBack() {}, onActivity() {}, onRecord() {}, onExitFullscreen() {}, onOpenServiceSettings() {},
      async onReauthenticate() { reauthenticationCalls++; return false; },
    },
    async connect() {
      this.calls.push("connect");
      throw failure;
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
    render() { cursor = 0; bridge.current = harness; return ControlComputer(harness.props); },
    async mount() {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => globalThis.setTimeout(resolve, 10));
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

function reauthenticateButton(tree: ElementNode): ElementNode | undefined {
  return elements(tree).find(element => element.type === "button" && text(element.props.children) === "退出并重新登录");
}

async function settle(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

test("same-account HTTP 401 offers explicit reauthentication and failed credential clear can retry without reconnecting", async () => {
  const harness = createHarness(new SignalingHttpError(401, "synthetic unauthorized"));
  let tree = await harness.mount();
  assert.ok(reauthenticateButton(tree), "same-account device denial should show the explicit re-login action");
  assert.deepEqual(harness.calls, ["connect"], "the initial failed connection must not retry automatically");

  reauthenticateButton(tree)!.props.onClick();
  await settle();
  tree = harness.render();
  assert.equal(harness.reauthenticationCalls, 1);
  assert.ok(reauthenticateButton(tree), "failed local credential clearing leaves the action available for retry");
  assert.match(text(tree), /无法安全清除本机登录凭据/);
  assert.deepEqual(harness.calls, ["connect"], "clicking re-login must not call connect again");

  reauthenticateButton(tree)!.props.onClick();
  await settle();
  assert.equal(harness.reauthenticationCalls, 2);
  assert.deepEqual(harness.calls, ["connect"]);
});

test("one-time-code HTTP 401 offers reauthentication without retrying the used code", async () => {
  const harness = createHarness(new SignalingHttpError(401, "synthetic unauthorized"), true);
  const tree = await harness.mount();

  const action = reauthenticateButton(tree);
  assert.ok(action, "one-time-code HTTP 401 should show the explicit re-login action");
  action.props.onClick();
  await settle();
  assert.equal(harness.reauthenticationCalls, 1);
  assert.deepEqual(harness.calls, ["connect"]);
});

test("HTTP 403, 404, and network errors do not offer device reauthentication", async () => {
  for (const failure of [
    new SignalingHttpError(403, "synthetic forbidden"),
    new SignalingHttpError(404, "synthetic missing resource"),
    new TypeError("synthetic network failure"),
  ]) {
    const harness = createHarness(failure);
    const tree = await harness.mount();
    assert.equal(reauthenticateButton(tree), undefined, failure.message);
    assert.deepEqual(harness.calls, ["connect"]);
  }
});
