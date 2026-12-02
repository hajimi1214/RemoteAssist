import assert from "node:assert/strict";
import test from "node:test";
import { waitForDirectHostReady } from "./sessionLifecycle.ts";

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

test("direct host stops immediately when signaling fails after ready but before native startup finishes", async () => {
  for (const event of ["close", "error"] as const) {
    const socket = fakeWebSocket();
    const teardown: string[] = [];
    const handshake = waitForDirectHostReady(socket, "session-1", "host-token", () => true, reason => {
      teardown.push(reason);
      // This is the same fail/stop callback used by useDirectHost and represents
      // its first native clear before pending authorization/capture setup settles.
      teardown.push("clear-native-capture", "disconnect-session");
    });
    ready(socket);
    await handshake.ready;

    if (event === "close") socket.onclose?.call(socket, new CloseEvent("close", { code: 1006 }));
    else socket.onerror?.call(socket, new Event("error"));

    assert.deepEqual(teardown, [event, "clear-native-capture", "disconnect-session"]);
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
