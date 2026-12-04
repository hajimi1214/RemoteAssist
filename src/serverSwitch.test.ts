import assert from "node:assert/strict";
import test from "node:test";
import { stopNativeSessionsForServerSwitch, switchServerAfterAuthClear } from "./serverSwitch.ts";

test("server switching stops the active session before clearing authentication and saving the new address", async () => {
  const operations: string[] = [];

  await switchServerAfterAuthClear(
    () => { operations.push("verify-address-storage"); },
    async () => { operations.push("stop-session"); },
    async () => { operations.push("clear-auth"); },
    () => { operations.push("save-address"); },
    () => { operations.push("reload"); },
  );

  assert.deepEqual(operations, ["verify-address-storage", "stop-session", "clear-auth", "save-address", "reload"]);
});

test("server switching does not clear authentication or save the new address before session teardown finishes", async () => {
  const operations: string[] = [];
  let finishTeardown: (() => void) | undefined;
  const teardown = new Promise<void>(resolve => { finishTeardown = resolve; });

  const switching = switchServerAfterAuthClear(
    () => { operations.push("verify-address-storage"); },
    async () => { operations.push("stop-session-start"); await teardown; operations.push("stop-session-finished"); },
    async () => { operations.push("clear-auth"); },
    () => { operations.push("save-address"); },
    () => { operations.push("reload"); },
  );

  await Promise.resolve();
  assert.deepEqual(operations, ["verify-address-storage", "stop-session-start"]);
  finishTeardown!();
  await switching;

  assert.deepEqual(operations, ["verify-address-storage", "stop-session-start", "stop-session-finished", "clear-auth", "save-address", "reload"]);
});

test("server switching leaves authentication and address unchanged when session teardown fails", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      () => { operations.push("verify-address-storage"); },
      async () => { operations.push("stop-session"); throw new Error("native_capture_clear_failed"); },
      async () => { operations.push("clear-auth"); },
      () => { operations.push("save-address"); },
      () => { operations.push("reload"); },
    ),
    /native_capture_clear_failed/,
  );

  assert.deepEqual(operations, ["verify-address-storage", "stop-session"]);
});

test("server switching leaves the saved address unchanged when authentication cannot be cleared", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      () => { operations.push("verify-address-storage"); },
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

  assert.deepEqual(operations, ["verify-address-storage", "stop-session", "clear-auth"]);
});

test("server switching preserves authentication and address when native input authorization cannot be cleared", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      () => { operations.push("verify-address-storage"); },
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

  assert.deepEqual(operations, ["verify-address-storage", "clear-input-authorization"]);
});

test("server address storage failure happens before session teardown or credential removal", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      () => { operations.push("verify-address-storage"); throw new Error("server_address_storage_unavailable"); },
      async () => { operations.push("stop-session"); },
      async () => { operations.push("clear-auth"); },
      () => { operations.push("save-address"); },
      () => { operations.push("reload"); }
    ),
    /server_address_storage_unavailable/
  );

  assert.deepEqual(operations, ["verify-address-storage"]);
});

test("server address write failure after credential clearing does not reload and reports the committed phase", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      () => { operations.push("verify-address-storage"); },
      async () => { operations.push("stop-session"); },
      async () => { operations.push("clear-auth"); },
      () => { operations.push("save-address"); throw new Error("Storage became unavailable"); },
      () => { operations.push("reload"); }
    ),
    /server_address_save_after_auth_clear_failed/
  );

  assert.deepEqual(operations, ["verify-address-storage", "stop-session", "clear-auth", "save-address"]);
});
