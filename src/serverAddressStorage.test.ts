import assert from "node:assert/strict";
import test from "node:test";
import {
  readSavedServerAddresses,
  removeSavedServerAddress,
  rememberServerAddress,
  SAVED_SERVER_ADDRESSES_KEY,
  setSavedServerAddressName,
  verifyServerAddressWritable
} from "./serverAddressStorage.ts";

function createStorage(options: { failWrite?: boolean; failRemove?: boolean } = {}) {
  const values = new Map<string, string>([["remoteassist.serverURL", "https://old.example.invalid"]]);
  const operations: string[] = [];
  return {
    operations,
    values,
    setItem: (key: string, value: string) => {
      operations.push(`set:${key}`);
      if (options.failWrite) throw new DOMException("Storage denied", "SecurityError");
      values.set(key, value);
    },
    removeItem: (key: string) => {
      operations.push(`remove:${key}`);
      if (options.failRemove) throw new DOMException("Storage denied", "SecurityError");
      values.delete(key);
    }
  };
}

test("server address storage probe writes and removes a temporary key without changing the URL", () => {
  const storage = createStorage();

  verifyServerAddressWritable(storage, "remoteassist.serverURL", "https://new.example.invalid");

  assert.deepEqual([...storage.values], [["remoteassist.serverURL", "https://old.example.invalid"]]);
  assert.match(storage.operations[0], /^set:remoteassist\.serverURL\.write-probe\./);
  assert.equal(storage.operations.length, 2);
  assert.equal(storage.operations[0].replace("set:", "remove:"), storage.operations[1]);
});

test("server address storage probe aborts before a failed write can change the URL", () => {
  const storage = createStorage({ failWrite: true });

  assert.throws(
    () => verifyServerAddressWritable(storage, "remoteassist.serverURL", "https://new.example.invalid"),
    /server_address_storage_unavailable/
  );
  assert.deepEqual([...storage.values], [["remoteassist.serverURL", "https://old.example.invalid"]]);
  assert.equal(storage.operations.length, 2, "a failed write is followed by best-effort temporary-key cleanup");
});

test("server address storage probe reports cleanup failure before authentication is changed", () => {
  const storage = createStorage({ failRemove: true });

  assert.throws(
    () => verifyServerAddressWritable(storage, "remoteassist.serverURL", "https://new.example.invalid"),
    /server_address_storage_probe_cleanup_failed/
  );
  assert.equal(storage.values.get("remoteassist.serverURL"), "https://old.example.invalid");
  assert.equal(storage.values.size, 2, "only a disposable probe key can remain when cleanup itself is denied");
});

function createHistoryStorage(initial?: string, options: { failRead?: boolean; failWrite?: boolean } = {}) {
  const values = new Map<string, string>([
    ["remoteassist.serverURL", "https://active.example.invalid"],
    ["remoteassist.auth", "unchanged-auth-state"]
  ]);
  if (initial !== undefined) values.set(SAVED_SERVER_ADDRESSES_KEY, initial);

  return {
    values,
    getItem: (key: string) => {
      if (options.failRead) throw new DOMException("Storage denied", "SecurityError");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (options.failWrite) throw new DOMException("Storage denied", "SecurityError");
      values.set(key, value);
    }
  };
}

test("saved service addresses normalize, deduplicate, move to the front and keep only five", () => {
  const storage = createHistoryStorage();

  for (const host of ["one", "two", "three", "four", "five"]) {
    rememberServerAddress(storage, `https://${host}.example.invalid`);
  }
  rememberServerAddress(storage, "https://ONE.example.invalid:443/");
  rememberServerAddress(storage, "https://six.example.invalid/");

  assert.deepEqual(readSavedServerAddresses(storage), [
    { address: "https://six.example.invalid", name: "https://six.example.invalid" },
    { address: "https://one.example.invalid", name: "https://one.example.invalid" },
    { address: "https://five.example.invalid", name: "https://five.example.invalid" },
    { address: "https://four.example.invalid", name: "https://four.example.invalid" },
    { address: "https://three.example.invalid", name: "https://three.example.invalid" }
  ]);
});

