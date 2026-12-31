import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import { shouldOfferConnectionDiagnostics } from "./ux.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
type PeerCallbacks = { onFailure(reason: string): void; onConnectionStatus(status: string): void };
const bridgeKey = Symbol.for("remoteassist.connectionFailureDiagnostics.test");
const bridge: { current?: ReturnType<typeof createHarness> } = {};
(globalThis as Record<symbol, unknown>)[bridgeKey] = bridge;
after(() => { delete (globalThis as Record<symbol, unknown>)[bridgeKey]; });

const hooks = `const current = () => globalThis[Symbol.for("remoteassist.connectionFailureDiagnostics.test")].current;
  export const useRef = value => current().useRef(value);
  export const useState = value => current().useState(value);
  export const useCallback = (callback, dependencies) => current().useCallback(callback, dependencies);
  export const useEffect = effect => current().useEffect(effect);`;
const jsx = `const element = (type, props) => ({ type, props: props ?? {} });
  export const Fragment = Symbol.for("connection-failure-diagnostics.fragment");
  export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
const prefix = `import { useState, useRef, useCallback, useEffect } from "react";
  import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload.ts";
  import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming.ts";
  import { recoveryOperationLiveRegion } from "./recoveryOperationStatus.ts";
  import { SignalingHttpError } from "./signaling.ts";
  import { authErrorSuggestsServiceSettings } from "./authErrorMessage.ts";
  import { friendlyError, isRemoteFrameReady, remoteConnectionLabel, connectionRouteLabel,
    connectionCloseNotice, connectionResumeFailureNotice, transportFailure, shouldOfferConnectionDiagnostics } from "./ux.ts";
  import { runIfCurrentGeneration } from "./sessionLifecycle.ts";
  import { beginFirstFrameTiming, bindFirstFrameTiming, markFirstFramePresented } from "./firstFrameTiming.ts";
  import { VideoPlaybackRetryGate, videoStallFailureNotice, videoStallFrameOutcome, watchPostFirstFrameVideoStall } from "./videoStallRecovery.ts";
  import { InputNoticeLifetime, shouldAnnounceInputReleaseNotice } from "./inputNoticeLifetime.ts";
  import { FIRST_FRAME_WAIT_NOTICE_DELAY_MS, firstFrameWaitAttemptKey, shouldShowFirstFrameWaitNotice } from "./firstFrameWaitNotice.ts";
  import { PEER_READY_WAIT_NOTICE_DELAY_MS, peerReadyWaitAttemptKey, shouldShowPeerReadyWaitNotice } from "./peerReadyWaitNotice.ts";
  import { shouldSuggestServiceSettingsAfterClose } from "./joinServiceRecovery.ts";
  import { canOfferDeviceReauthentication, canOfferOneTimeCodeReauthentication } from "./connectionReauthentication.ts";
  import { controlSessionEndNotice } from "./controlSessionEndNotice.ts";
  import { shouldClearRecoveryOnSessionEnd } from "./recoveryCenterModel.ts";
  const current = () => globalThis[Symbol.for("remoteassist.connectionFailureDiagnostics.test")].current;
  const pendingGuestServiceContinuationReason = { current: null };
  const signaling = { connectDevice: () => current().connect(), joinCodeSession: () => current().connect(),
    iceConfiguration: async () => ({ iceServers: [] }),
    wsURL: () => "wss://unused.invalid", disconnect: async () => { current().calls.push("http.disconnect"); } };
  class WebSocket {
    static OPEN = 1;
    readyState = 0;
    onmessage = null; onclose = null;
    constructor() { current().socket = this; }
    close() { current().calls.push("socket.close"); }
  }
  class ControllerPeer {
    constructor(_id, _token, _socket, _iceServers, callbacks) { current().peerCallbacks = callbacks; }
    setPresentationVisible(_visible) {}
    sendInput() { current().calls.push("input.release"); return true; }
    close() { current().calls.push("peer.close"); }
  }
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
  const window = { addEventListener() {}, removeEventListener() {}, clearTimeout() {}, setTimeout: () => 1 };
  const document = { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} };
