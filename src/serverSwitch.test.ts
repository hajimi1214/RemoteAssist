import assert from "node:assert/strict";
import test from "node:test";
import { switchServerAfterAuthClear } from "./serverSwitch.ts";

test("server switching clears old authentication before saving the new address and reloading", async () => {
  const operations: string[] = [];

  await switchServerAfterAuthClear(
    async () => { operations.push("clear-auth"); },
    () => { operations.push("save-address"); },
    () => { operations.push("reload"); },
  );

  assert.deepEqual(operations, ["clear-auth", "save-address", "reload"]);
});

test("server switching leaves the saved address unchanged when authentication cannot be cleared", async () => {
  const operations: string[] = [];

  await assert.rejects(
    switchServerAfterAuthClear(
      async () => {
        operations.push("clear-auth");
        throw new Error("credential_store_clear_failed");
      },
      () => { operations.push("save-address"); },
      () => { operations.push("reload"); },
    ),
    /credential_store_clear_failed/,
  );

  assert.deepEqual(operations, ["clear-auth"]);
});
