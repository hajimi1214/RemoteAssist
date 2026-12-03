export const DEVICE_FINGERPRINT_STORAGE_KEY = "remoteassist.deviceFingerprint";

export type DeviceFingerprintStorage = Pick<Storage, "getItem" | "setItem">;

export interface DeviceFingerprintOptions {
  storage: DeviceFingerprintStorage;
  persistFallback: (existingFingerprint: string | null) => Promise<string>;
  generateFingerprint?: () => string;
}

export function isValidDeviceFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && value.trim().length > 0;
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
