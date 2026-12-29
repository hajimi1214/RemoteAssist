export type AudioInputChoice = {
  deviceId: string;
  label: string;
};

export function listAudioInputChoices(devices: readonly Pick<MediaDeviceInfo, "deviceId" | "kind" | "label">[]): AudioInputChoice[] {
  return devices
    .filter(device => device.kind === "audioinput" && device.deviceId.length > 0)
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label.trim() || `麦克风 ${index + 1}`,
    }));
}

export function microphoneConstraints(deviceId: string): MediaStreamConstraints {
  return {
    audio: deviceId ? { deviceId: { exact: deviceId } } : true,
    video: false,
  };
}
