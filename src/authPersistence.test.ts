import assert from "node:assert/strict";
import test from "node:test";
import {
  commitAfterPersistence,
  credentialPersistenceFailureMessage,
  enqueueCredentialOperation,
  executeCredentialPersistenceAction,
  settleCredentialOperation
} from "./authPersistence.ts";

test("persisted auth state is committed only after credential storage succeeds", async () => {
  const operations: string[] = [];

  await commitAfterPersistence(
    async () => { operations.push("credential-write"); },
    () => { operations.push("state-commit"); }
  );

  assert.deepEqual(operations, ["credential-write", "state-commit"]);
});

test("failed credential persistence leaves the current auth state uncommitted", async () => {
  const operations: string[] = [];

  await assert.rejects(
    commitAfterPersistence(
      async () => { operations.push("credential-delete"); throw new Error("credential_store_delete_failed"); },
      () => { operations.push("state-commit"); }
    ),
    /credential_store_delete_failed/
  );

  assert.deepEqual(operations, ["credential-delete"]);
});

test("a failed remembered-login write is reported and can be retried", async () => {
  let legacyValue: string | null = "legacy-auth";
  let issue: string | null = null;
  let attempts = 0;
  const action = { kind: "write" as const, authState: "secure-auth" };
  const persist = () => executeCredentialPersistenceAction(action, {
    write: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("credential_store_write_failed");
    },
    delete: async () => undefined,
    removeLegacy: () => { legacyValue = null; }
  });

  const firstAttempt = await settleCredentialOperation(
    persist,
    () => { issue = null; },
    () => { issue = "credential-save-failed"; }
  );
  assert.equal(firstAttempt, false);
  assert.equal(issue, "credential-save-failed");
  assert.equal(legacyValue, "legacy-auth");

  const retry = await settleCredentialOperation(
    persist,
    () => { issue = null; },
    () => { issue = "credential-save-failed"; }
  );
  assert.equal(retry, true);
  assert.equal(issue, null);
  assert.equal(legacyValue, null);
});

test("failed credential deletion is reported and remains retryable", async () => {
  let legacyValue: string | null = "legacy-auth";
  let issue: string | null = null;
  let attempts = 0;
  const action = { kind: "delete" as const };
  const remove = () => executeCredentialPersistenceAction(action, {
    write: async () => undefined,
    delete: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("credential_store_delete_failed");
    },
    removeLegacy: () => { legacyValue = null; }
  });

  const firstAttempt = await settleCredentialOperation(
    remove,
    () => { issue = null; },
    () => { issue = "credential-delete-failed"; }
  );
  assert.equal(firstAttempt, false);
  assert.equal(issue, "credential-delete-failed");
  assert.equal(legacyValue, "legacy-auth");

  const retry = await settleCredentialOperation(
    remove,
    () => { issue = null; },
    () => { issue = "credential-delete-failed"; }
  );
  assert.equal(retry, true);
  assert.equal(issue, null);
  assert.equal(legacyValue, null);
});

test("legacy login data is removed only after the native credential write succeeds", async () => {
  let legacyValue: string | null = "legacy-auth";
  const operations: string[] = [];

  await assert.rejects(
    executeCredentialPersistenceAction(
      { kind: "migrate", authState: "secure-auth" },
      {
        write: async () => { operations.push("write"); throw new Error("credential_store_write_failed"); },
        delete: async () => { operations.push("delete"); },
        removeLegacy: () => { operations.push("remove-legacy"); legacyValue = null; }
      }
    ),
    /credential_store_write_failed/
  );

  assert.deepEqual(operations, ["write"]);
  assert.equal(legacyValue, "legacy-auth");
});

test("successful credential save precedes removal of the legacy copy", async () => {
  let legacyValue: string | null = "legacy-auth";
  const operations: string[] = [];

  await executeCredentialPersistenceAction(
    { kind: "migrate", authState: "secure-auth" },
    {
      write: async authState => { operations.push(`write:${authState}`); },
      delete: async () => { operations.push("delete"); },
      removeLegacy: () => { operations.push("remove-legacy"); legacyValue = null; }
    }
  );

  assert.deepEqual(operations, ["write:secure-auth", "remove-legacy"]);
  assert.equal(legacyValue, null);
});

test("credential persistence warnings describe saved-login and legacy-copy risks", () => {
  const deleteMessage = credentialPersistenceFailureMessage({ kind: "delete" }, new Error("credential_store_delete_failed"));
  const writeMessage = credentialPersistenceFailureMessage({ kind: "write", authState: "secure-auth" }, new Error("credential_store_write_failed"));
  const migrationMessage = credentialPersistenceFailureMessage({ kind: "migrate", authState: "secure-auth" }, new Error("credential_store_write_failed"));

  assert.match(deleteMessage, /重启时仍可能恢复之前的登录状态/);
  assert.match(writeMessage, /可能恢复之前保存的登录状态/);
  assert.match(migrationMessage, /旧版本地凭据仍保留/);
});

test("credential operations stay ordered after a failed operation", async () => {
  const operations: string[] = [];
  const first = enqueueCredentialOperation(Promise.resolve(), async () => {
    operations.push("first-start");
    throw new Error("failure");
  });
  const second = enqueueCredentialOperation(first.queue, async () => {
    operations.push("second");
  });

  await assert.rejects(first.pending, /failure/);
  await second.pending;
  assert.deepEqual(operations, ["first-start", "second"]);
});
