import assert from "node:assert/strict";
import test from "node:test";
import { AuthStateGuard } from "./authPersistence.ts";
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

test("server switching verifies the cleared scope synchronously before saving and reloading", async () => {
  const operations: string[] = [];
  await switchServerAfterAuthClear(
    () => {}, async () => {}, async () => {},
    () => { operations.push("save"); },
    () => { operations.push("reload"); },
    () => { operations.push("verify-cleared-scope"); }
  );
  assert.deepEqual(operations, ["verify-cleared-scope", "save", "reload"]);
});

test("server switching verifies the original identity after teardown and before clearing credentials", async () => {
  const operations: string[] = [];
  await switchServerAfterAuthClear(
    () => {},
    async () => { operations.push("stop-session"); },
    async () => { operations.push("clear-auth"); },
    () => { operations.push("save"); },
    () => { operations.push("reload"); },
    () => { operations.push("verify-cleared-scope"); },
    () => { operations.push("verify-original-identity"); }
  );
  assert.deepEqual(operations, ["stop-session", "verify-original-identity", "clear-auth", "verify-cleared-scope", "save", "reload"]);
});

for (const clearNewLogin of [false, true]) {
  test(`a new login during teardown cancels the old switch${clearNewLogin ? " even after another logout" : ""}`, async () => {
    const guard = new AuthStateGuard<{ account: string }>(null);
    const identityGeneration = guard.identityGeneration;
    let finishTeardown!: () => void;
    const teardown = new Promise<void>(resolve => { finishTeardown = resolve; });
    const operations: string[] = [];
    const switching = switchServerAfterAuthClear(
      () => {},
      () => teardown,
      async () => { operations.push("clear-auth"); },
      () => { operations.push("save"); },
      () => { operations.push("reload"); },
      () => {},
      () => {
        if (guard.identityGeneration !== identityGeneration) throw new Error("stored_auth_clear_failed");
      }
    );

    const next = { account: "synthetic-new-login" };
    guard.commit(guard.begin(next), next);
    if (clearNewLogin) guard.commit(guard.begin(null), null);
    finishTeardown();

    await assert.rejects(switching, /stored_auth_clear_failed/);
    assert.deepEqual(operations, []);
    assert.equal(guard.current, clearNewLogin ? null : next);
  });
}

test("an identity change in the final clear continuation prevents address save even after another logout", async () => {
  const guard = new AuthStateGuard({ account: "synthetic-original" });
  const epoch = guard.identityGeneration;
  let saved = false;
  let reloaded = false;
  await assert.rejects(switchServerAfterAuthClear(
    () => {}, async () => {},
    async () => {
      guard.commit(guard.begin(null), null);
      queueMicrotask(() => {
        const next = { account: "synthetic-next" };
        guard.commit(guard.begin(next), next);
        guard.commit(guard.begin(null), null);
      });
    },
    () => { saved = true; },
    () => { reloaded = true; },
    () => {
      if (guard.current !== null || guard.identityGeneration !== epoch) {
        throw new Error("stored_auth_clear_failed");
      }
    }
  ), /stored_auth_clear_failed/);
  assert.equal(guard.current, null);
  assert.equal(saved, false);
  assert.equal(reloaded, false);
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
