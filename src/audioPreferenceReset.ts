export const AUDIO_PREFERENCE_KEYS = [
  "remoteassist.remoteAudioVolume",
  "remoteassist.systemAudioVolume",
  "remoteassist.audioOutputDevice",
  "remoteassist.microphoneInputDevice",
] as const;

export type AudioPreferenceResetStorage = Pick<Storage, "removeItem">;

export function browserAudioPreferenceResetStorage(): AudioPreferenceResetStorage | null | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return null;
  }
}

export function clearAudioPreferences(storage?: AudioPreferenceResetStorage | null): boolean {
  if (storage === null) return false;
  if (!storage) return true;
  try {
    for (const key of AUDIO_PREFERENCE_KEYS) storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
