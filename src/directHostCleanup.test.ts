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
  let status = { active: true, name: "Controller", error: "设备信令已断开，已停止远程访问。" };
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
  assert.deepEqual(status, { active: false, name: "", error: "设备信令已断开，已停止远程访问。" });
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
