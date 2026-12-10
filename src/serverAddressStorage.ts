import { normalizeServerAddress } from "./mobileInput.ts";

type StringStorage = Pick<Storage, "setItem" | "removeItem">;
type ReadableStringStorage = Pick<Storage, "getItem">;
type SavedAddressStorage = Pick<Storage, "getItem" | "setItem">;

export const SAVED_SERVER_ADDRESSES_KEY = "remoteassist.savedServerAddresses";
const MAX_SAVED_SERVER_ADDRESSES = 5;
const MAX_SAVED_SERVER_ADDRESS_NAME_LENGTH = 32;

export type SavedServerAddress = { address: string; name: string };

function parseSavedServerAddresses(value: string | null): SavedServerAddress[] {
  if (value === null) return [];

  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];

    const addresses: SavedServerAddress[] = [];
    for (const entry of parsed) {
      const address = typeof entry === "string"
        ? entry
        : entry && typeof entry === "object" && "address" in entry && typeof entry.address === "string"
          ? entry.address
          : null;
      if (address === null) continue;

      let normalized: string;
      try {
        normalized = normalizeServerAddress(address);
      } catch {
        continue;
      }
      if (addresses.some(saved => saved.address === normalized)) continue;

      const storedName = entry && typeof entry === "object" && "name" in entry && typeof entry.name === "string"
        ? entry.name.trim()
        : "";
      const name = storedName && Array.from(storedName).length <= MAX_SAVED_SERVER_ADDRESS_NAME_LENGTH
        ? storedName
        : normalized;
      addresses.push({ address: normalized, name });
      if (addresses.length === MAX_SAVED_SERVER_ADDRESSES) break;
    }
    return addresses;
  } catch {
    return [];
  }
}

export function readSavedServerAddresses(storage: ReadableStringStorage): SavedServerAddress[] {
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
  storage.setItem(SAVED_SERVER_ADDRESSES_KEY, JSON.stringify(serializeSavedServerAddresses(current.filter(saved => saved.address !== normalized))));
}

export function rememberServerAddress(storage: SavedAddressStorage, address: string): void {
  // Invalid addresses are caller errors; storage failures only lose convenience history.
  const normalized = normalizeServerAddress(address);
  let current: SavedServerAddress[];
  try {
    const raw = storage.getItem(SAVED_SERVER_ADDRESSES_KEY);
    current = parseSavedServerAddresses(raw);
  } catch {
    return;
  }

  const existing = current.find(saved => saved.address === normalized);
  const next = [{ address: normalized, name: existing?.name ?? normalized }, ...current.filter(saved => saved.address !== normalized)]
    .slice(0, MAX_SAVED_SERVER_ADDRESSES);
  try {
    storage.setItem(SAVED_SERVER_ADDRESSES_KEY, JSON.stringify(serializeSavedServerAddresses(next)));
  } catch {
    // Saved addresses are optional and never gate a successful service switch.
  }
}

export function setSavedServerAddressName(storage: SavedAddressStorage, address: string, name: string): void {
  const normalized = normalizeServerAddress(address);
  const trimmedName = name.trim();
  if (Array.from(trimmedName).length > MAX_SAVED_SERVER_ADDRESS_NAME_LENGTH) {
    throw new Error("saved_server_address_name_too_long");
  }

  let current: SavedServerAddress[];
  try {
    current = parseSavedServerAddresses(storage.getItem(SAVED_SERVER_ADDRESSES_KEY));
  } catch {
    throw new Error("saved_server_address_name_save_failed");
  }

  const index = current.findIndex(saved => saved.address === normalized);
  if (index < 0) throw new Error("saved_server_address_not_found");
  current[index] = { address: normalized, name: trimmedName || normalized };
  try {
    storage.setItem(SAVED_SERVER_ADDRESSES_KEY, JSON.stringify(serializeSavedServerAddresses(current)));
  } catch {
    throw new Error("saved_server_address_name_save_failed");
  }
}

function serializeSavedServerAddresses(addresses: SavedServerAddress[]): Array<{ address: string; name?: string }> {
  return addresses.map(({ address, name }) => name === address ? { address } : { address, name });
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
