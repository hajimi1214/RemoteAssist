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
    name: "relay-preflight-diagnostic-return-test-seam",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith("react/jsx")) return `\0relay-diagnostic-return:${source}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0relay-diagnostic-return:react/jsx")) return null;
      return `const element = (type, props, key) => ({ type, props: props ?? {}, key });
        export const Fragment = Symbol.for("relay-diagnostic-return.fragment");
        export const jsx = element; export const jsxs = element; export const jsxDEV = element;`;
    },
    transform(source, id) {
      if (!id.endsWith("/src/App.tsx")) return null;

      const workspaceRouteStart = source.indexOf('{view === "Remote Assist" && signedIn && auth && device && !targetDevice && !assistCode && <RemoteAssistWorkspace');
      const workspaceRouteEnd = source.indexOf("/>", workspaceRouteStart);
      assert.ok(workspaceRouteStart >= 0 && workspaceRouteEnd > workspaceRouteStart, "the app renders the signed-in Remote Assist workspace");
      const workspaceRoute = source.slice(workspaceRouteStart, workspaceRouteEnd);
      const relayCallbackStart = workspaceRoute.indexOf("onOpenConnectionDiagnostics=");
      assert.ok(relayCallbackStart >= 0, "the signed-in RemoteAssistWorkspace receives its diagnostic callback");
      const relayCallbackOpen = workspaceRoute.indexOf("{", relayCallbackStart);
      const relayCallback = extractBlock(workspaceRoute, relayCallbackOpen).slice(1, -1);

      const guestRouteStart = source.indexOf('{view === "Remote Assist" && !signedIn && <RemoteAssistWorkspace');
      const guestRouteEnd = source.indexOf("/>", guestRouteStart);
      assert.ok(guestRouteStart >= 0 && guestRouteEnd > guestRouteStart, "the app keeps a separate guest workspace route");
      const guestRoute = source.slice(guestRouteStart, guestRouteEnd);

      const visibleStart = source.indexOf("const showRelayDiagnosticReturn = ");
      const visibleEnd = source.indexOf(";", visibleStart);
      assert.ok(visibleStart >= 0 && visibleEnd > visibleStart, "the return action is gated by Settings, user, and service");
      const visibleExpression = source.slice(source.indexOf("=", visibleStart) + 1, visibleEnd).trim();

      const buttonStart = source.indexOf("onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;setRelayDiagnosticReturn(null);setPromptForNewAssistCode(true);startManualRecoveryReturn(\"assist-code\");}}", visibleEnd);
      assert.ok(buttonStart >= 0, "the Settings action consumes the relay intent and returns to Remote Assist");
      const buttonOpen = source.indexOf("{", source.indexOf("onClick=", buttonStart));
      const buttonHandler = extractBlock(source, buttonOpen).slice(1, -1);

      const invalidationStart = source.indexOf("if (view !== \"Settings\" || !auth || auth.user.id !== relayDiagnosticReturn.userId || currentServiceAddress !== relayDiagnosticReturn.serviceAddress)");
      assert.ok(invalidationStart >= 0, "the relay intent is invalidated when Settings, identity, or service changes");
      const invalidationOpen = source.indexOf("{", invalidationStart);
      const invalidation = extractBlock(source, invalidationOpen);

      const codeRouteStart = source.indexOf('{view === "Remote Assist" && signedIn && auth && device && assistCode && <ControlComputer');
      const codeRouteEnd = source.indexOf("/>", codeRouteStart);
      assert.ok(codeRouteStart >= 0 && codeRouteEnd > codeRouteStart, "the existing one-time-code control route remains present");
      const codeRoute = source.slice(codeRouteStart, codeRouteEnd);
      const codeCallbackStart = codeRoute.indexOf("onOpenConnectionDiagnostics=");
      const codeCallbackOpen = codeRoute.indexOf("{", codeCallbackStart);
      const codeCallback = extractBlock(codeRoute, codeCallbackOpen).slice(1, -1);

      return `export function openRelayDiagnostics(auth, currentServiceAddress, setRelayDiagnosticReturn, navigate, clearSessionRecoveryNotice, resetDiagnosticReturnAction) {
          const handler = ${relayCallback}; handler();
        }
        export function shouldShowReturn(view, auth, relayDiagnosticReturn, currentServiceAddress) {
          return ${visibleExpression};
        }
        export function returnToRemoteAssist(setRelayDiagnosticReturn, claimDiagnosticReturnAction, sessionRecoveryEpoch, setPromptForNewAssistCode, startManualRecoveryReturn) {
          const handler = ${buttonHandler}; handler();
        }
        export function invalidateReturn(view, auth, currentServiceAddress, relayDiagnosticReturn, setRelayDiagnosticReturn) {
          ${invalidation}
        }
        export function openOneTimeCodeDiagnostics(setAssistCodeDiagnosticReturn, setAssistCode, setPromptForNewAssistCode, leaveControlFullscreen, auth, currentServiceAddress, navigate, captureSessionDiagnosticSnapshot = () => {}) {
          const handler = ${codeCallback}; handler();
        }
        export const relayEntryIsSignedInWorkspace = ${workspaceRoute.includes("signedIn && auth && device && !targetDevice && !assistCode")};
        export const guestRouteHasRelayReturnIntent = ${guestRoute.includes("onOpenConnectionDiagnostics=") && guestRoute.includes("setRelayDiagnosticReturn")};
        export const relayReturnHandlerIsManualOnly = ${!/setAssistCode\s*\(|requestLogin\s*\(|onJoin\s*\(|connectDevice\s*\(/.test(buttonHandler)};
        export const relayAndCodeIntentsAreSeparate = ${relayCallback.includes("setRelayDiagnosticReturn") && !relayCallback.includes("setAssistCodeDiagnosticReturn") && codeCallback.includes("setAssistCodeDiagnosticReturn") && !codeCallback.includes("setRelayDiagnosticReturn")};
      `;
    },
  }],
});
after(async () => { await server.close(); });

const {
  openRelayDiagnostics,
  shouldShowReturn,
  returnToRemoteAssist,
  invalidateReturn,
  openOneTimeCodeDiagnostics,
  relayEntryIsSignedInWorkspace,
  guestRouteHasRelayReturnIntent,
  relayReturnHandlerIsManualOnly,
  relayAndCodeIntentsAreSeparate,
} = await server.ssrLoadModule("/src/App.tsx") as {
  openRelayDiagnostics: (auth: { user: { id: string } }, service: string, setIntent: (value: unknown) => void, navigate: (...args: string[]) => void, clearNotice: () => void, resetReturn: () => void) => void;
  shouldShowReturn: (view: string, auth: { user: { id: string } } | null, intent: { userId: string; serviceAddress: string } | null, service: string) => boolean;
  returnToRemoteAssist: (setIntent: (value: unknown) => void, claim: (epoch: number) => boolean, epoch: number, setPrompt: (value: boolean) => void, start: (destination: string) => void) => void;
  invalidateReturn: (view: string, auth: { user: { id: string } } | null, service: string, intent: { userId: string; serviceAddress: string }, setIntent: (value: unknown) => void) => void;
  openOneTimeCodeDiagnostics: (setCodeIntent: (value: unknown) => void, auth: { user: { id: string } }, service: string, navigate: (...args: string[]) => void) => void;
  relayEntryIsSignedInWorkspace: boolean;
  guestRouteHasRelayReturnIntent: boolean;
  relayReturnHandlerIsManualOnly: boolean;
  relayAndCodeIntentsAreSeparate: boolean;
};

test("TURN diagnostics save a one-time user and service intent from the signed-in workspace", () => {
  const auth = { user: { id: "user-a" } };
  const service = "https://assist.example.test";
  let intent: unknown = null;
  const navigation: unknown[][] = [];
  const cleanup: string[] = [];
  openRelayDiagnostics(auth, service, value => { intent = value; }, (...args) => navigation.push(args),
    () => cleanup.push("clear-notice"), () => cleanup.push("reset-return"));

  assert.equal(relayEntryIsSignedInWorkspace, true);
  assert.equal(guestRouteHasRelayReturnIntent, false, "guest health-check route cannot set the signed-in relay return intent");
  assert.deepEqual(intent, { userId: "user-a", serviceAddress: service });
  assert.deepEqual(navigation, [["Settings", "connection", true]]);
  assert.deepEqual(cleanup, ["clear-notice", "reset-return"]);
  assert.equal(shouldShowReturn("Settings", auth, intent as { userId: string; serviceAddress: string }, service), true);
});

test("only the matching Settings identity and service can return, and return requires manual continuation", () => {
  const auth = { user: { id: "user-a" } };
  const intent = { userId: "user-a", serviceAddress: "https://assist.example.test" };
  assert.equal(shouldShowReturn("Remote Assist", auth, intent, intent.serviceAddress), false);
  assert.equal(shouldShowReturn("Settings", { user: { id: "user-b" } }, intent, intent.serviceAddress), false);
  assert.equal(shouldShowReturn("Settings", auth, intent, "https://other.example.test"), false);
  assert.equal(shouldShowReturn("Settings", null, intent, intent.serviceAddress), false);

  let currentIntent: unknown = intent;
  const actions: unknown[][] = [];
  returnToRemoteAssist(value => { currentIntent = value; }, epoch => { actions.push(["claim", epoch]); return true; }, 7,
    value => actions.push(["prompt", value]), destination => actions.push(["start-manual-return", destination]));
  assert.equal(currentIntent, null, "the return action consumes its one-time intent");
  assert.deepEqual(actions, [["claim", 7], ["prompt", true], ["start-manual-return", "assist-code"]]);
  assert.equal(relayReturnHandlerIsManualOnly, true, "return cannot log in, connect, or restore an old code");
});

test("leaving Settings or changing identity or service clears only the relay intent", () => {
  const auth = { user: { id: "user-a" } };
  const intent = { userId: "user-a", serviceAddress: "https://assist.example.test" };
  for (const [view, identity, service] of [
    ["Remote Assist", auth, intent.serviceAddress],
    ["Settings", { user: { id: "user-b" } }, intent.serviceAddress],
    ["Settings", auth, "https://other.example.test"],
  ] as const) {
    let currentIntent: unknown = intent;
    invalidateReturn(view, identity, service, intent, value => { currentIntent = value; });
    assert.equal(currentIntent, null, `intent cleared for view=${view}, identity=${identity.user.id}, service=${service}`);
  }

  let codeIntent: unknown = null;
  const codeNavigation: unknown[][] = [];
  let currentAssistCode: string | null = "31415926";
  let promptForNewCode = false;
  let fullscreenExitCount = 0;
  openOneTimeCodeDiagnostics(value => { codeIntent = value; }, value => { currentAssistCode = value; }, value => { promptForNewCode = value; }, () => { fullscreenExitCount++; }, auth, intent.serviceAddress, (...args) => codeNavigation.push(args));
  assert.deepEqual(codeIntent, { userId: "user-a", serviceAddress: intent.serviceAddress });
  assert.equal(currentAssistCode, null);
  assert.equal(promptForNewCode, true);
  assert.equal(fullscreenExitCount, 1);
  assert.deepEqual(codeNavigation, [["Settings", "connection"]]);
  assert.equal(relayAndCodeIntentsAreSeparate, true, "one-time-code diagnostics keep their existing independent intent");
});
