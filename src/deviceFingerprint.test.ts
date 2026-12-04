import assert from "node:assert/strict";
import test from "node:test";
import {
  DEVICE_FINGERPRINT_STORAGE_KEY,
  getOrCreateDeviceFingerprint,
  getOrCreateIndexedDbFingerprint
} from "./deviceFingerprint.ts";

function storageWith(values: Map<string, string>) {
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  };
}

class FakeRequest<T = unknown> {
  result!: T;
  error: DOMException | null = null;
  onsuccess: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onupgradeneeded: ((event: IDBVersionChangeEvent) => void) | null = null;
  onblocked: ((event: Event) => void) | null = null;

  success() { this.onsuccess?.({} as Event); }
  fail(error: DOMException) { this.error = error; this.onerror?.({} as Event); }
}

class FakeTransaction {
  oncomplete: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onabort: ((event: Event) => void) | null = null;
  error: DOMException | null = null;
  private readonly operations: Array<() => void> = [];
  private scheduled = false;
  private aborted = false;
  private readonly records: Map<string, unknown>;
  private readonly enqueue: (run: () => void) => void;
  private readonly failPut: boolean;

  constructor(records: Map<string, unknown>, enqueue: (run: () => void) => void, failPut: boolean) {
    this.records = records;
    this.enqueue = enqueue;
    this.failPut = failPut;
  }

  objectStore() {
    return {
      get: (key: string) => {
        const request = new FakeRequest<unknown>();
        this.operations.push(() => {
          request.result = this.records.get(key);
          request.success();
        });
        this.schedule();
        return request;
      },
      put: (value: unknown, key: string) => {
        const request = new FakeRequest<string>();
        this.operations.push(() => {
          if (this.failPut) {
            const error = new DOMException("Storage quota exceeded", "QuotaExceededError");
            this.error = error;
            this.aborted = true;
            request.fail(error);
            return;
          }
          this.records.set(key, value);
          request.result = key;
          request.success();
        });
        this.schedule();
        return request;
      }
    };
  }

  abort() {
    this.aborted = true;
    this.schedule();
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.enqueue(() => {
      let index = 0;
      while (index < this.operations.length && !this.aborted) this.operations[index++]();
      if (this.aborted) this.onabort?.({} as Event);
      else this.oncomplete?.({} as Event);
    });
  }
}

class FakeDatabase {
  readonly objectStoreNames = { contains: (name: string) => this.stores.has(name) };
  closed = false;
  private readonly stores = new Map<string, Map<string, unknown>>();
  private queue = Promise.resolve();
  private readonly failPut: boolean;

  constructor(failPut: boolean) {
    this.failPut = failPut;
  }

  createObjectStore(name: string) {
    this.stores.set(name, new Map());
    return {};
  }

  transaction(name: string) {
    const records = this.stores.get(name);
    if (!records) throw new Error("Object store is missing.");
    return new FakeTransaction(records, run => {
      this.queue = this.queue.then(() => new Promise<void>(resolve => {
        queueMicrotask(() => {
          run();
          resolve();
        });
      }));
    }, this.failPut);
  }

  close() { this.closed = true; }
}

function fakeIndexedDb(options: { failOpen?: boolean; failPut?: boolean } = {}) {
  let database: FakeDatabase | null = null;
  const factory = {
    open: () => {
      const request = new FakeRequest<FakeDatabase>();
      queueMicrotask(() => {
        if (options.failOpen) {
          request.fail(new DOMException("IndexedDB unavailable", "UnknownError"));
          return;
        }
        if (!database) {
          database = new FakeDatabase(options.failPut ?? false);
          request.result = database;
          request.onupgradeneeded?.({} as IDBVersionChangeEvent);
        }
        request.result = database;
        request.success();
      });
      return request;
    }
  };
  return { factory: factory as unknown as IDBFactory, get database() { return database; } };
}

test("an existing device fingerprint is reused without creating another identity", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, "00000000-0000-4000-8000-000000000001"]]);
  let generated = 0;
  let persistedCandidate: string | null | undefined;

  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    generateFingerprint: () => { generated += 1; return "00000000-0000-4000-8000-000000000002"; },
    persistFallback: async existing => { persistedCandidate = existing; return existing ?? "00000000-0000-4000-8000-000000000003"; }
  });

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000001");
  assert.equal(generated, 0);
  assert.equal(persistedCandidate, "00000000-0000-4000-8000-000000000001");
});

test("a durable existing fingerprint replaces a stale browser cache value", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, "stale-browser-id"]]);
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    persistFallback: async () => "00000000-0000-4000-8000-000000000004"
  });

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000004");
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "00000000-0000-4000-8000-000000000004");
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
      return "00000000-0000-4000-8000-000000000005";
    }
  });

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000005");
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "00000000-0000-4000-8000-000000000005");
});

test("a storage read failure can create a durable IndexedDB identity", async () => {
  const indexedDb = fakeIndexedDb();
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: {
      getItem: () => { throw new Error("Storage denied"); },
      setItem: () => { throw new Error("Storage remains denied"); }
    },
    generateFingerprint: () => assert.fail("The browser helper must not return a transient identity"),
    persistFallback: existing => getOrCreateIndexedDbFingerprint(
      existing,
      null,
      indexedDb.factory,
      () => "00000000-0000-4000-8000-000000000015"
    )
  });

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000015");
  assert.equal(indexedDb.database?.closed, true);
});

test("a readable local identity remains usable when secondary persistence is unavailable", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, "00000000-0000-4000-8000-000000000001"]]);
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    persistFallback: async () => { throw new Error("Native storage unavailable"); }
  });

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000001");
});

