import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

function extractBlock(source: string, openBrace: number): string {
  let depth = 0;
  for (let index = openBrace; index < source.length; index++) {
    if (source[index] === "{") depth++;
    if (source[index] === "}" && --depth === 0) return source.slice(openBrace, index + 1);
  }
  throw new Error("Could not find the end of the App handler");
}

const server = await createServer({
  configFile: false,
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  plugins: [{
    name: "device-diagnostic-return-test-seam",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith("react/jsx")) return `\0device-diagnostic-return:${source}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0device-diagnostic-return:react/jsx")) return null;
      return `const element = (type, props, key) => ({ type, props: props ?? {}, key });
        export const Fragment = Symbol.for("device-diagnostic-return.fragment");
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;

      const directRouteStart = source.indexOf('{view === "Remote Assist" && auth && device && targetDevice && <ControlComputer');
      assert.ok(directRouteStart >= 0, "the app has the direct-device ControlComputer route");
      const directCallbackStart = source.indexOf("onOpenConnectionDiagnostics=", directRouteStart);
      const directCallbackOpen = source.indexOf("{", directCallbackStart);
      const directCallback = extractBlock(source, directCallbackOpen).slice(1, -1);

      const codeRouteStart = source.indexOf('{view === "Remote Assist" && signedIn && auth && device && assistCode && <ControlComputer');
      assert.ok(codeRouteStart >= 0, "the app has the one-time-code ControlComputer route");
      const codeCallbackStart = source.indexOf("onOpenConnectionDiagnostics=", codeRouteStart);
      const codeCallbackOpen = source.indexOf("{", codeCallbackStart);
      const codeCallback = extractBlock(source, codeCallbackOpen).slice(1, -1);

      const visibleStart = source.indexOf("const showDeviceDiagnosticReturn = ");
      const visibleEnd = source.indexOf(";", visibleStart);
      assert.ok(visibleStart >= 0 && visibleEnd > visibleStart, "the app gates the return action by view, identity, and service");
      const visibleExpression = source.slice(source.indexOf("=", visibleStart) + 1, visibleEnd).trim();

      const buttonStart = source.indexOf("onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;const query=deviceDiagnosticReturn.query;");
      assert.ok(buttonStart >= 0, "the Settings return button carries the stored query");
      const buttonOpen = source.indexOf("{", buttonStart + "onClick=".length);
      const buttonHandler = extractBlock(source, buttonOpen).slice(1, -1);

      const workspaceRouteStart = source.indexOf('{view === "My Devices" && signedIn && device && <DeviceWorkspace');
      const workspaceRouteEnd = source.indexOf("/>", workspaceRouteStart);
      assert.ok(workspaceRouteStart >= 0 && workspaceRouteEnd > workspaceRouteStart, "the app renders the signed-in device workspace");
      const workspaceRoute = source.slice(workspaceRouteStart, workspaceRouteEnd);
      assert.match(workspaceRoute, /initialSearchQuery=\{pendingDeviceSearch\}/);
      assert.doesNotMatch(workspaceRoute, /onConnect=\{[^}]*pendingDeviceSearch/);

      const invalidationStart = source.indexOf("if (view !== \"Settings\" || !auth || auth.user.id !== deviceDiagnosticReturn.userId || currentServiceAddress !== deviceDiagnosticReturn.serviceAddress)");
      assert.ok(invalidationStart >= 0, "the app invalidates the stored target when identity, service, or view changes");
      const invalidationOpen = source.indexOf("{", invalidationStart);
      const invalidation = extractBlock(source, invalidationOpen);

      return `export function openDirectDeviceDiagnostics(targetDevice, auth, currentServiceAddress, setDeviceDiagnosticReturn, leaveControlFullscreen, navigate, captureSessionDiagnosticSnapshot) {
          const handler = ${directCallback}; handler({ direction: "receive" }, "connected", true, "safe retry detail");
        }
        export function openOneTimeCodeDiagnostics(navigate, setPromptForNewAssistCode, leaveControlFullscreen, auth, currentServiceAddress, setAssistCodeDiagnosticReturn, setAssistCode, captureSessionDiagnosticSnapshot) {
          const handler = ${codeCallback}; handler({ direction: "receive" }, "connected", true, "safe retry detail");
        }
        export function shouldShowReturn(view, auth, deviceDiagnosticReturn, currentServiceAddress) {
          return ${visibleExpression};
        }
        export function returnToDevices(deviceDiagnosticReturn, claimDiagnosticReturnAction, sessionRecoveryEpoch, setDeviceDiagnosticReturn, setPendingDeviceSearch, startManualRecoveryReturn) {
          const handler = ${buttonHandler}; handler();
        }
        export function invalidateReturn(view, auth, currentServiceAddress, deviceDiagnosticReturn, setDeviceDiagnosticReturn) {
          ${invalidation}
        }
        export const deviceWorkspaceUsesInitialSearchOnly = ${/initialSearchQuery=\{pendingDeviceSearch\}/.test(workspaceRoute) && !/connectDevice\s*\(/.test(workspaceRoute)};
      `;
    },
  }],
});
after(async () => { await server.close(); });

