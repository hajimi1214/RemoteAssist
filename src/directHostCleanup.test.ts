import assert from "node:assert/strict";
import test from "node:test";
import { markDirectHostInactive, stopDirectHostSession } from "./directHostCleanup.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function session(overrides: Record<string, unknown> = {}) {
  const events: string[] = [];
  const socket = {
    readyState: 3,
    send: (_data: string) => {},
    onclose: () => undefined,
    onerror: () => undefined,
    onmessage: () => undefined,
    close: () => events.push("socket.close"),
  };
  const value = {
    pending: { id: "session-1", hostToken: "host-token" },
    requestId: "request-1",
    socket,
    peer: { close: () => events.push("peer.close") },
    capture: { stop: () => events.push("capture.stop") },
    stopped: false,
    ...overrides,
  };
  return { value, events };
}

test("direct host cleanup clears immediately, waits for startup, then clears again once", async () => {
  const authorization = deferred<{ controllerToken: string }>();
  const captureStart = deferred<{ stop: () => void }>();
  const { value, events } = session({ authorization: authorization.promise, captureStart: captureStart.promise });
  let clearCount = 0;
  let cleanupPending: Promise<void> | undefined;
  let cleanupSucceeded = 0;
  let cleanupFailed = 0;
  let status = { active: true, name: "Controller", error: "屏幕采集已中断，当前远程访问已停止且输入授权已撤销。请确认被控电脑桌面已解锁，再从设备列表手动重新连接；不会自动连接。" };
  const cleanup = () => stopDirectHostSession(value, {
    markStopping: () => events.push("mark-stopping"),
    clearNativeCapture: () => {
      clearCount += 1;
      events.push(`clear-${clearCount}`);
      if (clearCount === 1) return Promise.reject(new Error("first clear is best-effort"));
      return Promise.resolve();
    },
    disconnectSession: async () => { events.push("signaling.disconnect"); throw new Error("server already stopped"); },
    onCleanupPending: (_requestId, promise) => { cleanupPending = promise; events.push("cleanup.pending"); },
    onCleanupSucceeded: () => { status = markDirectHostInactive(status); cleanupSucceeded += 1; events.push("cleanup.succeeded"); },
    onCleanupFailed: () => { cleanupFailed += 1; },
    onSessionDetached: () => events.push("session.detached"),
  });

  const firstStop = cleanup();
  assert.equal(cleanup(), firstStop);
  assert.equal(cleanupPending, firstStop);
  assert.equal(value.stopped, true);
  assert.deepEqual(events.slice(0, 8), [
    "mark-stopping", "peer.close", "capture.stop", "socket.close", "clear-1",
    "cleanup.pending", "signaling.disconnect", "session.detached",
  ]);
  await Promise.resolve();
  assert.equal(clearCount, 1, "the final clear waits for authorization and capture startup");

  authorization.resolve({ controllerToken: "controller-token" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(clearCount, 1, "cleanup waits for an in-flight capture start");

  captureStart.resolve({ stop: () => events.push("late-capture.stop") });
  await firstStop;
  assert.equal(clearCount, 2);
  assert.equal(cleanupSucceeded, 1);
  assert.equal(cleanupFailed, 0);
  assert.deepEqual(status, { active: false, name: "", error: "屏幕采集已中断，当前远程访问已停止且输入授权已撤销。请确认被控电脑桌面已解锁，再从设备列表手动重新连接；不会自动连接。" });
  assert.ok(events.indexOf("late-capture.stop") < events.indexOf("clear-2"));
});

test("final native clear failure is reported and repeated stop shares cleanup", async () => {
  const { value, events } = session();
  let clearCount = 0;
  const errors: unknown[] = [];
  const cleanup = () => stopDirectHostSession(value, {
    markStopping: () => events.push("mark-stopping"),
    clearNativeCapture: async () => {
      clearCount += 1;
      if (clearCount === 2) throw new Error("injected native clear failure");
    },
    disconnectSession: async () => undefined,
    onCleanupPending: () => undefined,
    onCleanupSucceeded: () => events.push("cleanup.succeeded"),
    onCleanupFailed: error => { errors.push(error); events.push("cleanup.failed"); },
    onSessionDetached: () => undefined,
  });

  const firstStop = cleanup();
  assert.equal(cleanup(), firstStop);
  await assert.rejects(firstStop, { message: "injected native clear failure" });
  assert.equal(clearCount, 2);
  assert.deepEqual(errors.map(error => (error as Error).message), ["injected native clear failure"]);
  assert.ok(events.includes("cleanup.failed"));
  assert.ok(!events.includes("cleanup.succeeded"));
});

for (const sendFails of [false, true]) {
  test(`host termination notifies the socket before closing and preserves cleanup${sendFails ? " when send fails" : ""}`, async () => {
    const { value, events } = session();
    value.socket.readyState = 1;
    value.socket.send = data => {
      const message = JSON.parse(data);
      assert.equal(value.stopped, true);
      assert.equal(message.type, "disconnect");
      assert.equal(message.sessionId, value.pending.id);
      assert.equal(message.sessionToken, value.pending.hostToken);
      assert.ok(message.ts > 0);
      events.push("socket.terminate");
      if (sendFails) throw new Error("synthetic-send-failure");
    };
    await stopDirectHostSession(value, {
      markStopping: () => events.push("mark-stopping"),
      clearNativeCapture: async () => { events.push("native.clear"); },
      disconnectSession: async () => { events.push("http.disconnect"); },
      onCleanupPending: () => {}, onCleanupSucceeded: () => events.push("complete"),
      onCleanupFailed: () => assert.fail("send failure must not block local cleanup"),
      onSessionDetached: () => {},
    });
    assert.deepEqual(events.slice(0, 5), ["mark-stopping", "peer.close", "capture.stop", "socket.terminate", "socket.close"]);
    assert.equal(events.filter(event => event === "native.clear").length, 2);
    assert.equal(events.filter(event => event === "http.disconnect").length, 1);
    assert.equal(events.at(-1), "complete");
  });
}
