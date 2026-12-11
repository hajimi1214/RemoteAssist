import assert from "node:assert/strict";
import test from "node:test";
import {
  clearLoginContinuation,
  consumeLoginContinuation,
  rememberLoginContinuation,
  type LoginContinuationStorage,
} from "./loginContinuation.ts";

const continuationKey = "remoteassist.loginContinuation";

function createStorage(initial?: string): LoginContinuationStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set(continuationKey, initial);
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
  };
}

test("login continuation is stored for the requested page and consumed only once", () => {
  const storage = createStorage();
  const serviceAddress = "https://new.example.invalid";

  assert.equal(rememberLoginContinuation("Remote Assist", serviceAddress, () => storage), true);
  assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), { view: "Remote Assist", serviceAddress });
  assert.equal(consumeLoginContinuation(serviceAddress, () => storage), "Remote Assist");
  assert.equal(consumeLoginContinuation(serviceAddress, () => storage), null);
  assert.equal(storage.values.has(continuationKey), false);
});

test("cancelling service configuration clears the pending login continuation", () => {
  const storage = createStorage();
  rememberLoginContinuation("Sessions", "https://new.example.invalid", () => storage);

  clearLoginContinuation(() => storage);

  assert.equal(consumeLoginContinuation("https://new.example.invalid", () => storage), null);
  assert.equal(storage.values.has(continuationKey), false);
});

test("a manual server switch without a login request has no continuation to resume", () => {
  const storage = createStorage();

  assert.equal(consumeLoginContinuation("https://new.example.invalid", () => storage), null);
  assert.equal(storage.values.has(continuationKey), false);
});

test("a continuation for a different server is discarded instead of crossing service identities", () => {
  const storage = createStorage(JSON.stringify({ view: "My Devices", serviceAddress: "https://old.example.invalid" }));

  assert.equal(consumeLoginContinuation("https://new.example.invalid", () => storage), null);
  assert.equal(storage.values.has(continuationKey), false);
});

test("malformed or unsupported stale continuations are discarded", () => {
  for (const staleValue of ["not-json", JSON.stringify({ view: "Remote Shell", serviceAddress: "https://new.example.invalid" })]) {
    const storage = createStorage(staleValue);

    assert.equal(consumeLoginContinuation("https://new.example.invalid", () => storage), null);
    assert.equal(storage.values.has(continuationKey), false);
  }
});

test("an empty service address is not persisted", () => {
  const storage = createStorage();

  assert.equal(rememberLoginContinuation("My Devices", "", () => storage), false);
  assert.equal(storage.values.has(continuationKey), false);
});

test("session storage failures do not block opening or cancelling service setup", () => {
  const unavailableStorage: LoginContinuationStorage = {
    getItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    setItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    removeItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
  };

  assert.equal(rememberLoginContinuation("My Devices", "https://new.example.invalid", () => unavailableStorage), false);
  assert.equal(consumeLoginContinuation("https://new.example.invalid", () => unavailableStorage), null);
  assert.doesNotThrow(() => clearLoginContinuation(() => unavailableStorage));
});
