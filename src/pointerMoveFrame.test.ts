import assert from "node:assert/strict";
import test from "node:test";
import { LatestFrame } from "./pointerMoveFrame.ts";

function createScheduler() {
  let nextId = 1;
  const callbacks = new Map<number, () => void>();
  const allCallbacks = new Map<number, () => void>();
  return {
    schedule(callback: () => void) {
      const id = nextId++;
      callbacks.set(id, callback);
      allCallbacks.set(id, callback);
      return id;
    },
    cancel(id: number) { callbacks.delete(id); },
    run(id: number) {
      const callback = callbacks.get(id);
      callbacks.delete(id);
      callback?.();
    },
    runEvenIfCanceled(id: number) { allCallbacks.get(id)?.(); },
    pending() { return [...callbacks.keys()]; }
  };
}

test("an idle pointer move sends immediately and the rest of a burst coalesces to one frame", () => {
  const scheduler = createScheduler();
  const sent: number[] = [];
  const queue = new LatestFrame(value => sent.push(value), scheduler.schedule, scheduler.cancel);

  queue.push(1);
  assert.deepEqual(sent, [1], "the first movement is not delayed by a frame");
  queue.push(2);
  queue.push(3);

  assert.equal(scheduler.pending().length, 1);
  scheduler.run(scheduler.pending()[0]!);
  assert.deepEqual(sent, [1, 3]);
});

test("the default pointer coalescer sends the first move immediately and flushes the rest in a microtask", async () => {
  const sent: number[] = [];
  const queue = new LatestFrame(value => sent.push(value));
  queue.push(1);
  queue.push(2);
  assert.deepEqual(sent, [1]);
  await Promise.resolve();
  assert.deepEqual(sent, [1, 2]);
});

test("duplicate pointer coordinates are not sent again across frame windows", () => {
  const scheduler = createScheduler();
  const sent: Array<{ clientX: number; clientY: number; button: number; sessionKey?: string }> = [];
  const queue = new LatestFrame(value => sent.push(value), scheduler.schedule, scheduler.cancel);
  const move = { clientX: 10, clientY: 20, button: 0, sessionKey: "session:1" };

  queue.push(move);
  queue.push({ ...move });
  assert.deepEqual(sent, [move]);
  assert.equal(scheduler.pending().length, 1);
  scheduler.run(scheduler.pending()[0]!);
  queue.push({ ...move });
  assert.deepEqual(sent, [move]);

  queue.push({ ...move, sessionKey: "session:2" });
  assert.deepEqual(sent, [move, { ...move, sessionKey: "session:2" }]);

  queue.discard();
  queue.push({ ...move, sessionKey: "session:2" });
  assert.deepEqual(sent, [move, { ...move, sessionKey: "session:2" }, { ...move, sessionKey: "session:2" }]);
});

test("the browser default coalesces pointer bursts to one animation frame", () => {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const callbacks = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let nextId = 0;
  globalThis.requestAnimationFrame = callback => {
    const id = ++nextId;
    callbacks.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = id => { cancelled.push(id); callbacks.delete(id); };
  try {
    const sent: number[] = [];
    const queue = new LatestFrame(value => sent.push(value));
    queue.push(1); queue.push(2); queue.push(3);
    assert.deepEqual(sent, [1]);
    assert.equal(callbacks.size, 1);
    const [frameId, callback] = [...callbacks.entries()][0]!;
    callbacks.delete(frameId);
    callback(0);
    assert.deepEqual(sent, [1, 3]);
    assert.equal(callbacks.size, 1, "continuous movement keeps one frame window open");

    queue.push(4);
    queue.push(5);
    const staleFrameId = [...callbacks.keys()][0]!;
    queue.discard();
    assert.deepEqual(cancelled, [staleFrameId]);
    assert.equal(callbacks.has(staleFrameId), false);
    assert.deepEqual(sent, [1, 3]);
    queue.push(6);
    assert.deepEqual(sent, [1, 3, 6], "the first move after an idle frame is sent immediately");
    queue.close();
  } finally {
    globalThis.requestAnimationFrame = originalRequest;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});

test("flush preserves edge ordering and invalidates the scheduled callback", () => {
  const scheduler = createScheduler();
  const sent: string[] = [];
  const queue = new LatestFrame(value => sent.push(value), scheduler.schedule, scheduler.cancel);

  queue.push("move");
  queue.push("pending-move");
  const staleFrame = scheduler.pending()[0]!;
  queue.flush();
  sent.push("key-edge");
  queue.push("next-move");
  scheduler.runEvenIfCanceled(staleFrame);

  assert.deepEqual(sent, ["move", "pending-move", "key-edge", "next-move"]);
  assert.equal(scheduler.pending().length, 1);
  scheduler.run(scheduler.pending()[0]!);
  assert.deepEqual(sent, ["move", "pending-move", "key-edge", "next-move"]);
});

test("discard and close prevent stale movement from crossing input barriers", () => {
  const scheduler = createScheduler();
  const sent: number[] = [];
  const queue = new LatestFrame(value => sent.push(value), scheduler.schedule, scheduler.cancel);

  queue.push(1);
  queue.push(2);
  const staleFrame = scheduler.pending()[0]!;
  queue.discard();
  scheduler.runEvenIfCanceled(staleFrame);
  queue.push(3);
  queue.close();
  queue.push(4);
  queue.flush();

  assert.deepEqual(sent, [1, 3]);
  assert.deepEqual(scheduler.pending(), []);
});
