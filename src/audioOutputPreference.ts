export const AUDIO_OUTPUT_PREFERENCE_KEY = "remoteassist.audioOutputDevice";

export type AudioOutputPreference = { deviceId: string; label: string };
export type CurrentAudioOutput = { deviceId: string; label: string; message: string };

export function activeAudioOutputIsMissing(deviceId: string, devices: readonly Pick<MediaDeviceInfo, "kind" | "deviceId">[]): boolean {
  return deviceId.length > 0 && !devices.some(device => device.kind === "audiooutput" && device.deviceId === deviceId);
}

export function describeCurrentAudioOutput(deviceId: string | undefined, preferred: AudioOutputPreference | null): CurrentAudioOutput {
  const currentId = typeof deviceId === "string" && deviceId.length <= 256 ? deviceId : "";
  if (!currentId) return {
    deviceId: "",
    label: "系统默认输出",
    message: preferred
      ? "当前音轨使用系统默认输出；上次选择不会自动恢复，可在下方手动恢复。"
      : "对端声音使用系统默认输出；如需更改，请手动选择。",
  };
  if (preferred?.deviceId === currentId) return {
    deviceId: currentId,
    label: preferred.label,
    message: "当前音轨继续使用你先前选择的输出；切换音轨不会自动开始播放。",
  };
  return {
    deviceId: currentId,
    label: "当前已选择的输出设备",
    message: "当前音轨继续使用已有输出设备；你可以手动选择其他设备或恢复系统默认。",
  };
}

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
