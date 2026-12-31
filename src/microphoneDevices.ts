export type AudioInputChoice = {
  deviceId: string;
  label: string;
};

export const MICROPHONE_INPUT_PREFERENCE_KEY = "remoteassist.microphoneInputDevice";

type MicrophonePreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function browserMicrophonePreferenceStorage(): MicrophonePreferenceStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch {
    return undefined;
  }
}

export function readPreferredMicrophoneId(storage?: MicrophonePreferenceStorage): string {
  try {
    const value = storage?.getItem(MICROPHONE_INPUT_PREFERENCE_KEY);
    return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : "";
  } catch {
    return "";
  }
}

export function writePreferredMicrophoneId(storage: MicrophonePreferenceStorage | undefined, deviceId: string): void {
  if (!storage) return;
  try {
    if (deviceId.length > 0 && deviceId.length <= 256) storage.setItem(MICROPHONE_INPUT_PREFERENCE_KEY, deviceId);
    else storage.removeItem(MICROPHONE_INPUT_PREFERENCE_KEY);
  } catch {
  }
}

export function listAudioInputChoices(devices: readonly Pick<MediaDeviceInfo, "deviceId" | "kind" | "label">[]): AudioInputChoice[] {
  return devices
    .filter(device => device.kind === "audioinput" && device.deviceId.length > 0)
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label.trim() || `麦克风 ${index + 1}`,
    }));
}

export function activeMicrophoneIsMissing(activeDeviceId: string, choices: readonly Pick<AudioInputChoice, "deviceId">[]): boolean {
  return activeDeviceId.length > 0 && !choices.some(choice => choice.deviceId === activeDeviceId);
}

export function microphoneConstraints(deviceId: string): MediaStreamConstraints {
  return {
    audio: deviceId ? { deviceId: { exact: deviceId } } : true,
    video: false,
  };
}