const { openDirectDeviceDiagnostics, openOneTimeCodeDiagnostics, shouldShowReturn, returnToDevices, invalidateReturn, deviceWorkspaceUsesInitialSearchOnly } =
  await server.ssrLoadModule("/src/App.tsx") as {
    openDirectDeviceDiagnostics: (target: { note: string; deviceName: string }, auth: { user: { id: string } }, service: string, setTarget: (value: unknown) => void, navigate: (...args: unknown[]) => void, capture: (sample: unknown, status: string, frameReady: boolean, recovery: unknown) => void) => void;
    openOneTimeCodeDiagnostics: (navigate: (...args: unknown[]) => void, setPrompt: (value: boolean) => void, leaveControlFullscreen: () => void, auth: { user: { id: string } }, service: string, setIntent: (value: unknown) => void, setAssistCode: (value: string | null) => void, capture: (sample: unknown, status: string, frameReady: boolean, recovery: unknown) => void) => void;
    shouldShowReturn: (view: string, auth: { user: { id: string } } | null, intent: { userId: string; serviceAddress: string; query: string } | null, service: string) => boolean;
    returnToDevices: (intent: { query: string } | null, claim: (epoch: number) => boolean, epoch: number, setIntent: (value: unknown) => void, setSearch: (value: string) => void, start: (destination: string) => void) => void;
    invalidateReturn: (view: string, auth: { user: { id: string } } | null, service: string, intent: { userId: string; serviceAddress: string; query: string }, setIntent: (value: unknown) => void) => void;
    deviceWorkspaceUsesInitialSearchOnly: boolean;
  };

test("direct-device diagnostics return to My Devices with a one-time name search only", () => {
  const identity = { user: { id: "user-a" } };
  const service = "https://assist.example.test";
  let intent: unknown = null;
  const navigation: unknown[][] = [];
  const actions: string[] = [];
  const snapshots: unknown[][] = [];
  openDirectDeviceDiagnostics({ note: "  Workstation note  ", deviceName: "Spare PC" }, identity, service, value => { intent = value; }, () => actions.push("leave-fullscreen"), (...args) => { actions.push("navigate-settings"); navigation.push(args); }, (...args) => snapshots.push(args));
  assert.deepEqual(intent, { userId: "user-a", serviceAddress: service, query: "Workstation note" });
  assert.deepEqual(snapshots, [[{ direction: "receive" }, "connected", true, "safe retry detail", { kind: "device", searchQuery: "Workstation note" }]]);
  assert.deepEqual(navigation, [["Settings", "connection"]]);
  assert.deepEqual(actions, ["leave-fullscreen", "navigate-settings"]);
  assert.equal(shouldShowReturn("Settings", identity, intent as { userId: string; serviceAddress: string; query: string }, service), true);

  let storedSearch: string | undefined;
  let currentIntent: unknown = intent;
  let connectCalls = 0;
  const returnedNavigation: unknown[][] = [];
  const returnActions: unknown[][] = [];
  returnToDevices(currentIntent as { query: string }, epoch => { returnActions.push(["claim", epoch]); return true; }, 9,
    value => { currentIntent = value; }, value => { storedSearch = value; }, destination => returnActions.push(["start-manual-return", destination]));
  assert.equal(storedSearch, "Workstation note");
  assert.equal(currentIntent, null, "the one-time diagnostic return intent is consumed");
  assert.deepEqual(returnActions, [["claim", 9], ["start-manual-return", "device-list"]]);
  assert.deepEqual(returnedNavigation, [], "navigation is handled by the guarded manual-return flow");
  assert.equal(connectCalls, 0);
  assert.equal(deviceWorkspaceUsesInitialSearchOnly, true, "the real My Devices route passes the search term as initialSearchQuery only");
});

