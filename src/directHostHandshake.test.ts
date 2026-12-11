import assert from "node:assert/strict";
import test from "node:test";
import { DIRECT_HOST_AUTHENTICATION_REJECTED, waitForDirectHostReady } from "./sessionLifecycle.ts";

function fakeWebSocket(): WebSocket & { sent: string[] } {
  return {
    onopen: null,
    onerror: null,
    onclose: null,
    onmessage: null,
    sent: [],
    send(data: string) { this.sent.push(data); },
  } as unknown as WebSocket & { sent: string[] };
}

function ready(socket: WebSocket): void {
  socket.onmessage?.call(socket, new MessageEvent("message", { data: JSON.stringify({ sessionId: "session-1", type: "ready" }) }));
}

test("direct host fails the handshake when the socket closes before ready", async () => {
  const socket = fakeWebSocket();
  const afterReadyFailures: string[] = [];
  const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => true, reason => afterReadyFailures.push(reason));
  socket.onopen?.call(socket, new Event("open"));
  assert.deepEqual(JSON.parse(socket.sent[0]), { type: "authenticate", token: "host-token" });
  socket.onclose?.call(socket, new CloseEvent("close", { code: 1001 }));

  await assert.rejects(handshake.ready, { message: "device_disconnected" });
  assert.deepEqual(afterReadyFailures, []);
});

test("direct host preserves a non-retryable authentication rejection before ready without exposing the close reason", async () => {
  const socket = fakeWebSocket();
  const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => true, () => undefined);
  socket.onopen?.call(socket, new Event("open"));
  socket.onclose?.call(socket, new CloseEvent("close", { code: 1008, reason: "invalid_authentication: server secret" }));

  await assert.rejects(handshake.ready, error => {
    assert.equal((error as Error).message, DIRECT_HOST_AUTHENTICATION_REJECTED);
    assert.doesNotMatch((error as Error).message, /invalid_authentication|server secret/);
    return true;
  });
});

test("dispatches close and error to teardown immediately after ready while startup is pending", async () => {
  for (const event of ["close", "error"] as const) {
    const socket = fakeWebSocket();
    const teardownReasons: string[] = [];
    const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => true, reason => teardownReasons.push(reason));
    ready(socket);
    await handshake.ready;

    if (event === "close") socket.onclose?.call(socket, new CloseEvent("close", { code: 1006 }));
    else socket.onerror?.call(socket, new Event("error"));

    assert.deepEqual(teardownReasons, [event]);
  }
});

test("post-ready signaling failures are idempotent and ignored for a stale session", async () => {
  const socket = fakeWebSocket();
  let current = true;
  const teardown: string[] = [];
  const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => current, reason => teardown.push(reason));
  ready(socket);
  await handshake.ready;
  socket.onerror?.call(socket, new Event("error"));
  socket.onclose?.call(socket, new CloseEvent("close", { code: 1006 }));
  assert.deepEqual(teardown, ["error"]);

  const staleSocket = fakeWebSocket();
  const staleTeardown: string[] = [];
  const staleHandshake = waitForDirectHostReady(staleSocket, "session-1", "old-token", () => current, reason => staleTeardown.push(reason));
  ready(staleSocket);
  await staleHandshake.ready;
  current = false;
  staleSocket.onclose?.call(staleSocket, new CloseEvent("close", { code: 1001 }));
  assert.deepEqual(staleTeardown, []);
});

test("direct host marks a post-ready 1008 authentication rejection separately from a recoverable close", async () => {
  const socket = fakeWebSocket();
  const teardown: string[] = [];
  const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => true, reason => teardown.push(reason));
  ready(socket);
  await handshake.ready;
  socket.onclose?.call(socket, new CloseEvent("close", { code: 1008, reason: "invalid_authentication: server secret" }));

  assert.deepEqual(teardown, ["authentication_rejected"]);
});

test("direct host keeps post-ready 1001 service closure recoverable", async () => {
  const socket = fakeWebSocket();
  const teardown: string[] = [];
  const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => true, reason => teardown.push(reason));
  ready(socket);
  await handshake.ready;
  socket.onclose?.call(socket, new CloseEvent("close", { code: 1001 }));

  assert.deepEqual(teardown, ["close"]);
});
