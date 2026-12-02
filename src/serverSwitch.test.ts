import assert from "node:assert/strict";
import test from "node:test";
import { stopNativeSessionsForServerSwitch, switchServerAfterAuthClear } from "./serverSwitch.ts";

test("server switching stops the active session before clearing authentication and saving the new address", async () => {
  const operations: string[] = [];

  await switchServerAfterAuthClear(
    async () => { operations.push("stop-session"); },
    async () => { operations.push("clear-auth"); },
    () => { operations.push("save-address"); },
    () => { operations.push("reload"); },
  );

  assert.deepEqual(operations, ["stop-session", "clear-auth", "save-address", "reload"]);
});

test("server switching does not clear authentication or save the new address before session teardown finishes", async () => {
  const operations: string[] = [];
  let finishTeardown: (() => void) | undefined;
  const teardown = new Promise<void>(resolve => { finishTeardown = resolve; });

  const switching = switchServerAfterAuthClear(
    async () => { operations.push("stop-session-start"); await teardown; operations.push("stop-session-finished"); },
    async () => { operations.push("clear-auth"); },
    () => { operations.push("save-address"); },
    () => { operations.push("reload"); },
  );

  await Promise.resolve();
  assert.deepEqual(operations, ["stop-session-start"]);
  finishTeardown!();
  await switching;

  assert.deepEqual(operations, ["stop-session-start", "stop-session-finished", "clear-auth", "save-address", "reload"]);
});

test("server switching leaves authentication and address unchanged when session teardown fails", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      async () => { operations.push("stop-session"); throw new Error("native_capture_clear_failed"); },
      async () => { operations.push("clear-auth"); },
      () => { operations.push("save-address"); },
      () => { operations.push("reload"); },
    ),
    /native_capture_clear_failed/,
  );

  assert.deepEqual(operations, ["stop-session"]);
});

test("server switching leaves the saved address unchanged when authentication cannot be cleared", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      async () => { operations.push("stop-session"); },
      async () => {
        operations.push("clear-auth");
        throw new Error("credential_store_clear_failed");
      },
      () => { operations.push("save-address"); },
      () => { operations.push("reload"); },
    ),
    /credential_store_clear_failed/,
  );

  assert.deepEqual(operations, ["stop-session", "clear-auth"]);
});

test("server switching preserves authentication and address when native input authorization cannot be cleared", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      () => stopNativeSessionsForServerSwitch(
        async () => {
          operations.push("clear-input-authorization");
          throw new Error("injected_native_clear_failure");
        },
        async () => { operations.push("stop-direct-host"); },
        async () => { operations.push("stop-code-assist-host"); },
      ),
      async () => { operations.push("clear-auth"); },
      () => { operations.push("save-address"); },
      () => { operations.push("reload"); },
    ),
    /native_capture_clear_failed/,
  );

  assert.deepEqual(operations, ["clear-input-authorization"]);
});
