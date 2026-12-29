export const AUDIO_OUTPUT_PREFERENCE_KEY = "remoteassist.audioOutputDevice";

export type AudioOutputPreference = { deviceId: string; label: string };

export type AudioOutputPreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function browserAudioOutputPreferenceStorage(): AudioOutputPreferenceStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return undefined;
  }
}

export function readPreferredAudioOutput(storage?: AudioOutputPreferenceStorage): AudioOutputPreference | null {
  try {
    const raw = storage?.getItem(AUDIO_OUTPUT_PREFERENCE_KEY);
    if (!raw || raw.length > 512) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const value = parsed as Record<string, unknown>;
    if (typeof value.deviceId !== "string" || value.deviceId.length === 0 || value.deviceId.length > 256) return null;
    const label = typeof value.label === "string" && value.label.trim().length <= 128 ? value.label.trim() : "所选输出设备";
    return { deviceId: value.deviceId, label: label || "所选输出设备" };
  } catch {
    return null;
  }
}

export function writePreferredAudioOutput(storage: AudioOutputPreferenceStorage | undefined, preference: AudioOutputPreference): void {
  if (!storage || preference.deviceId.length === 0 || preference.deviceId.length > 256 || preference.label.length > 128) return;
  try {
    storage.setItem(AUDIO_OUTPUT_PREFERENCE_KEY, JSON.stringify({ deviceId: preference.deviceId, label: preference.label.trim() || "所选输出设备" }));
  } catch {
  }
}

export function clearPreferredAudioOutput(storage?: AudioOutputPreferenceStorage): void {
  try { storage?.removeItem(AUDIO_OUTPUT_PREFERENCE_KEY); } catch {
  }
}
