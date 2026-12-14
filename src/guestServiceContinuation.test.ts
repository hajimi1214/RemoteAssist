import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  clearGuestServiceContinuation,
  consumeGuestServiceContinuation,
  consumeGuestServiceContinuationDetails,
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

test("one-time-code service guidance is bound to the selected service and consumed once", () => {
  const storage = createStorage();
  const serviceAddress = "https://assist.example.test";

  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "one_time_code_service_check"), true);
  assert.deepEqual(consumeGuestServiceContinuationDetails("https://other.example.test", () => storage), null);
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), null,
    "a continuation for another service is discarded and cannot later be consumed");
  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "one_time_code_service_check"), true);
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), {
    view: "Remote Assist",
    reason: "one_time_code_service_check",
  });
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), null);
});

test("guest service settings guidance is bound to the selected service and consumed once", () => {
  const storage = createStorage();
  const serviceAddress = "https://assist.example.test";

  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "guest_service_settings"), true);
  assert.deepEqual(JSON.parse(storage.values.get("remoteassist.guestServiceContinuation")!), {
    view: "Remote Assist",
    serviceAddress,
    reason: "guest_service_settings",
  });
  assert.deepEqual(consumeGuestServiceContinuationDetails("https://other.example.test", () => storage), null);
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), null,
    "a service-settings continuation for another address is discarded");

  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "guest_service_settings"), true);
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), {
    view: "Remote Assist",
    reason: "guest_service_settings",
  });
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), null,
    "the success guidance is consumed only once");
});

test("guest continuation stores only the selected page, service address, and fixed reason", () => {
  const storage = createStorage();
  const serviceAddress = "https://assist.example.test";

  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "one_time_code_service_check"), true);
  const raw = storage.values.get("remoteassist.guestServiceContinuation");
  assert.ok(raw);
  assert.deepEqual(JSON.parse(raw), {
    view: "Remote Assist",
    serviceAddress,
    reason: "one_time_code_service_check",
  });
  const saved = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(saved).sort(), ["reason", "serviceAddress", "view"]);
  assert.equal("code" in saved, false);
  assert.equal("token" in saved, false);
});

test("unknown continuation reasons are discarded while the safe page continuation remains", () => {
  const storage = createStorage();
  storage.values.set("remoteassist.guestServiceContinuation", JSON.stringify({
    view: "Remote Assist",
    serviceAddress: "https://assist.example.test",
    reason: "untrusted arbitrary payload",
  }));

  assert.deepEqual(consumeGuestServiceContinuationDetails("https://assist.example.test", () => storage), {
    view: "Remote Assist",
    reason: null,
  });
  assert.equal(consumeGuestServiceContinuation("https://assist.example.test", () => storage), null,
    "unknown reason payload is consumed once");
});

test("cancelling guest service configuration clears the pending page continuation", () => {
  const storage = createStorage();

  assert.equal(rememberGuestServiceContinuation("Remote Assist", "https://assist.example.test", () => storage, "guest_service_settings"), true);
  clearGuestServiceContinuation(() => storage);

  assert.equal(consumeGuestServiceContinuation("https://assist.example.test", () => storage), null);
});

test("failed storage cannot create a guest service-switch success continuation", () => {
  const unavailableStorage: GuestServiceContinuationStorage = {
    getItem: () => null,
    setItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    removeItem: () => {},
  };

  assert.equal(rememberGuestServiceContinuation("Remote Assist", "https://assist.example.test", () => unavailableStorage, "guest_service_settings"), false);
  assert.equal(consumeGuestServiceContinuationDetails("https://assist.example.test", () => unavailableStorage), null);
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

test("fresh guest service health evidence is carried once for the matching service", () => {
  const storage = createStorage();
  const serviceAddress = "https://assist.example.test";
  const healthCheck = { address: serviceAddress, checkedAt: Date.now(), elapsedMs: 42 };

  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "guest_service_settings", healthCheck), true);
  assert.deepEqual(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), {
    view: "Remote Assist",
    reason: "guest_service_settings",
    healthCheck,
  });
  assert.equal(consumeGuestServiceContinuationDetails(serviceAddress, () => storage), null);
});

test("health evidence is discarded when stale, mismatched, malformed, or from an untested address", () => {
  const serviceAddress = "https://assist.example.test";
  for (const healthCheck of [
    { address: serviceAddress, checkedAt: Date.now() - 31_000, elapsedMs: 42 },
    { address: "https://other.example.test", checkedAt: Date.now(), elapsedMs: 42 },
    { address: serviceAddress, checkedAt: Date.now(), elapsedMs: -1 },
  ]) {
    const storage = createStorage();
    assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, "guest_service_settings", healthCheck), true);
    const continuation = consumeGuestServiceContinuationDetails(serviceAddress, () => storage);
    assert.deepEqual(continuation, { view: "Remote Assist", reason: "guest_service_settings" });
  }
});

test("guest continuation health evidence stores only non-sensitive health fields", () => {
  const storage = createStorage();
  const serviceAddress = "https://assist.example.test";
  assert.equal(rememberGuestServiceContinuation("Remote Assist", serviceAddress, () => storage, null, {
    address: serviceAddress, checkedAt: Date.now(), elapsedMs: 9,
  }), true);
  const raw = storage.values.get("remoteassist.guestServiceContinuation");
  assert.ok(raw);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["healthCheck", "serviceAddress", "view"]);
});

test("App restores a guest health confirmation only from the matching service continuation", () => {
  const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  assert.match(source, /guestContinuation\.healthCheck/);
  assert.match(source, /setGuestHealthConfirmation\(\{/);
  assert.match(source, /guestHealthConfirmation\?\.address === url[\s\S]*?isServiceHealthCheckFresh\(guestHealthConfirmation, url\)/);
  assert.match(source, /rememberGuestServiceContinuation\(guestContinuationView, url, undefined, guestContinuationReason, confirmedGuestHealth\)/);
  assert.match(source, /onHealthCheckSuccess=\{!signedIn && view === "Remote Assist" \? setGuestHealthConfirmation : undefined\}/);
});
