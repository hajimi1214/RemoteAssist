import assert from "node:assert/strict";
import test from "node:test";
import { DEVICE_FINGERPRINT_STORAGE_KEY, getOrCreateDeviceFingerprint } from "./deviceFingerprint.ts";

function storageWith(values: Map<string, string>) {
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  };
}

test("an existing device fingerprint is reused without creating another identity", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, "existing-device-id"]]);
  let generated = 0;
  let persistedCandidate: string | null | undefined;

  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    generateFingerprint: () => { generated += 1; return "new-device-id"; },
    persistFallback: async existing => { persistedCandidate = existing; return existing ?? "fallback-device-id"; }
  });

  assert.equal(fingerprint, "existing-device-id");
  assert.equal(generated, 0);
  assert.equal(persistedCandidate, "existing-device-id");
});

test("a durable existing fingerprint replaces a stale browser cache value", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, "stale-browser-id"]]);
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    persistFallback: async () => "durable-device-id"
  });

  assert.equal(fingerprint, "durable-device-id");
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "durable-device-id");
});

test("a storage read failure asks durable storage to load the existing identity", async () => {
  const values = new Map<string, string>();
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: {
      getItem: () => { throw new Error("Storage denied"); },
      setItem: (key, value) => { values.set(key, value); }
    },
    generateFingerprint: () => assert.fail("A replacement identity must not be generated"),
    persistFallback: async existing => {
      assert.equal(existing, null);
      return "native-persisted-device-id";
    }
  });

  assert.equal(fingerprint, "native-persisted-device-id");
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "native-persisted-device-id");
});

test("a readable local identity remains usable when secondary persistence is unavailable", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, "existing-device-id"]]);
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    persistFallback: async () => { throw new Error("Native storage unavailable"); }
  });

  assert.equal(fingerprint, "existing-device-id");
});

test("a storage write failure persists the generated candidate durably", async () => {
  let persistedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: { getItem: () => null, setItem: () => { throw new Error("Storage is read-only"); } },
    generateFingerprint: () => "generated-device-id",
    persistFallback: async candidate => {
      persistedCandidate = candidate;
      return candidate ?? "unexpected-device-id";
    }
  });

  assert.equal(persistedCandidate, "generated-device-id");
  assert.equal(fingerprint, "generated-device-id");
});

test("a missing or invalid local value creates and persists a durable candidate", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, " ".repeat(256)]]);
  let generated = 0;
  let persistedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    generateFingerprint: () => { generated += 1; return "new-device-id"; },
    persistFallback: async candidate => {
      persistedCandidate = candidate;
      return candidate ?? "unexpected-device-id";
    }
  });

  assert.equal(generated, 1);
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "new-device-id");
  assert.equal(persistedCandidate, "new-device-id");
  assert.equal(fingerprint, "new-device-id");
});

test("a missing local value passes its generated candidate to durable storage when writing fails", async () => {
  let persistedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: { getItem: () => null, setItem: () => { throw new Error("Quota exceeded"); } },
    generateFingerprint: () => "new-device-id",
    persistFallback: async candidate => {
      persistedCandidate = candidate;
      return candidate ?? "unexpected-device-id";
    }
  });

  assert.equal(persistedCandidate, "new-device-id");
  assert.equal(fingerprint, "new-device-id");
});

test("fallback storage failures are reported instead of returning an ephemeral identity", async () => {
  await assert.rejects(
    getOrCreateDeviceFingerprint({
      storage: { getItem: () => { throw new Error("Storage denied"); }, setItem: () => undefined },
      persistFallback: async () => { throw new Error("Persistent storage unavailable"); }
    }),
    /Persistent storage unavailable/
  );
});

test("invalid persisted fingerprints are rejected", async () => {
  await assert.rejects(
    getOrCreateDeviceFingerprint({
      storage: { getItem: () => { throw new Error("Storage denied"); }, setItem: () => undefined },
      persistFallback: async () => "x".repeat(256)
    }),
    /invalid value/
  );
});

test("a durable fallback can generate an identity when the browser generator is unavailable", async () => {
  const values = new Map<string, string>();
  let receivedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    generateFingerprint: () => { throw new Error("Web Crypto unavailable"); },
    persistFallback: async candidate => {
      receivedCandidate = candidate;
      return "native-generated-device-id";
    }
  });

  assert.equal(receivedCandidate, null);
  assert.equal(fingerprint, "native-generated-device-id");
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "native-generated-device-id");
});
