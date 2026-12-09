import { normalizeServerAddress } from "./mobileInput.ts";

type StringStorage = Pick<Storage, "setItem" | "removeItem">;
type ReadableStringStorage = Pick<Storage, "getItem">;
type SavedAddressStorage = Pick<Storage, "getItem" | "setItem">;

export const SAVED_SERVER_ADDRESSES_KEY = "remoteassist.savedServerAddresses";
const MAX_SAVED_SERVER_ADDRESSES = 5;

function parseSavedServerAddresses(value: string | null): string[] {
  if (value === null) return [];

  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];

    const addresses: string[] = [];
    for (const address of parsed) {
      if (typeof address !== "string") continue;

      let normalized: string;
      try {
        normalized = normalizeServerAddress(address);
      } catch {
        continue;
      }
      if (!addresses.includes(normalized)) addresses.push(normalized);
      if (addresses.length === MAX_SAVED_SERVER_ADDRESSES) break;
    }
    return addresses;
  } catch {
    return [];
  }
}

export function readSavedServerAddresses(storage: ReadableStringStorage): string[] {
  try {
    return parseSavedServerAddresses(storage.getItem(SAVED_SERVER_ADDRESSES_KEY));
  } catch {
    return [];
  }
}

export function removeSavedServerAddress(storage: SavedAddressStorage, address: string): void {
  const normalized = normalizeServerAddress(address);
  const raw = storage.getItem(SAVED_SERVER_ADDRESSES_KEY);
  const current = readSavedServerAddresses({ getItem: () => raw });
  storage.setItem(SAVED_SERVER_ADDRESSES_KEY, JSON.stringify(current.filter(saved => saved !== normalized)));
}

export function rememberServerAddress(storage: SavedAddressStorage, address: string): void {
  // Invalid addresses are caller errors; storage failures only lose convenience history.
  const normalized = normalizeServerAddress(address);
  let current: string[];
  try {
    const raw = storage.getItem(SAVED_SERVER_ADDRESSES_KEY);
    current = parseSavedServerAddresses(raw);
  } catch {
    return;
  }

  const next = [normalized, ...current.filter(saved => saved !== normalized)].slice(0, MAX_SAVED_SERVER_ADDRESSES);
  try {
    storage.setItem(SAVED_SERVER_ADDRESSES_KEY, JSON.stringify(next));
  } catch {
    // Saved addresses are optional and never gate a successful service switch.
  }
}

export function verifyServerAddressWritable(storage: StringStorage, key: string, value: string): void {
  let probeKey: string;
  try {
    probeKey = `${key}.write-probe.${crypto.randomUUID()}`;
  } catch {
    throw new Error("server_address_storage_unavailable");
  }

  try {
    storage.setItem(probeKey, value);
  } catch {
    try {
      storage.removeItem(probeKey);
    } catch {
      throw new Error("server_address_storage_probe_cleanup_failed");
    }
    throw new Error("server_address_storage_unavailable");
  }

  try {
    storage.removeItem(probeKey);
  } catch {
    throw new Error("server_address_storage_probe_cleanup_failed");
  }
}