test("saved service address reads migrate legacy strings to address-named records and discard malformed entries", () => {
  assert.deepEqual(readSavedServerAddresses(createHistoryStorage("not-json")), []);
  assert.deepEqual(readSavedServerAddresses(createHistoryStorage("{}")), []);
  const mixedTypes = createHistoryStorage(JSON.stringify(["https://valid.example.invalid/", 12]));
  assert.deepEqual(readSavedServerAddresses(mixedTypes), [{
    address: "https://valid.example.invalid",
    name: "https://valid.example.invalid"
  }]);
  assert.equal(mixedTypes.values.get(SAVED_SERVER_ADDRESSES_KEY), JSON.stringify(["https://valid.example.invalid/", 12]));
  assert.deepEqual(readSavedServerAddresses(createHistoryStorage(JSON.stringify([
    "https://first.example.invalid",
    "http://public.example.invalid",
    "https://second.example.invalid"
  ]))), [
    { address: "https://first.example.invalid", name: "https://first.example.invalid" },
    { address: "https://second.example.invalid", name: "https://second.example.invalid" }
  ]);
  assert.deepEqual(readSavedServerAddresses(createHistoryStorage(JSON.stringify(["http://public.example.invalid"]))), []);
});

test("saved service address names round-trip with trimming and blank names fall back to the address", () => {
  const storage = createHistoryStorage(JSON.stringify([
    { address: "https://named.example.invalid", name: "Old label" },
    { address: "https://other.example.invalid" }
  ]));

  assert.deepEqual(readSavedServerAddresses(storage), [
    { address: "https://named.example.invalid", name: "Old label" },
    { address: "https://other.example.invalid", name: "https://other.example.invalid" }
  ]);

  setSavedServerAddressName(storage, "https://named.example.invalid", "  Office LAN  ");
  assert.deepEqual(readSavedServerAddresses(storage)[0], {
    address: "https://named.example.invalid",
    name: "Office LAN"
  });

  const maxLengthName = "x".repeat(32);
  setSavedServerAddressName(storage, "https://named.example.invalid", maxLengthName);
  assert.deepEqual(readSavedServerAddresses(storage)[0], {
    address: "https://named.example.invalid",
    name: maxLengthName
  });

  setSavedServerAddressName(storage, "https://named.example.invalid", "   ");
  assert.deepEqual(readSavedServerAddresses(storage)[0], {
    address: "https://named.example.invalid",
    name: "https://named.example.invalid"
  });
});

test("saved service address names reject more than 32 characters without overwriting the existing name", () => {
  const storage = createHistoryStorage(JSON.stringify([
    { address: "https://named.example.invalid", name: "Keep this label" }
  ]));

  assert.throws(
    () => setSavedServerAddressName(storage, "https://named.example.invalid", "x".repeat(33)),
    /saved_server_address_name_too_long/
  );
  assert.deepEqual(readSavedServerAddresses(storage), [{
    address: "https://named.example.invalid",
    name: "Keep this label"
  }]);
});

test("saved service address names count Unicode code points at the 32-character limit", () => {
  const storage = createHistoryStorage(JSON.stringify([
    { address: "https://named.example.invalid", name: "Keep this label" }
  ]));
  const maxLengthName = "😀".repeat(32);

  setSavedServerAddressName(storage, "https://named.example.invalid", maxLengthName);
  assert.deepEqual(readSavedServerAddresses(storage)[0], {
    address: "https://named.example.invalid",
    name: maxLengthName
  });

  assert.throws(
    () => setSavedServerAddressName(storage, "https://named.example.invalid", `${maxLengthName}😀`),
    /saved_server_address_name_too_long/
  );
  assert.deepEqual(readSavedServerAddresses(storage)[0], {
    address: "https://named.example.invalid",
    name: maxLengthName
  });
});

