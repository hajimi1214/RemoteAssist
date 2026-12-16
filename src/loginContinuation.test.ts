import assert from "node:assert/strict";
import test from "node:test";
import {
  clearLoginContinuation,
  consumeLoginContinuation,
  loginTargetFromContinuation,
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

test("login continuation defaults to sign-in and is consumed only once", () => {
  const storage = createStorage();
  const serviceAddress = "https://new.example.invalid";

  assert.equal(rememberLoginContinuation("Remote Assist", serviceAddress, undefined, () => storage), true);
  assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), { view: "Remote Assist", serviceAddress, mode: "signin" });
  assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), { view: "Remote Assist", mode: "signin" });
  assert.equal(consumeLoginContinuation(serviceAddress, () => storage), null);
  assert.equal(storage.values.has(continuationKey), false);
});

test("registration continuation preserves the requested page and mode", () => {
  const storage = createStorage();
  const serviceAddress = "https://new.example.invalid";

  assert.equal(rememberLoginContinuation("Sessions", serviceAddress, "register", () => storage), true);
  assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), { view: "Sessions", serviceAddress, mode: "register" });
  assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), { view: "Sessions", mode: "register" });
  assert.equal(consumeLoginContinuation(serviceAddress, () => storage), null);
});

test("new assist-code login intent is preserved without storing a code", () => {
  const storage = createStorage();
  const serviceAddress = "https://new.example.invalid";

  assert.equal(rememberLoginContinuation("Remote Assist", serviceAddress, "signin", () => storage, true), true);
  assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), {
    view: "Remote Assist", serviceAddress, mode: "signin", newAssistCode: true,
  });
  assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), { view: "Remote Assist", mode: "signin", newAssistCode: true });
});

test("one-time-code reauthentication intent survives a service switch without storing a code", () => {
  const storage = createStorage();
  const serviceAddress = "https://new.example.invalid";

  assert.equal(rememberLoginContinuation("Remote Assist", serviceAddress, "signin", () => storage, true, true), true);
  assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), {
    view: "Remote Assist", serviceAddress, mode: "signin", newAssistCode: true, oneTimeCodeReauthentication: true,
  });
  assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), {
    view: "Remote Assist", mode: "signin", newAssistCode: true, oneTimeCodeReauthentication: true,
  });
});

test("device reauthentication intent survives a service switch without storing a target device", () => {
  const storage = createStorage();
  const serviceAddress = "https://new.example.invalid";

  assert.equal(rememberLoginContinuation("My Devices", serviceAddress, "signin", () => storage, false, false, undefined, true), true);
  assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), {
    view: "My Devices", serviceAddress, mode: "signin", deviceReauthentication: true,
  });
  assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), {
    view: "My Devices", mode: "signin", deviceReauthentication: true,
  });
  assert.deepEqual(loginTargetFromContinuation({
    view: "My Devices", mode: "signin", deviceReauthentication: true,
  }), { view: "My Devices", deviceReauthentication: true });
});

test("the explicit remember-login choice survives a service switch as a boolean only", () => {
  const serviceAddress = "https://new.example.invalid";

  for (const remember of [true, false]) {
    const storage = createStorage();

    assert.equal(rememberLoginContinuation("Remote Assist", serviceAddress, "signin", () => storage, false, false, remember), true);
    assert.deepEqual(JSON.parse(storage.values.get(continuationKey)!), {
      view: "Remote Assist", serviceAddress, mode: "signin", remember,
    });
    assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), {
      view: "Remote Assist", mode: "signin", remember,
    });
  }
});

test("legacy continuations without a mode default to sign-in", () => {
  const serviceAddress = "https://new.example.invalid";
  const storage = createStorage(JSON.stringify({ view: "My Devices", serviceAddress }));

  assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), { view: "My Devices", mode: "signin" });
  assert.equal(storage.values.has(continuationKey), false);
});

test("legacy or malformed remember values are omitted when consuming a continuation", () => {
  const serviceAddress = "https://new.example.invalid";
  for (const raw of [
    JSON.stringify({ view: "My Devices", serviceAddress }),
    JSON.stringify({ view: "My Devices", serviceAddress, remember: "yes" }),
  ]) {
    const storage = createStorage(raw);

    assert.deepEqual(consumeLoginContinuation(serviceAddress, () => storage), { view: "My Devices", mode: "signin" });
  }
});

test("resumed login keeps an omitted remember choice unspecified", () => {
  assert.deepEqual(loginTargetFromContinuation({ view: "Remote Assist", mode: "signin" }), {
    view: "Remote Assist",
  });
});

test("resumed login preserves an explicit remember choice", () => {
  for (const remember of [true, false]) {
    assert.deepEqual(loginTargetFromContinuation({ view: "Remote Assist", mode: "signin", remember }), {
      view: "Remote Assist",
      remember,
    });
  }
});

test("continuations with invalid modes are discarded", () => {
  const serviceAddress = "https://new.example.invalid";
  for (const mode of ["", "unknown", null, 0, { mode: "register" }]) {
    const storage = createStorage(JSON.stringify({ view: "Remote Assist", serviceAddress, mode }));

    assert.equal(consumeLoginContinuation(serviceAddress, () => storage), null);
    assert.equal(storage.values.has(continuationKey), false);
  }
});

test("cancelling service configuration clears the pending login continuation", () => {
  const storage = createStorage();
  rememberLoginContinuation("Sessions", "https://new.example.invalid", "register", () => storage);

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

  assert.equal(rememberLoginContinuation("My Devices", "", "signin", () => storage), false);
  assert.equal(storage.values.has(continuationKey), false);
});

test("session storage failures do not block opening or cancelling service setup", () => {
  const unavailableStorage: LoginContinuationStorage = {
    getItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    setItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
    removeItem: () => { throw new DOMException("Storage denied", "SecurityError"); },
  };

  assert.equal(rememberLoginContinuation("My Devices", "https://new.example.invalid", "register", () => unavailableStorage), false);
  assert.equal(consumeLoginContinuation("https://new.example.invalid", () => unavailableStorage), null);
  assert.doesNotThrow(() => clearLoginContinuation(() => unavailableStorage));
});
