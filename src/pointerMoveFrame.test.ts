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

test("a pointer burst schedules one frame and sends only its latest sample", () => {
  const scheduler = createScheduler();
  const sent: number[] = [];
  const queue = new LatestFrame(value => sent.push(value), scheduler.schedule, scheduler.cancel);

  queue.push(1);
  queue.push(2);
  queue.push(3);

  assert.equal(scheduler.pending().length, 1);
  scheduler.run(scheduler.pending()[0]!);
  assert.deepEqual(sent, [3]);
});

test("the default pointer coalescer flushes in a microtask before the next timer task", async () => {
  const sent: number[] = [];
  const queue = new LatestFrame(value => sent.push(value));
  queue.push(1);
  queue.push(2);
  assert.deepEqual(sent, []);
  await Promise.resolve();
  assert.deepEqual(sent, [2]);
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
    assert.equal(callbacks.size, 1);
    const [frameId, callback] = [...callbacks.entries()][0]!;
    callbacks.delete(frameId);
    callback(0);
    assert.deepEqual(sent, [3]);

    queue.push(4);
    const staleFrameId = [...callbacks.keys()][0]!;
    queue.discard();
    assert.deepEqual(cancelled, [staleFrameId]);
    assert.equal(callbacks.has(staleFrameId), false);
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
  const staleFrame = scheduler.pending()[0]!;
  queue.flush();
  sent.push("key-edge");
  queue.push("next-move");
  scheduler.runEvenIfCanceled(staleFrame);

  assert.deepEqual(sent, ["move", "key-edge"]);
  assert.equal(scheduler.pending().length, 1);
  scheduler.run(scheduler.pending()[0]!);
  assert.deepEqual(sent, ["move", "key-edge", "next-move"]);
});

test("discard and close prevent stale movement from crossing input barriers", () => {
  const scheduler = createScheduler();
  const sent: number[] = [];
  const queue = new LatestFrame(value => sent.push(value), scheduler.schedule, scheduler.cancel);

  queue.push(1);
  const staleFrame = scheduler.pending()[0]!;
  queue.discard();
  scheduler.runEvenIfCanceled(staleFrame);
  queue.push(2);
  queue.close();
  queue.push(3);
  queue.flush();

  assert.deepEqual(sent, []);
  assert.deepEqual(scheduler.pending(), []);
});
