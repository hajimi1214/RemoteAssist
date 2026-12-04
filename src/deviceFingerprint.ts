export const DEVICE_FINGERPRINT_STORAGE_KEY = "remoteassist.deviceFingerprint";
const DEVICE_FINGERPRINT_DATABASE = "remoteassist-device-identity";
const DEVICE_FINGERPRINT_STORE = "identities";

export type DeviceFingerprintStorage = Pick<Storage, "getItem" | "setItem">;

export interface DeviceFingerprintOptions {
  storage: DeviceFingerprintStorage;
  persistFallback: (existingFingerprint: string | null) => Promise<string>;
  generateFingerprint?: () => string;
}

export function isValidDeviceFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

/** Resolve and commit a browser identity in one read-write transaction across tabs. */
export async function getOrCreateIndexedDbFingerprint(
  existingFingerprint: string | null,
  candidateFingerprint: string | null,
  indexedDb: IDBFactory | undefined = globalThis.indexedDB,
  generateFingerprint: () => string = () => crypto.randomUUID()
): Promise<string> {
  if (!indexedDb) throw new Error("Browser persistent identity storage is unavailable.");

  const db = await openFingerprintDatabase(indexedDb);
  try {
    return await new Promise<string>((resolve, reject) => {
      let databaseValue: string | null = null;
      let failure: Error | null = null;
      let settled = false;
      const finishWithError = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error("Browser persistent identity storage failed."));
      };

      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(DEVICE_FINGERPRINT_STORE, "readwrite");
      } catch (error) {
        finishWithError(error);
        return;
      }

      transaction.oncomplete = () => {
        if (settled) return;
        if (!databaseValue) {
          finishWithError(failure ?? new Error("No persistent device identity is available."));
          return;
        }
        settled = true;
        resolve(databaseValue);
      };
      transaction.onerror = () => finishWithError(transaction.error);
      transaction.onabort = () => finishWithError(failure ?? transaction.error);

      try {
        const store = transaction.objectStore(DEVICE_FINGERPRINT_STORE);
        const request = store.get(DEVICE_FINGERPRINT_STORAGE_KEY);
        request.onsuccess = () => {
          const stored = request.result;
          if (isValidDeviceFingerprint(stored)) {
            databaseValue = stored;
            return;
          }

          let valueToPersist: string;
          try {
            valueToPersist = isValidDeviceFingerprint(existingFingerprint)
              ? existingFingerprint
              : isValidDeviceFingerprint(candidateFingerprint)
                ? candidateFingerprint
                : generateFingerprint();
            if (!isValidDeviceFingerprint(valueToPersist)) {
              throw new Error("Generated browser device identity is invalid.");
            }
          } catch (error) {
            failure = error instanceof Error ? error : new Error("No persistent device identity is available.");
            transaction.abort();
            return;
          }

          databaseValue = valueToPersist;
          store.put(valueToPersist, DEVICE_FINGERPRINT_STORAGE_KEY);
        };
        request.onerror = () => finishWithError(request.error);
      } catch (error) {
        try { transaction.abort(); } catch { /* The transaction may already be inactive. */ }
        finishWithError(error);
      }
    });
  } finally {
    db.close();
  }
}

function openFingerprintDatabase(indexedDb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDb.open(DEVICE_FINGERPRINT_DATABASE, 1);
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(DEVICE_FINGERPRINT_STORE)) {
        database.createObjectStore(DEVICE_FINGERPRINT_STORE);
      }
    };
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      resolve(request.result);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(request.error ?? new Error("Browser persistent identity storage failed to open."));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error("Browser persistent identity storage is blocked."));
    };
  });
}

function newFingerprint(generate: () => string): string {
  const fingerprint = generate();
  if (!isValidDeviceFingerprint(fingerprint)) {
    throw new Error("The generated device fingerprint is invalid.");
  }
  return fingerprint;
}

async function persistFallback(
  persist: DeviceFingerprintOptions["persistFallback"],
  existingFingerprint: string | null
): Promise<string> {
  const fingerprint = await persist(existingFingerprint);
  if (!isValidDeviceFingerprint(fingerprint)) {
    throw new Error("Persistent device fingerprint storage returned an invalid value.");
  }
  return fingerprint;
}

/** Resolve a persistent device identity without registering an ephemeral ID after storage failure. */
export async function getOrCreateDeviceFingerprint(options: DeviceFingerprintOptions): Promise<string> {
  const generate = options.generateFingerprint ?? (() => crypto.randomUUID());
  const storage = options.storage;
  let storedFingerprint: string | null;
  let storageReadFailed = false;

  try {
    storedFingerprint = storage.getItem(DEVICE_FINGERPRINT_STORAGE_KEY);
  } catch {
    storageReadFailed = true;
    storedFingerprint = null;
  }

  if (isValidDeviceFingerprint(storedFingerprint)) {
    try {
      const persisted = await persistFallback(options.persistFallback, storedFingerprint);
      if (persisted !== storedFingerprint) {
        try { storage.setItem(DEVICE_FINGERPRINT_STORAGE_KEY, persisted); } catch { /* The durable store remains authoritative. */ }
      }
      return persisted;
    } catch {
      // A readable local value remains a durable identity if the secondary store is unavailable.
      return storedFingerprint;
    }
  }

  let candidate: string | null = null;
  if (!storageReadFailed) {
    try { candidate = newFingerprint(generate); } catch { /* A durable store may generate its own identity. */ }
  }
  let persisted: string;
  try {
    persisted = await persistFallback(options.persistFallback, candidate);
  } catch (fallbackError) {
    if (storageReadFailed) throw fallbackError;
    if (candidate === null) throw fallbackError;
    try {
      storage.setItem(DEVICE_FINGERPRINT_STORAGE_KEY, candidate);
      return candidate;
    } catch {
      throw fallbackError;
    }
  }

  try { storage.setItem(DEVICE_FINGERPRINT_STORAGE_KEY, persisted); } catch { /* The durable store remains authoritative. */ }
  return persisted;
}
