import assert from "node:assert/strict";
import test from "node:test";
import { verifyServerAddressWritable } from "./serverAddressStorage.ts";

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
