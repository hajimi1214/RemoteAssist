import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_DEVICE_SORT_PREFERENCE, readDeviceSortPreference, writeDeviceSortPreference } from "./deviceSortPreference.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

test("device sort preference is isolated by account", () => {
  const saved = storage();
  writeDeviceSortPreference("alice@example.com", "name", saved);
  assert.equal(readDeviceSortPreference("alice@example.com", saved), "name");
  assert.equal(readDeviceSortPreference("bob@example.com", saved), DEFAULT_DEVICE_SORT_PREFERENCE);
});

test("invalid or missing device sort preference falls back to recent activity", () => {
  const saved = storage();
  writeDeviceSortPreference("alice", "unsupported", saved);
  assert.equal(readDeviceSortPreference("alice", saved), DEFAULT_DEVICE_SORT_PREFERENCE);
  assert.equal(readDeviceSortPreference("", saved), DEFAULT_DEVICE_SORT_PREFERENCE);
});
