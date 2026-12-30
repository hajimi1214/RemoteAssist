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

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return textContent((node as ElementNode).props.children);
}

test("SettingsPage opens a selectable safe diagnostic after clipboard failure", async () => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const serviceURL = "https://private-settings-diagnostic.example.test";
  const accessToken = "SYNTHETIC_SETTINGS_ACCESS_TOKEN";
  const refreshToken = "SYNTHETIC_SETTINGS_REFRESH_TOKEN";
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
    useId: () => "settings-service-diagnostic-fallback-test",
    useCallback: callback => callback,
    useSyncExternalStore: (_subscribe, getSnapshot, getServerSnapshot) => (getServerSnapshot ?? getSnapshot)(),
  };
  const renderComponent = () => {
    hookIndex = 0;
    const previous = internals.H;
    internals.H = dispatcher;
    try {
      return SettingsPage({
        user: null,
        device: null,
        version: "0.16.0-test",
        serviceStatus: "Connected",
        preferences: { theme: "system", setTheme() {}, largeText: false, setLargeText() {}, reducedMotion: false, setReducedMotion() {} },
        auth: {
          user: { id: "SYNTHETIC_SETTINGS_ACCOUNT", username: "settings-test", email: "settings@example.test", role: "user" },
          accessToken,
          refreshToken,
          expiresAt: "2026-12-13T00:00:00.000Z",
        },
        signaling: { serviceURL: () => serviceURL },
        onLogin() {}, onChangeServer() {}, onNavigate() {}, onFeedback() {},
      });
    } finally {
      internals.H = previous;
    }
  };

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let copiedText = "";
  let rejectClipboardWrites = true;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text: string) => { copiedText = text; if (rejectClipboardWrites) throw new Error("SYNTHETIC_SETTINGS_CLIPBOARD_FAILURE"); } } },
  });

  try {
    const initialTree = renderComponent();
    const connectionSection = elements(initialTree).find(element => element.type === "button" && textContent(element).includes("连接服务"));
    assert.ok(connectionSection, "settings navigation should expose the connection section");
    connectionSection.props.onClick();

    const connectionTree = renderComponent();
    const copyButton = elements(connectionTree).find(element => element.type === "button" && element.props.id?.endsWith("copy-service-diagnostic"));
    assert.ok(copyButton, "service diagnostic copy action should be available");
    const initiallyClosedDetails = elements(connectionTree).find(element => element.type === "details" && element.props.className === "settings-service-diagnostic");
    assert.equal(initiallyClosedDetails?.props.open, false, "the fallback is opened only after the user's copy action fails");

    copyButton.props.onClick();
    await new Promise<void>(resolve => setImmediate(resolve));

    const fallbackTree = renderComponent();
    const fallbackElements = elements(fallbackTree);
    const details = fallbackElements.find(element => element.type === "details" && element.props.className === "settings-service-diagnostic");
    assert.equal(details?.props.open, true, "clipboard failure should open the diagnostic details automatically");
    const textarea = fallbackElements.find(element => element.type === "textarea" && element.props["aria-label"] === "服务诊断报告（只读）");
    assert.ok(textarea, "opened fallback should make the diagnostic textarea available");
    assert.equal(textarea.props.readOnly, true, "diagnostic text must remain read-only");
    assert.equal(textarea.props.value, copiedText, "manual fallback must show the same report sent to the clipboard");
    const retryButton = fallbackElements.find(element => element.type === "button" && textContent(element).includes("再次复制服务诊断"));
    assert.ok(retryButton, "clipboard failure should offer an explicit diagnostic retry");
    rejectClipboardWrites = false;
    retryButton.props.onClick();
    await new Promise<void>(resolve => setImmediate(resolve));
    const recoveredTree = renderComponent();
    const recoveredDetails = elements(recoveredTree).find(element => element.type === "details" && element.props.className === "settings-service-diagnostic");
    assert.equal(recoveredDetails?.props.open, false, "successful retry closes the expanded fallback");
    assert.ok(elements(recoveredTree).some(element => element.props?.role === "status" && textContent(element).includes("已复制服务诊断。")), "successful retry announces the copy result");

    let selected = 0;
    textarea.props.onFocus({ currentTarget: { select: () => { selected++; } } });
    assert.equal(selected, 1, "the read-only report should remain selectable on focus");
    assert.match(copiedText, /RemoteAssist 服务诊断/);
    assert.match(copiedText, /服务类型：自建公网服务/);
    assert.match(copiedText, /隐私：未包含服务地址、账号标识、凭据或会话媒体数据。/);
    for (const privateValue of [serviceURL, accessToken, refreshToken, "SYNTHETIC_SETTINGS_ACCOUNT", "SYNTHETIC_SETTINGS_CLIPBOARD_FAILURE"]) {
      assert.equal(copiedText.includes(privateValue), false, `diagnostic report leaked ${privateValue}`);
      assert.equal(textarea.props.value.includes(privateValue), false, `manual fallback leaked ${privateValue}`);
    }
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});
