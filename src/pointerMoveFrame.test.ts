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

test("the default pointer coalescer schedules a task instead of waiting for display refresh", () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  let nextId = 0;
  const callbacks = new Map<number, () => void>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout(callback: () => void, delay: number) {
        assert.equal(delay, 0);
        const id = ++nextId;
        callbacks.set(id, callback);
        return id;
      },
      clearTimeout(id: number) { callbacks.delete(id); },
    },
  });
  try {
    const sent: number[] = [];
    const queue = new LatestFrame(value => sent.push(value));
    queue.push(1);
    queue.push(2);
    assert.deepEqual(sent, []);
    assert.equal(callbacks.size, 1);
    callbacks.values().next().value?.();
    assert.deepEqual(sent, [2]);
  } finally {
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow);
    else Reflect.deleteProperty(globalThis, "window");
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
