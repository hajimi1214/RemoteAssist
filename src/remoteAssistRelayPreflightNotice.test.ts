import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import type { RemoteAssistRelayPreflightResult } from "./remoteAssistRelayPreflight.ts";

type Notice = (props: {
  result: RemoteAssistRelayPreflightResult;
  onOpenConnectionDiagnostics?: () => void;
  onRetry?: () => void;
}) => React.JSX.Element;

let server: ViteDevServer;
let RemoteAssistRelayPreflightResultNotice: Notice;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ RemoteAssistRelayPreflightResultNotice } = await server.ssrLoadModule("/src/RemoteAssistRelayPreflight.tsx"));
});

after(async () => {
  await server?.close();
});

function findButtons(node: unknown): Array<{ props: { onClick?: () => void; children?: unknown } }> {
  if (Array.isArray(node)) return node.flatMap(findButtons);
  if (!node || typeof node !== "object") return [];
  const element = node as { type?: unknown; props?: { onClick?: () => void; children?: unknown } };
  const ownButton = element.type === "button" && element.props ? [element as { props: { onClick?: () => void; children?: unknown } }] : [];
  return [...ownButton, ...findButtons(element.props?.children)];
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (!node || typeof node !== "object") return "";
  return collectText((node as { props?: { children?: unknown } }).props?.children);
}

test("failed relay outcomes expose explicit retry and diagnostics actions", () => {
  const failedStatuses: RemoteAssistRelayPreflightResult[] = [
    { status: "turn_not_configured" },
    { status: "allocation_failed" },
    { status: "relay_connectivity_failed" },
    { status: "timeout" },
    { status: "unsupported" },
    { status: "configuration_failed" },
  ];
  const actions: string[] = [];
  const onOpenConnectionDiagnostics = () => actions.push("settings-connection");
  let retries = 0;

  for (const result of failedStatuses) {
    const notice = RemoteAssistRelayPreflightResultNotice({ result, onOpenConnectionDiagnostics, onRetry: () => { retries += 1; } });
    const buttons = findButtons(notice);
    assert.equal(buttons.length, 2, `${result.status} should expose retry and diagnostic actions`);
    const actionsBeforeRetry = actions.length;
    buttons[0].props.onClick?.();
    assert.equal(actions.length, actionsBeforeRetry, `${result.status} retry must not navigate to diagnostics`);
    buttons[1].props.onClick?.();
    assert.equal(actions.at(-1), "settings-connection", `${result.status} should invoke only the diagnostic navigation callback`);
  }

  assert.equal(actions.length, failedStatuses.length, "each explicit click invokes the supplied navigation callback once");
  assert.equal(retries, failedStatuses.length, "each retry is explicit and invokes the supplied retry callback once");
});

test("passed and cancelled relay outcomes do not expose a diagnostics action", () => {
  let calls = 0;
  const onOpenConnectionDiagnostics = () => { calls += 1; };

  for (const result of [{ status: "passed" }, { status: "cancelled" }] satisfies RemoteAssistRelayPreflightResult[]) {
    const notice = RemoteAssistRelayPreflightResultNotice({ result, onOpenConnectionDiagnostics });
    assert.deepEqual(findButtons(notice), [], `${result.status} should not offer failure diagnostics`);
    const text = collectText(notice);
    const nextStepGuidance = "请核对双方服务地址一致，输入对方当前的 8 位操控码，再点击“连接电脑”。";
    assert.equal(text.includes(nextStepGuidance), result.status === "passed", `${result.status} should ${result.status === "passed" ? "show" : "hide"} next-step guidance`);
  }

  assert.equal(calls, 0);
});
