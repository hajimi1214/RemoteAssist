import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { AuthResult } from "./signaling.ts";
import type { IceServer } from "./signaling.ts";
import {
  remoteAssistRelayPreflightMessage,
  runRemoteAssistRelayPreflight,
  type RemoteAssistRelayPreflightResult,
} from "./remoteAssistRelayPreflight.ts";
import { TURN_RELAY_CHECK_TIMEOUT_MS } from "./turnRelayCheck.ts";

const accessToken = "SYNTHETIC_ACCESS_TOKEN_DO_NOT_LEAK";
const iceServers: IceServer[] = [{
  urls: ["turn:relay.example.test:3478?transport=udp"],
  username: "SYNTHETIC_TURN_USERNAME_DO_NOT_LEAK",
  credential: "SYNTHETIC_TURN_CREDENTIAL_DO_NOT_LEAK",
}];

function dependencies() {
  const controller = new AbortController();
  const calls: { iceServers: unknown[]; relay: unknown[] } = { iceServers: [], relay: [] };
  const signaling = {
    async iceServers(token: string, signal?: AbortSignal) {
      calls.iceServers.push({ token, signal });
      return iceServers;
    },
  };
  return { controller, calls, signaling };
}

function assertNoSecrets(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const secret of [accessToken, "relay.example.test", "SYNTHETIC_TURN_USERNAME_DO_NOT_LEAK", "SYNTHETIC_TURN_CREDENTIAL_DO_NOT_LEAK", "SYNTHETIC_RAW_EXCEPTION_DO_NOT_LEAK"]) {
    assert.ok(!serialized.includes(secret), `public result exposed sensitive value ${secret}`);
  }
}

test("fetches authenticated ICE configuration only when explicitly invoked and passes the abort signal to the relay check", async () => {
  const { controller, calls, signaling } = dependencies();
  const checkRelay = async (receivedServers: IceServer[], options: { signal?: AbortSignal; timeoutMs?: number }) => {
    calls.relay.push({ receivedServers, signal: options.signal, timeoutMs: options.timeoutMs });
    return { status: "passed" as const, relayProtocol: "udp" as const };
  };

  assert.equal(calls.iceServers.length, 0, "preflight must remain idle until its caller invokes it");
  const result = await runRemoteAssistRelayPreflight({
    signaling,
    accessToken,
    signal: controller.signal,
    checkRelay,
  });

  assert.deepEqual(result, { status: "passed", relayProtocol: "udp" });
  assert.equal(calls.iceServers.length, 1);
  assert.equal(calls.relay.length, 1);
  assert.equal((calls.iceServers[0] as { token: string }).token, accessToken);
  assert.deepEqual((calls.relay[0] as { receivedServers: IceServer[] }).receivedServers, iceServers);
  assert.equal((calls.relay[0] as { signal: AbortSignal }).signal, controller.signal);
  assert.equal((calls.relay[0] as { timeoutMs: number }).timeoutMs, TURN_RELAY_CHECK_TIMEOUT_MS);
  assertNoSecrets(result);
});

test("preserves each fixed relay outcome without exposing ICE details", async () => {
  const statuses: RemoteAssistRelayPreflightResult[] = [
    { status: "passed", relayProtocol: "tls" },
    { status: "turn_not_configured" },
    { status: "allocation_failed" },
    { status: "relay_connectivity_failed" },
    { status: "timeout" },
    { status: "cancelled" },
    { status: "unsupported" },
  ];

  for (const expected of statuses) {
    const { controller, signaling } = dependencies();
    const result = await runRemoteAssistRelayPreflight({
      signaling,
      accessToken,
      signal: controller.signal,
      checkRelay: async () => expected,
    });

    assert.deepEqual(result, expected, `expected fixed status ${expected.status}`);
    assertNoSecrets(result);
    assertNoSecrets(remoteAssistRelayPreflightMessage(result));
  }
});

test("maps ICE configuration failure to a fixed message and never returns the raw error", async () => {
  const { controller, calls } = dependencies();
  const signaling = {
    async iceServers() {
      throw new Error("SYNTHETIC_RAW_EXCEPTION_DO_NOT_LEAK relay.example.test SYNTHETIC_TURN_CREDENTIAL_DO_NOT_LEAK");
    },
  };

  const result = await runRemoteAssistRelayPreflight({
    signaling,
    accessToken,
    signal: controller.signal,
    checkRelay: async () => {
      calls.relay.push("unexpected");
      return { status: "passed" };
    },
  });

  assert.deepEqual(result, { status: "configuration_failed" });
  assert.equal(calls.relay.length, 0, "relay allocation must not start without ICE configuration");
  assertNoSecrets(result);
  assertNoSecrets(remoteAssistRelayPreflightMessage(result));
});

test("an already-aborted request does not fetch ICE configuration or start relay allocation", async () => {
  const { controller, calls, signaling } = dependencies();
  controller.abort();

  const result = await runRemoteAssistRelayPreflight({
    signaling,
    accessToken,
    signal: controller.signal,
    checkRelay: async () => {
      calls.relay.push("unexpected");
      return { status: "passed" };
    },
  });

  assert.deepEqual(result, { status: "cancelled" });
  assert.equal(calls.iceServers.length, 0);
  assert.equal(calls.relay.length, 0);
  assertNoSecrets(result);
});

test("cancellation during a pending ICE request suppresses late configuration and relay work", async () => {
  const { controller, calls } = dependencies();
  let resolveIceServers!: (servers: IceServer[]) => void;
  const signaling = {
    iceServers(_token: string, signal?: AbortSignal) {
      calls.iceServers.push(signal);
      return new Promise<IceServer[]>(resolve => { resolveIceServers = resolve; });
    },
  };
  const pending = runRemoteAssistRelayPreflight({
    signaling,
    accessToken,
    signal: controller.signal,
    checkRelay: async () => {
      calls.relay.push("unexpected");
      return { status: "passed" };
    },
  });

  controller.abort();
  resolveIceServers(iceServers);
  const result = await pending;

  assert.deepEqual(result, { status: "cancelled" });
  assert.equal(calls.relay.length, 0);
  assertNoSecrets(result);
});

test("signed-in relay preflight renders as an explicit local-only action without starting a check", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  let iceRequests = 0;
  try {
    const { RemoteAssistRelayPreflight } = await server.ssrLoadModule("/src/RemoteAssistRelayPreflight.tsx");
    const auth = {
      user: { id: "synthetic-user", username: "Synthetic", email: "synthetic@example.test", role: "user" },
      accessToken,
      refreshToken: "SYNTHETIC_REFRESH_TOKEN_DO_NOT_LEAK",
      expiresAt: "2030-01-01T00:00:00Z",
    } satisfies AuthResult;
    const signaling = {
      serviceURL: () => "https://assist.example.test",
      async iceServers() {
        iceRequests += 1;
        return iceServers;
      },
    };
    const html = renderToStaticMarkup(createElement(RemoteAssistRelayPreflight, { auth, signaling }));

    assert.match(html, /aria-label="本机 TURN 中继检查"/);
    assert.match(html, /开始检查/, "preflight must require an explicit user action");
    assert.match(html, /少量中继流量/, "the local test must disclose its expected traffic");
    assert.match(html, /结果只验证本机/, "the result scope must remain local to this device");
    assert.equal(iceRequests, 0, "rendering the signed-in page must not fetch ICE settings or allocate a relay");
    assertNoSecrets(html);
  } finally {
    await server.close();
  }
});
