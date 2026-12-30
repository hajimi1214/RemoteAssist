export const HOST_DISPLAY_PREFERENCE_KEY = "remoteassist.hostDisplay";

export type HostDisplayPreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function browserHostDisplayPreferenceStorage(): HostDisplayPreferenceStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return undefined;
  }
}

function validDisplayId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value === value.trim();
}

export function readLastHostDisplayId(storage?: HostDisplayPreferenceStorage): string {
  try {
    const value = storage?.getItem(HOST_DISPLAY_PREFERENCE_KEY);
    return validDisplayId(value) ? value : "";
  } catch {
    return "";
  }
}

export function writeLastHostDisplayId(storage: HostDisplayPreferenceStorage | undefined, displayId: string): void {
  if (!storage || !validDisplayId(displayId)) return;
  try { storage.setItem(HOST_DISPLAY_PREFERENCE_KEY, displayId); } catch {
  }
}

export function clearLastHostDisplayId(storage?: HostDisplayPreferenceStorage): void {
  try { storage?.removeItem(HOST_DISPLAY_PREFERENCE_KEY); } catch {
  }
}
