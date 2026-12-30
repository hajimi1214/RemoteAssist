import assert from "node:assert/strict";
import test from "node:test";
import { clearLastHostDisplayId, HOST_DISPLAY_PREFERENCE_KEY, readLastHostDisplayId, writeLastHostDisplayId } from "./hostDisplayPreference.ts";

test("host display preference remembers only a valid explicitly selected id", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };

  assert.equal(readLastHostDisplayId(storage), "");
  writeLastHostDisplayId(storage, "DISPLAY2");
  assert.equal(values.get(HOST_DISPLAY_PREFERENCE_KEY), "DISPLAY2");
  assert.equal(readLastHostDisplayId(storage), "DISPLAY2");

  writeLastHostDisplayId(storage, " DISPLAY3 ");
  writeLastHostDisplayId(storage, "x".repeat(129));
  assert.equal(readLastHostDisplayId(storage), "DISPLAY2");
  clearLastHostDisplayId(storage);
  assert.equal(readLastHostDisplayId(storage), "");
});

test("storage failures do not affect display selection", () => {
  const storage = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
    removeItem: () => { throw new Error("blocked"); },
  };
  assert.equal(readLastHostDisplayId(storage), "");
  assert.doesNotThrow(() => writeLastHostDisplayId(storage, "DISPLAY1"));
  assert.doesNotThrow(() => clearLastHostDisplayId(storage));
});