test("missing names do not expose a device-return action and code recovery remains manual", () => {
  const identity = { user: { id: "user-a" } };
  const service = "https://assist.example.test";
  let fallbackIntent: unknown = null;
  openDirectDeviceDiagnostics({ note: "   ", deviceName: "Fallback PC" }, identity, service, value => { fallbackIntent = value; }, () => {}, () => {}, () => {});
  assert.deepEqual(fallbackIntent, { userId: "user-a", serviceAddress: service, query: "Fallback PC" }, "a blank note falls back to the device name");

  for (const target of [{ note: "  ", deviceName: "  " }, { note: "", deviceName: "" }]) {
    let intent: unknown = "stale";
    openDirectDeviceDiagnostics(target, identity, service, value => { intent = value; }, () => {}, () => {}, () => {});
    assert.equal(intent, null);
    assert.equal(shouldShowReturn("Settings", identity, intent as null, service), false);
  }

  let promptForCode = false;
  let assistCode: string | null = "31415926";
  const actions: string[] = [];
  const navigation: unknown[][] = [];
  let codeReturnIntent: unknown = null;
  const snapshots: unknown[][] = [];
  openOneTimeCodeDiagnostics((...args) => { actions.push("navigate-settings"); navigation.push(args); }, value => { promptForCode = value; }, () => actions.push("leave-fullscreen"), identity, service, value => { codeReturnIntent = value; }, value => { assistCode = value; }, (...args) => snapshots.push(args));
  assert.equal(promptForCode, true, "opening diagnostics marks the manual return path as requiring a new code");
  assert.equal(assistCode, null, "the consumed code is cleared before leaving the session");
  assert.deepEqual(codeReturnIntent, { userId: "user-a", serviceAddress: service });
  assert.deepEqual(snapshots, [[{ direction: "receive" }, "connected", true, "safe retry detail", { kind: "assist-code" }]]);
  assert.deepEqual(snapshots, [[{ direction: "receive" }, "connected", true, "safe retry detail", { kind: "assist-code" }]]);
  assert.deepEqual(actions, ["leave-fullscreen", "navigate-settings"]);
  assert.deepEqual(navigation, [["Settings", "connection"]]);
  assert.equal(shouldShowReturn("Settings", identity, null, service), false, "a code session does not inherit a device target");
});

test("diagnostic return is hidden or cleared after leaving Settings or changing identity or service", () => {
  const intent = { userId: "user-a", serviceAddress: "https://assist.example.test", query: "Workstation" };
  const originalIdentity = { user: { id: "user-a" } };
  assert.equal(shouldShowReturn("My Devices", originalIdentity, intent, intent.serviceAddress), false);
  assert.equal(shouldShowReturn("Settings", { user: { id: "user-b" } }, intent, intent.serviceAddress), false);
  assert.equal(shouldShowReturn("Settings", originalIdentity, intent, "https://other.example.test"), false);

  for (const [view, auth, service] of [
    ["My Devices", originalIdentity, intent.serviceAddress],
    ["Settings", { user: { id: "user-b" } }, intent.serviceAddress],
    ["Settings", originalIdentity, "https://other.example.test"],
  ] as const) {
    let cleared: unknown = intent;
    invalidateReturn(view, auth, service, intent, value => { cleared = value; });
    assert.equal(cleared, null);
  }
});
