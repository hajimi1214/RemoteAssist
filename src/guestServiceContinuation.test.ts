import assert from "node:assert/strict";
import test from "node:test";
import {
  clearGuestServiceContinuation,
  consumeGuestServiceContinuation,
  rememberGuestServiceContinuation,
  type GuestServiceContinuationStorage,
} from "./guestServiceContinuation.ts";

function createStorage(): GuestServiceContinuationStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
  };
}

test("guest service continuation returns to the selected page once for the selected service", () => {
  const storage = createStorage();
  const serviceAddress = "https://assist.example.test";

  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage), true);
  assert.equal(consumeGuestServiceContinuation(serviceAddress, () => storage), "Remote Assist");
  assert.equal(consumeGuestServiceContinuation(serviceAddress, () => storage), null);
});

test("a guest continuation for a different service is discarded", () => {
  const storage = createStorage();

  assert.equal(rememberGuestServiceContinuation("Sessions", "https://old.example.test", () => storage), true);
  assert.equal(consumeGuestServiceContinuation("https://new.example.test", () => storage), null);
  assert.equal(consumeGuestServiceContinuation("https://old.example.test", () => storage), null);
});

test("cancelling guest service configuration clears the pending page continuation", () => {
  const storage = createStorage();

  assert.equal(rememberGuestServiceContinuation("My Devices", "https://assist.example.test", () => storage), true);
  clearGuestServiceContinuation(() => storage);

  assert.equal(consumeGuestServiceContinuation("https://assist.example.test", () => storage), null);
});

test("session storage failures fail safely without blocking page navigation", () => {
  const unavailableStorage: GuestServiceContinuationStorage = {
    getItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    setItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    removeItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
  };

  assert.equal(rememberGuestServiceContinuation("Remote Assist", "https://assist.example.test", () => unavailableStorage), false);
  assert.equal(consumeGuestServiceContinuation("https://assist.example.test", () => unavailableStorage), null);
  assert.doesNotThrow(() => clearGuestServiceContinuation(() => unavailableStorage));
});
