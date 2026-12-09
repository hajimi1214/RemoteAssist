import type { Device } from "./signaling";

export type PresenceDevice = Device & { presenceUnknown?: boolean };

/** Keep the current device's successful heartbeat newer than the list snapshot. */
export function devicesAfterListRefreshSuccess(devices: Device[], currentHeartbeat: Device | null): Device[] {
  if (!currentHeartbeat) return devices;

  const currentDevice = { ...currentHeartbeat, current: true, online: true };
  const next = devices.map(device => device.id === currentDevice.id ? currentDevice : device);
  if (!next.some(device => device.id === currentDevice.id)) next.unshift(currentDevice);
  return next;
}

/**
 * A failed list refresh cannot establish the current status of cached remote
 * devices. Mark them unknown and keep them non-connectable until refreshed.
 */
export function devicesAfterListRefreshFailure(devices: PresenceDevice[], currentHeartbeat: Device | null): PresenceDevice[] {
  const currentDevice = currentHeartbeat ? { ...currentHeartbeat, current: true, online: true } : null;
  const next = devices.map(device => {
    if (currentDevice && device.id === currentDevice.id) return currentDevice;
    return device.current ? { ...device, online: false, presenceUnknown: false } : { ...device, online: false, presenceUnknown: true };
  });

  if (currentDevice && !next.some(device => device.id === currentDevice.id)) next.unshift(currentDevice);
  return next;
}
