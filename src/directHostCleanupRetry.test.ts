import assert from "node:assert/strict";
import test from "node:test";
import { DirectHostCleanupRetryRegistry } from "./directHostCleanupRetry.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test("a failed cleanup stays available to a later hook owner until request-scoped clear succeeds", async () => {
  const registry = new DirectHostCleanupRetryRegistry();
  const clear = deferred<void>();
  const calls: string[] = [];
  registry.register("old-request", async requestId => {
    calls.push(requestId);
    await clear.promise;
  });

  const snapshot = registry.getSnapshot();
  assert.deepEqual(snapshot, ["old-request"]);
  assert.equal(registry.hasPending(), true);

  const laterOwnerRetry = registry.retryAll();
  assert.deepEqual(registry.getSnapshot(), snapshot, "the pending request remains visible during retry");
  await Promise.resolve();
  assert.deepEqual(calls, ["old-request"]);
  clear.resolve();
  await laterOwnerRetry;

  assert.equal(registry.hasPending(), false);
  assert.deepEqual(registry.getSnapshot(), []);
});
test("an in-flight session cleanup blocks new owners and a failed attempt becomes retryable", async () => {
  const registry = new DirectHostCleanupRetryRegistry();
  const sessionCleanup = deferred<void>();
  let retryCalls = 0;
  registry.register("request-1", async () => { retryCalls += 1; }, sessionCleanup.promise);

  const laterOwnerWait = registry.retryAll();
  assert.equal(retryCalls, 0, "do not race a second clear against authorization or capture startup");
  sessionCleanup.reject(new Error("injected final clear failure"));
  await assert.rejects(laterOwnerWait, { message: "injected final clear failure" });
  assert.deepEqual(registry.getSnapshot(), ["request-1"]);

  await registry.retryAll();
  assert.equal(retryCalls, 1);
  assert.equal(registry.hasPending(), false);
});

test("repeated retries for one request share the same clear operation", async () => {
  const registry = new DirectHostCleanupRetryRegistry();
  const clear = deferred<void>();
  let calls = 0;
  registry.register("request-1", async () => {
    calls += 1;
    await clear.promise;
  });

  const first = registry.retry("request-1");
  const second = registry.retry("request-1");
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(calls, 1);
  clear.resolve();
  await Promise.all([first, second]);
  assert.equal(registry.hasPending(), false);
});

test("failed retries remain pending and an old request never clears a different request", async () => {
  const registry = new DirectHostCleanupRetryRegistry();
  const cleared: string[] = [];
  registry.register("old-request", async requestId => {
    if (cleared.length === 0) throw new Error("temporary IPC failure");
    cleared.push(requestId);
  });
  registry.register("new-request", async requestId => { cleared.push(requestId); });

  await assert.rejects(registry.retry("old-request"), { message: "temporary IPC failure" });
  assert.deepEqual(registry.getSnapshot(), ["old-request", "new-request"]);
  await registry.retry("new-request");
  assert.deepEqual(cleared, ["new-request"]);
  assert.deepEqual(registry.getSnapshot(), ["old-request"]);
  await registry.retry("old-request");
  assert.deepEqual(cleared, ["new-request", "old-request"]);
  assert.deepEqual(registry.getSnapshot(), []);
});
