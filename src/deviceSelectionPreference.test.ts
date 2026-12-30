import assert from "node:assert/strict";
import test from "node:test";
import { readLastSelectedDeviceId, writeLastSelectedDeviceId } from "./deviceSelectionPreference.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test("last selected device is isolated by account and round-trips", () => {
  const saved = storage();
  writeLastSelectedDeviceId("alice@example.com", "device-a", saved);
  writeLastSelectedDeviceId("bob@example.com", "device-b", saved);

  assert.equal(readLastSelectedDeviceId("alice@example.com", saved), "device-a");
  assert.equal(readLastSelectedDeviceId("bob@example.com", saved), "device-b");
});

test("missing, empty and oversized selections fail closed", () => {
  const saved = storage();
  assert.equal(readLastSelectedDeviceId("", saved), "");
  writeLastSelectedDeviceId("alice", "device-a", saved);
  writeLastSelectedDeviceId("alice", "", saved);
  assert.equal(readLastSelectedDeviceId("alice", saved), "");
  writeLastSelectedDeviceId("alice", "x".repeat(257), saved);
  assert.equal(readLastSelectedDeviceId("alice", saved), "");
});