test("remembering an address preserves its custom name while moving it to the front and retaining the five-address cap", () => {
  const storage = createHistoryStorage(JSON.stringify([
    { address: "https://one.example.invalid", name: "Primary" },
    { address: "https://two.example.invalid", name: "Two" },
    { address: "https://three.example.invalid", name: "Three" },
    { address: "https://four.example.invalid", name: "Four" },
    { address: "https://five.example.invalid", name: "Five" }
  ]));

  rememberServerAddress(storage, "https://ONE.example.invalid:443/");
  rememberServerAddress(storage, "https://six.example.invalid/");

  assert.deepEqual(readSavedServerAddresses(storage), [
    { address: "https://six.example.invalid", name: "https://six.example.invalid" },
    { address: "https://one.example.invalid", name: "Primary" },
    { address: "https://two.example.invalid", name: "Two" },
    { address: "https://three.example.invalid", name: "Three" },
    { address: "https://four.example.invalid", name: "Four" }
  ]);
});

test("saved service address read failures return an empty history", () => {
  assert.deepEqual(readSavedServerAddresses(createHistoryStorage(undefined, { failRead: true })), []);
});

test("removing a saved service address deletes only its normalized match and cleans remaining history", () => {
  const storage = createHistoryStorage(JSON.stringify([
    "https://ONE.example.invalid:443/",
    "https://two.example.invalid/",
    "http://invalid.example.invalid",
    42
  ]));

  removeSavedServerAddress(storage, "https://one.example.invalid");

  assert.deepEqual(readSavedServerAddresses(storage), [{
    address: "https://two.example.invalid",
    name: "https://two.example.invalid"
  }]);
  assert.deepEqual(JSON.parse(storage.values.get(SAVED_SERVER_ADDRESSES_KEY) ?? "null"), [
    { address: "https://two.example.invalid" }
  ]);
  assert.equal(storage.values.get("remoteassist.serverURL"), "https://active.example.invalid");
  assert.equal(storage.values.get("remoteassist.auth"), "unchanged-auth-state");
});

test("removing a saved service address propagates invalid input and storage failures", () => {
  const readFailure = createHistoryStorage(undefined, { failRead: true });
  assert.throws(() => removeSavedServerAddress(readFailure, "https://valid.example.invalid"), /Storage denied/);

  const writeFailure = createHistoryStorage(JSON.stringify(["https://valid.example.invalid"]), { failWrite: true });
  assert.throws(() => removeSavedServerAddress(writeFailure, "https://valid.example.invalid"), /Storage denied/);
  assert.equal(writeFailure.values.get(SAVED_SERVER_ADDRESSES_KEY), JSON.stringify(["https://valid.example.invalid"]));

  assert.throws(() => removeSavedServerAddress(createHistoryStorage(), "http://invalid.example.invalid"));
});

test("remembering a service address leaves active address and auth storage untouched", () => {
  const storage = createHistoryStorage();

  rememberServerAddress(storage, "https://next.example.invalid/");

  assert.equal(storage.values.get("remoteassist.serverURL"), "https://active.example.invalid");
  assert.equal(storage.values.get("remoteassist.auth"), "unchanged-auth-state");
  assert.deepEqual(readSavedServerAddresses(storage), [{
    address: "https://next.example.invalid",
    name: "https://next.example.invalid"
  }]);
});

test("remembering a built-in address before a service switch keeps both normalized addresses", () => {
  const storage = createHistoryStorage();

  rememberServerAddress(storage, "https://builtin.example.invalid/");
  rememberServerAddress(storage, "https://next.example.invalid/");

  assert.deepEqual(readSavedServerAddresses(storage), [
    { address: "https://next.example.invalid", name: "https://next.example.invalid" },
    { address: "https://builtin.example.invalid", name: "https://builtin.example.invalid" }
  ]);
});

test("remembering rejects invalid addresses and ignores storage failures", () => {
  const storage = createHistoryStorage();
  assert.throws(() => rememberServerAddress(storage, "http://public.example.invalid"));

  const readFailure = createHistoryStorage(undefined, { failRead: true });
  rememberServerAddress(readFailure, "https://ignored.example.invalid");
  assert.equal(readFailure.values.has(SAVED_SERVER_ADDRESSES_KEY), false);

  const writeFailure = createHistoryStorage(undefined, { failWrite: true });
  assert.doesNotThrow(() => rememberServerAddress(writeFailure, "https://ignored.example.invalid"));
  assert.equal(writeFailure.values.has(SAVED_SERVER_ADDRESSES_KEY), false);
});
