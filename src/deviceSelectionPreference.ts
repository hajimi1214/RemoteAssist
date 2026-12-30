export const DEVICE_SELECTION_PREFERENCE_PREFIX = "remoteassist.lastDevice.";

export type DeviceSelectionPreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function browserDeviceSelectionPreferenceStorage(): DeviceSelectionPreferenceStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return undefined;
  }
}

function storageKey(owner: string): string {
  return `${DEVICE_SELECTION_PREFERENCE_PREFIX}${encodeURIComponent(owner)}`;
}

export function readLastSelectedDeviceId(owner: string, storage?: DeviceSelectionPreferenceStorage): string {
  if (!owner) return "";
  try {
    const value = storage?.getItem(storageKey(owner));
    return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : "";
  } catch {
    return "";
  }
}

export function writeLastSelectedDeviceId(owner: string, deviceId: string, storage?: DeviceSelectionPreferenceStorage): void {
  if (!storage || !owner) return;
  try {
    if (deviceId.length > 0 && deviceId.length <= 256) storage.setItem(storageKey(owner), deviceId);
    else storage.removeItem(storageKey(owner));
  } catch {
  }
}
