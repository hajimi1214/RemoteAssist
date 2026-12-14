import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import * as React from "react";
import { createServer, type ViteDevServer } from "vite";

type ElementNode = { type: unknown; props: Record<string, any> };
type TestDispatcher = {
  useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
  useEffect(): void;
  useRef<T>(initial: T): { current: T };
  useId(): string;
  useCallback<T extends (...args: any[]) => any>(callback: T, dependencies: unknown[]): T;
  useSyncExternalStore<T>(subscribe: () => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T;
};
type ReactInternals = { H: TestDispatcher | null };

const internals = (React as unknown as {
  __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: ReactInternals;
}).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

let server: ViteDevServer;
let SettingsPage: (props: any) => React.JSX.Element;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ SettingsPage } = await server.ssrLoadModule("/src/SettingsPage.tsx"));
});

after(async () => { await server?.close(); });

function elements(node: unknown): ElementNode[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ElementNode;
  return [element, ...elements(element.props.children)];
}

function renderSettings(initialDiagnosticsExpanded?: boolean): ElementNode {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let hookIndex = 0;
  const dispatcher: TestDispatcher = {
    useState<T>(initial: T | (() => T)) {
      const index = hookIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [states[index] as T, next => {
        const previous = states[index] as T;
        states[index] = typeof next === "function" ? (next as (previous: T) => T)(previous) : next;
      }];
    },
    useEffect() {},
    useRef<T>(initial: T) {
      const index = hookIndex++;
      if (!refs[index]) refs[index] = { current: initial };
      return refs[index] as { current: T };
    },
    useId: () => "settings-initial-diagnostics-test",
    useCallback: callback => callback,
    useSyncExternalStore: (_subscribe, getSnapshot, getServerSnapshot) => (getServerSnapshot ?? getSnapshot)(),
  };
  const previous = internals.H;
  internals.H = dispatcher;
  try {
    return SettingsPage({
      user: null,
      device: null,
      version: "0.16.0-test",
      serviceStatus: "Disconnected",
      preferences: { theme: "system", setTheme() {}, largeText: false, setLargeText() {}, reducedMotion: false, setReducedMotion() {} },
      auth: null,
      signaling: { serviceURL: () => "https://service.example.test" },
      initialSection: "connection",
      initialDiagnosticsExpanded,
      onLogin() {}, onChangeServer() {}, onNavigate() {}, onFeedback() {},
    });
  } finally {
    internals.H = previous;
  }
}

function diagnosticDetails(tree: ElementNode) {
  return elements(tree).find(element => element.type === "details" && element.props.className === "settings-service-diagnostic");
}

test("TURN diagnostic entry expands service details, while a fresh normal Settings entry stays collapsed", () => {
  const diagnosticEntry = diagnosticDetails(renderSettings(true));
  assert.ok(diagnosticEntry, "connection settings should render the service diagnostics panel");
  assert.equal(diagnosticEntry.props.open, true, "the TURN diagnostic return should open the report on entry");

  const normalEntry = diagnosticDetails(renderSettings());
  assert.ok(normalEntry, "normal connection settings should render the same diagnostics panel");
  assert.equal(normalEntry.props.open, false, "a later normal Settings entry must not inherit the one-shot open request");
});
