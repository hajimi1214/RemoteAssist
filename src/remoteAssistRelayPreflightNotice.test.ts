import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import type { RemoteAssistRelayPreflightResult } from "./remoteAssistRelayPreflight.ts";

type Notice = (props: {
  result: RemoteAssistRelayPreflightResult;
  onOpenConnectionDiagnostics?: () => void;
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

test("failed relay outcomes expose one action that only invokes connection diagnostics", () => {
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

  for (const result of failedStatuses) {
    const notice = RemoteAssistRelayPreflightResultNotice({ result, onOpenConnectionDiagnostics });
    const buttons = findButtons(notice);
    assert.equal(buttons.length, 1, `${result.status} should expose exactly one diagnostic action`);
    buttons[0].props.onClick?.();
    assert.equal(actions.at(-1), "settings-connection", `${result.status} should invoke only the diagnostic navigation callback`);
  }

  assert.equal(actions.length, failedStatuses.length, "each explicit click invokes the supplied navigation callback once");
});

test("passed and cancelled relay outcomes do not expose a diagnostics action", () => {
  let calls = 0;
  const onOpenConnectionDiagnostics = () => { calls += 1; };

  for (const result of [{ status: "passed" }, { status: "cancelled" }] satisfies RemoteAssistRelayPreflightResult[]) {
    const notice = RemoteAssistRelayPreflightResultNotice({ result, onOpenConnectionDiagnostics });
    assert.deepEqual(findButtons(notice), [], `${result.status} should not offer failure diagnostics`);
  }

  assert.equal(calls, 0);
});