test("a storage write failure persists the generated candidate durably", async () => {
  let persistedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: { getItem: () => null, setItem: () => { throw new Error("Storage is read-only"); } },
    generateFingerprint: () => "00000000-0000-4000-8000-000000000006",
    persistFallback: async candidate => {
      persistedCandidate = candidate;
      return candidate ?? "00000000-0000-4000-8000-000000000007";
    }
  });

  assert.equal(persistedCandidate, "00000000-0000-4000-8000-000000000006");
  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000006");
});

test("a missing or invalid local value creates and persists a durable candidate", async () => {
  const values = new Map([[DEVICE_FINGERPRINT_STORAGE_KEY, " ".repeat(256)]]);
  let generated = 0;
  let persistedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: storageWith(values),
    generateFingerprint: () => { generated += 1; return "00000000-0000-4000-8000-000000000002"; },
    persistFallback: async candidate => {
      persistedCandidate = candidate;
      return candidate ?? "00000000-0000-4000-8000-000000000007";
    }
  });

  assert.equal(generated, 1);
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "00000000-0000-4000-8000-000000000002");
  assert.equal(persistedCandidate, "00000000-0000-4000-8000-000000000002");
  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000002");
});

test("a missing local value passes its generated candidate to durable storage when writing fails", async () => {
  let persistedCandidate: string | null | undefined;
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: { getItem: () => null, setItem: () => { throw new Error("Quota exceeded"); } },
    generateFingerprint: () => "00000000-0000-4000-8000-000000000002",
    persistFallback: async candidate => {
      persistedCandidate = candidate;
      return candidate ?? "00000000-0000-4000-8000-000000000007";
    }
  });

  assert.equal(persistedCandidate, "00000000-0000-4000-8000-000000000002");
  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000002");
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
      persistFallback: async () => "not-a-uuid"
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
      return "00000000-0000-4000-8000-000000000008";
    }
  });

  assert.equal(receivedCandidate, null);
  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000008");
  assert.equal(values.get(DEVICE_FINGERPRINT_STORAGE_KEY), "00000000-0000-4000-8000-000000000008");
});

test("IndexedDB reuses its existing device identity", async () => {
  const indexedDb = fakeIndexedDb();
  const first = await getOrCreateIndexedDbFingerprint(null, "00000000-0000-4000-8000-000000000009", indexedDb.factory);
  const second = await getOrCreateIndexedDbFingerprint("00000000-0000-4000-8000-000000000010", "00000000-0000-4000-8000-000000000011", indexedDb.factory);

  assert.equal(second, first);
  assert.equal(indexedDb.database?.closed, true);
});

test("IndexedDB imports an existing browser identity before a new candidate", async () => {
  const indexedDb = fakeIndexedDb();
  const fingerprint = await getOrCreateIndexedDbFingerprint("00000000-0000-4000-8000-000000000012", "00000000-0000-4000-8000-000000000013", indexedDb.factory);

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000012");
});

test("IndexedDB persists the candidate when no browser identity exists", async () => {
  const indexedDb = fakeIndexedDb();
  const fingerprint = await getOrCreateIndexedDbFingerprint(null, "00000000-0000-4000-8000-000000000013", indexedDb.factory);

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000013");
});

test("IndexedDB generates and persists an identity only after confirming it has no stored value", async () => {
  const indexedDb = fakeIndexedDb();
  let generated = 0;
  const fingerprint = await getOrCreateIndexedDbFingerprint(
    null,
    null,
    indexedDb.factory,
    () => { generated += 1; return "00000000-0000-4000-8000-000000000016"; }
  );

  assert.equal(fingerprint, "00000000-0000-4000-8000-000000000016");
  assert.equal(generated, 1);
});

test("concurrent IndexedDB transactions converge on one fingerprint", async () => {
  const indexedDb = fakeIndexedDb();
  const results = await Promise.all([
    getOrCreateIndexedDbFingerprint(null, "00000000-0000-4000-8000-000000000009", indexedDb.factory),
    getOrCreateIndexedDbFingerprint(null, "00000000-0000-4000-8000-000000000010", indexedDb.factory)
  ]);

  assert.equal(results[0], results[1]);
});

test("concurrent empty IndexedDB transactions generate only the first durable identity", async () => {
  const indexedDb = fakeIndexedDb();
  let generated = 0;
  const results = await Promise.all([
    getOrCreateIndexedDbFingerprint(null, null, indexedDb.factory, () => {
      generated += 1;
      return "00000000-0000-4000-8000-000000000017";
    }),
    getOrCreateIndexedDbFingerprint(null, null, indexedDb.factory, () => {
      generated += 1;
      return "00000000-0000-4000-8000-000000000018";
    })
  ]);

  assert.equal(results[0], results[1]);
  assert.equal(generated, 1);
});

test("IndexedDB rejects when it is unavailable or cannot open", async () => {
  await assert.rejects(getOrCreateIndexedDbFingerprint(null, "candidate", undefined), /unavailable/);
  const indexedDb = fakeIndexedDb({ failOpen: true });
  await assert.rejects(getOrCreateIndexedDbFingerprint(null, "candidate", indexedDb.factory), /IndexedDB unavailable/);
});

test("IndexedDB does not return an identity that it could not persist", async () => {
  const indexedDb = fakeIndexedDb();
  await assert.rejects(
    getOrCreateIndexedDbFingerprint(null, null, indexedDb.factory, () => { throw new Error("Web Crypto unavailable"); }),
    /Web Crypto unavailable/
  );
});

test("IndexedDB rejects when the identity write transaction fails", async () => {
  const indexedDb = fakeIndexedDb({ failPut: true });
  await assert.rejects(
    getOrCreateIndexedDbFingerprint(null, "00000000-0000-4000-8000-000000000014", indexedDb.factory),
    /Storage quota exceeded/
  );
});
