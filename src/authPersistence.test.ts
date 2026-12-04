import assert from "node:assert/strict";
import test from "node:test";
import { commitAfterPersistence } from "./authPersistence.ts";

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
