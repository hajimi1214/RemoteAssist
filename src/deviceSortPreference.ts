export type DeviceSortPreference = "lastSeen" | "name";
export const DEFAULT_DEVICE_SORT_PREFERENCE: DeviceSortPreference = "lastSeen";
const DEVICE_SORT_PREFERENCE_PREFIX = "remoteassist.deviceSort.";

export type DeviceSortPreferenceStorage = Pick<Storage, "getItem" | "setItem">;

export function browserDeviceSortPreferenceStorage(): DeviceSortPreferenceStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return undefined;
  }
}

function storageKey(owner: string): string {
  return `${DEVICE_SORT_PREFERENCE_PREFIX}${encodeURIComponent(owner)}`;
}

export function readDeviceSortPreference(owner: string, storage?: DeviceSortPreferenceStorage): DeviceSortPreference {
  if (!owner) return DEFAULT_DEVICE_SORT_PREFERENCE;
  try {
    const value = storage?.getItem(storageKey(owner));
    return value === "name" || value === "lastSeen" ? value : DEFAULT_DEVICE_SORT_PREFERENCE;
  } catch {
    return DEFAULT_DEVICE_SORT_PREFERENCE;
  }
}

export function writeDeviceSortPreference(owner: string, value: unknown, storage?: DeviceSortPreferenceStorage): DeviceSortPreference {
  const normalized: DeviceSortPreference = value === "name" ? "name" : DEFAULT_DEVICE_SORT_PREFERENCE;
  if (!storage || !owner) return normalized;
  try { storage.setItem(storageKey(owner), normalized); } catch {
  }
  return normalized;
}