`;

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "connection-failure-diagnostics-test-seam",
    enforce: "pre",
    resolveId(source) { return source.startsWith("react") ? `\0failure-diagnostics:${source}` : null; },
    load(id) {
      if (id === "\0failure-diagnostics:react") return hooks;
      if (id.startsWith("\0failure-diagnostics:react/jsx")) return jsx;
      return null;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;
      const start = source.indexOf("function ControlComputer(");
      const end = source.indexOf("type StoredAuth", start);
      assert.ok(start >= 0 && end > start, "locate the actual controller implementation");
      const callers = [...source.matchAll(/<ControlComputer\b[\s\S]*?\/>/g)].map(match => match[0]);
      assert.equal(callers.length, 2, "exercise both actual App controller call sites");
      return prefix + source.slice(start, end) + `
        export { ControlComputer };
        export function controlEntries({ view, signedIn, auth, device, assistCode, targetDevice, currentServiceAddress,
          serviceProfile, currentServiceVersion, updateActivity, journal, leaveControlFullscreen,
          setServerOpen, setAssistCode, setAssistCodeDiagnosticReturn, setDeviceDiagnosticReturn, setView,
           setPromptForNewAssistCode, returnToDevices, reauthenticateAfterDeviceRejection, navigate,
           captureSessionDiagnosticSnapshot = () => {}, preserveSessionFailure = () => {} }) {
          return [${callers.join(",")}].filter(Boolean);
        }`;
    },
  }],
});
after(async () => { await server.close(); });
const [{ ControlComputer, controlEntries }, { SignalingHttpError }] = await Promise.all([
  server.ssrLoadModule("/src/App.tsx"), server.ssrLoadModule("/src/signaling.ts"),
]) as [{
  ControlComputer(props: Record<string, unknown>): ElementNode;
  controlEntries(props: Record<string, unknown>): ElementNode[];
}, { SignalingHttpError: new (status: number, message: string) => Error }];

function createHarness(oneTimeCode = true, failure?: Error) {
  const slots: { value?: any; current?: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  let cursor = 0;
  const calls: string[] = [];
  const navigations: unknown[][] = [];
  const entry = controlEntries({
    view: "Remote Assist", signedIn: true,
    auth: { accessToken: "invalid-test-access", user: { id: "test-user" } },
    device: { id: "test-controller" },
    assistCode: "31415926",
    targetDevice: { id: "test-device", deviceName: "Test device", note: "" },
    serviceProfile: "self-hosted", currentServiceVersion: null,
    currentServiceAddress: "https://assist.example.test",
    updateActivity() {}, journal: { add() {} }, setServerOpen() {},
    setAssistCode(value: string | null) { calls.push(value === null ? "assist-code-cleared" : "assist-code-set"); },
    setAssistCodeDiagnosticReturn(value: unknown) { calls.push(value ? "code-return-intent" : "code-return-intent-cleared"); },
    setDeviceDiagnosticReturn(value: unknown) { calls.push(value ? "device-return-intent" : "device-return-intent-cleared"); },
    captureSessionDiagnosticSnapshot() { calls.push("capture-diagnostic-snapshot"); },
    preserveSessionFailure() { calls.push("preserve-session-failure"); },
    setView() {},
    returnToDevices() {}, reauthenticateAfterDeviceRejection: async () => false,
    setPromptForNewAssistCode(value: boolean) { calls.push(`prompt-new-code:${value}`); },
    leaveControlFullscreen() { calls.push("exit-fullscreen"); },
    navigate(...args: unknown[]) { navigations.push(args); },
  })[oneTimeCode ? 0 : 1]!;
  const harness = {
    calls, navigations,
    peerCallbacks: null as PeerCallbacks | null,
    socket: null as { onclose: ((event: { code: number }) => void) | null; onmessage: ((event: { data: string }) => void) | null } | null,
    async connect() {
      calls.push("connect");
      if (failure) throw failure;
      return { id: "test-diagnostics-session", controllerToken: "invalid-test-controller-token" };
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
    render() { cursor = 0; bridge.current = harness; return ControlComputer(entry.props); },
    async mount() {
      this.render();
      effects.forEach(effect => effect());
      await new Promise(resolve => setTimeout(resolve, 5));
      return this.render();
    },
    failTransport(reason: string) {
      assert.ok(this.peerCallbacks, "a joined session has peer callbacks");
      this.peerCallbacks.onFailure(reason);
      // WebRTC reports a terminal status after its specific failure reason.
      this.peerCallbacks.onConnectionStatus("failed");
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

test("supported transport and display-cutover failures offer diagnostics", () => {
  for (const reason of ["negotiation_timeout", "negotiation_failed", "media_network_failed", "display_switch_failed", "connection_lost",
    "heartbeat_timeout", "signaling_unavailable", "signaling_overload", "signaling_congested", "input_channel_closed", "input_channel_failed", "input_delivery_failed"]) {
    assert.equal(shouldOfferConnectionDiagnostics(reason), true, reason);
  }
  for (const reason of ["", "unknown", "input_authorization_lost", "input_congested", "rejected", "expired", "Session ended", "negotiation_failed-extra"]) {
    assert.equal(shouldOfferConnectionDiagnostics(reason), false, reason || "empty reason");
  }
});

for (const oneTimeCode of [true, false]) {
  for (const reason of ["negotiation_timeout", "negotiation_failed", "media_network_failed", "display_switch_failed", "connection_lost",
    "heartbeat_timeout", "signaling_unavailable", "signaling_overload", "signaling_congested", "input_channel_closed", "input_channel_failed", "input_delivery_failed"]) {
    test(`${oneTimeCode ? "one-time code" : "same-account"} ${reason} opens connection diagnostics without reconnecting`, async () => {
      const harness = createHarness(oneTimeCode);
      const active = await harness.mount();
      assert.equal(button(active, "打开连接诊断"), undefined, "active sessions do not expose the ended-session action");
      const ended = harness.failTransport(reason);
      assert.ok(harness.calls.includes("peer.close"), "local cleanup completes before the action appears");
      const action = button(ended, "打开连接诊断");
      assert.ok(action, "the specific transport failure exposes diagnostics");
      assert.equal(action.props.type, "button");
      if (oneTimeCode) {
        assert.ok(button(ended, "返回输入新操控码"), "a consumed code can only return to a new-code flow");
        assert.equal(button(ended, "重新连接"), undefined, "the consumed one-time code is not retried");
      }
      const connectCallsBefore = harness.calls.filter(call => call === "connect").length;
      const disconnectCallsBefore = harness.calls.filter(call => call === "http.disconnect").length;
      action.props.onClick();
      assert.deepEqual(harness.navigations, [["Settings", "connection"]], "the actual App callback targets connection diagnostics");
      assert.ok(harness.calls.includes("exit-fullscreen"), "the App exits the controller fullscreen view before diagnostics");
      if (oneTimeCode) {
        assert.ok(harness.calls.includes("code-return-intent"), "the App records a service-bound manual return path");
        assert.ok(harness.calls.includes("assist-code-cleared"), "the consumed code is cleared before diagnostics");
        assert.ok(harness.calls.includes("prompt-new-code:true"), "the return path requires a newly generated code");
      } else {
        assert.ok(harness.calls.includes("device-return-intent"), "the App records the selected-device search return path");
      }
      assert.equal(harness.calls.filter(call => call === "connect").length, connectCallsBefore, "diagnostics navigation does not reconnect");
      assert.equal(harness.calls.filter(call => call === "http.disconnect").length, disconnectCallsBefore, "diagnostics navigation does not trigger another disconnect");
    });
  }
}

test("invalid codes, authentication rejection, peer termination and input authorization loss hide diagnostics", async () => {
  const invalidCode = createHarness(true, new SignalingHttpError(404, "synthetic missing code"));
  assert.equal(button(await invalidCode.mount(), "打开连接诊断"), undefined, "invalid or expired code");

  const unauthorized = createHarness();
  await unauthorized.mount();
  unauthorized.socket!.onclose!({ code: 1008 });
  assert.equal(button(unauthorized.render(), "打开连接诊断"), undefined, "authorization rejection");

  for (const type of ["disconnect", "rejected", "expired"]) {
    const harness = createHarness();
    await harness.mount();
    harness.socket!.onmessage!({ data: JSON.stringify({ type, sessionId: "test-diagnostics-session" }) });
    assert.equal(button(harness.render(), "打开连接诊断"), undefined, type);
  }

  const permissionLost = createHarness();
  await permissionLost.mount();
  assert.equal(button(permissionLost.failTransport("input_authorization_lost"), "打开连接诊断"), undefined);
});
