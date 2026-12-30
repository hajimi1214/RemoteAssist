export const SYSTEM_AUDIO_VOLUME_PREFERENCE_KEY = "remoteassist.systemAudioVolume";
export const DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT = 100;

export type SystemAudioVolumeStorage = Pick<Storage, "getItem" | "setItem">;

export function browserSystemAudioVolumeStorage(): SystemAudioVolumeStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return undefined;
  }
}

export function normalizeSystemAudioVolume(value: unknown): number {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT;
  return Math.min(200, Math.max(0, Math.round(numeric / 5) * 5));
}

export function readSystemAudioVolume(storage?: SystemAudioVolumeStorage): number {
  try {
    return normalizeSystemAudioVolume(storage?.getItem(SYSTEM_AUDIO_VOLUME_PREFERENCE_KEY));
  } catch {
    return DEFAULT_SYSTEM_AUDIO_VOLUME_PERCENT;
  }
}

export function writeSystemAudioVolume(storage: SystemAudioVolumeStorage | undefined, value: unknown): number {
  const normalized = normalizeSystemAudioVolume(value);
  try { storage?.setItem(SYSTEM_AUDIO_VOLUME_PREFERENCE_KEY, String(normalized)); } catch {
  }
  return normalized;
}
