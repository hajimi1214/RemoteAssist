import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { VideoTelemetry } from "./videoTelemetry.ts";

type ElementNode = { type: unknown; props: Record<string, any> };
type TestDispatcher = {
  useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
  useEffect(): void;
  useRef<T>(initial: T): { current: T };
  useId(): string;
};
type ReactInternals = { H: TestDispatcher | null };

const internals = (React as unknown as {
  __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: ReactInternals;
}).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

let server: ViteDevServer;
let ConnectionDiagnostics: (props: {
  sample: VideoTelemetry | null;
  version?: string;
  serviceProfile?: "local" | "lan" | "self-hosted";
  serviceVersion?: string | null;
  onManualPlaybackRetry?: () => void;
  manualPlaybackRetryAvailable?: boolean;
  manualPlaybackRetryPending?: boolean;
}) => React.JSX.Element | null;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ ConnectionDiagnostics } = await server.ssrLoadModule("/src/ui.tsx"));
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

test("ConnectionDiagnostics exposes the same safe report when clipboard writing rejects", async () => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let manualRetries = 0;
  const props = {
    sample: {
      direction: "send",
      route: "Unknown",
      targetBitrateKbps: 8_000,
      encoderTargetKbps: 6_500,
      encoderTargetRatioPercent: 81.3,
      serviceAddress: "https://diagnostics-service.example.invalid",
      accountMarker: "SYNTHETIC_ACCOUNT_MARKER",
      deviceMarker: "SYNTHETIC_DEVICE_MARKER",
      tokenMarker: "SYNTHETIC_TOKEN_MARKER",
    } as unknown as VideoTelemetry,
    version: "0.16.0-test",
    serviceProfile: "self-hosted" as const,
    serviceVersion: "safe-build_0.16.0",
    onManualPlaybackRetry: () => { manualRetries++; },
    manualPlaybackRetryAvailable: true,
  };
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
    useId: () => "connection-diagnostics-fallback-test",
  };
  const renderComponent = (componentProps = props) => {
    hookIndex = 0;
    const previous = internals.H;
    internals.H = dispatcher;
    try {
      return ConnectionDiagnostics(componentProps);
    } finally {
      internals.H = previous;
    }
  };

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  let copiedText = "";
  let clipboardShouldReject = true;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text: string) => { copiedText = text; if (clipboardShouldReject) throw new Error("SYNTHETIC_CLIPBOARD_FAILURE_DETAILS"); } } },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { clearTimeout: () => {}, setTimeout: () => 1 },
  });

  try {
    const initialTree = renderComponent();
    const h264Tree=renderComponent({...props,sample:{...props.sample,direction:"send",codecProfileLevel:"42e01f · level_idc 31"} as unknown as VideoTelemetry});
    const h264Markup=renderToStaticMarkup(h264Tree);
    assert.match(h264Markup,/浏览器报告 H\.264 profile\/level/);
    assert.match(h264Markup,/42e01f · level_idc 31/);
    const copyButton = elements(initialTree).find(element => element.type === "button");
    assert.ok(copyButton, "diagnostic copy action should be present");
    copyButton.props.onClick();
    await new Promise<void>(resolve => setImmediate(resolve));

    const fallbackTree = renderComponent();
    const fallbackElements = elements(fallbackTree);
    const fallback = fallbackElements.find(element => element.type === "textarea");
    assert.ok(fallback, "clipboard failure should expose the diagnostic text");
    assert.equal(fallback.props.readOnly, true);
    assert.equal(fallback.props.value, copiedText, "fallback must preserve the exact report sent to the clipboard API");
    const renderedDiagnostics = renderToStaticMarkup(fallbackTree);
    assert.match(renderedDiagnostics, /活动发送目标上限/);
    assert.match(renderedDiagnostics, /浏览器编码器目标估计/);
    assert.match(renderedDiagnostics, /81.3 %/);
    const remoteTree=renderComponent({...props,sample:{...props.sample,direction:"receive",remoteTargetFps:90,remoteTargetBitrateKbps:320,remoteEncoderTargetKbps:200,remoteEncoderTargetRatioPercent:62.5} as unknown as VideoTelemetry});
    const renderedRemoteDiagnostics=renderToStaticMarkup(remoteTree);
    assert.match(renderedRemoteDiagnostics,/电脑端配置帧率目标/);
    assert.match(renderedRemoteDiagnostics,/90 fps/);
    assert.match(renderedRemoteDiagnostics,/电脑端活动发送目标上限/);
    assert.ok(renderedRemoteDiagnostics.includes("电脑端编码目标 / 活动上限"));
    assert.match(renderedRemoteDiagnostics,/62.5 %/);
    const retryButton=fallbackElements.find(element=>element.type==="button"&&textContent(element).includes("手动请求新画面"));
    assert.equal(retryButton,undefined,"send-side diagnostics do not expose a playback recovery action");
    const remoteRetryButton=elements(remoteTree).find(element=>element.type==="button"&&textContent(element).includes("手动请求新画面"));
    assert.ok(remoteRetryButton,"live receive diagnostics expose an explicit playback recovery action");
    remoteRetryButton.props.onClick();
    assert.equal(manualRetries,1,"playback recovery only starts after the explicit click");
    const pendingRetryTree=renderComponent({...props,sample:{...props.sample,direction:"receive"} as unknown as VideoTelemetry,manualPlaybackRetryAvailable:true,manualPlaybackRetryPending:true});
    const pendingRetryButton=elements(pendingRetryTree).find(element=>element.type==="button"&&textContent(element).includes("等待新画面"));
    assert.ok(pendingRetryButton,"an active recovery exposes its waiting state");
    assert.equal(pendingRetryButton.props.disabled,true,"an active recovery blocks duplicate clicks");
    const hiddenRetryTree=renderComponent({...props,manualPlaybackRetryAvailable:false});
    assert.equal(elements(hiddenRetryTree).some(element=>element.type==="button"&&textContent(element).includes("手动请求新画面")),false,"healthy diagnostics hide the recovery action");

    let selected = 0;
    fallback.props.onFocus({ currentTarget: { select: () => { selected++; } } });
    assert.equal(selected, 1, "focusing the fallback should select its contents");

    const failureStatus = fallbackElements.find(element => element.type === "p" && element.props.role === "alert");
    assert.ok(failureStatus, "clipboard failure should announce a fixed error status");
    assert.equal(textContent(failureStatus), "无法自动复制，请手动选择并复制以下诊断摘要。");
    const retryCopyButton = fallbackElements.find(element => element.type === "button" && textContent(element).includes("再次复制诊断摘要"));
    assert.ok(retryCopyButton, "clipboard fallback should offer an explicit retry");
    clipboardShouldReject = false;
    retryCopyButton.props.onClick();
    await new Promise<void>(resolve => setImmediate(resolve));
    const copiedTree = renderComponent();
    assert.equal(elements(copiedTree).some(element => element.type === "textarea"), false, "successful retry clears the fallback text");
    assert.ok(elements(copiedTree).some(element => element.type === "button" && textContent(element).includes("诊断已复制")), "successful retry reports the copy result");

    for (const privateMarker of [
      "https://diagnostics-service.example.invalid",
      "SYNTHETIC_ACCOUNT_MARKER",
      "SYNTHETIC_DEVICE_MARKER",
      "SYNTHETIC_TOKEN_MARKER",
      "SYNTHETIC_CLIPBOARD_FAILURE_DETAILS",
    ]) {
      assert.equal(copiedText.includes(privateMarker), false, `diagnostic report leaked ${privateMarker}`);
      assert.equal(renderToStaticMarkup(fallbackTree).includes(privateMarker), false, `fallback UI leaked ${privateMarker}`);
    }
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
