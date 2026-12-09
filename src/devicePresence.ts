import type { Device } from "./signaling";

/** Keep the current device's successful heartbeat newer than the list snapshot. */
export function devicesAfterListRefreshSuccess(devices: Device[], currentHeartbeat: Device | null): Device[] {
  if (!currentHeartbeat) return devices;

  const currentDevice = { ...currentHeartbeat, current: true, online: true };
  const next = devices.map(device => device.id === currentDevice.id ? currentDevice : device);
  if (!next.some(device => device.id === currentDevice.id)) next.unshift(currentDevice);
  return next;
}

/**
 * A failed device-list refresh cannot confirm that cached remote devices are
 * still online. Keep only a successful heartbeat's local device online.
 */
export function devicesAfterListRefreshFailure(devices: Device[], currentHeartbeat: Device | null): Device[] {
  const currentDevice = currentHeartbeat ? { ...currentHeartbeat, current: true, online: true } : null;
  const next = devices.map(device => {
    if (currentDevice && device.id === currentDevice.id) return currentDevice;
    return device.online ? { ...device, online: false } : device;
  });

  if (currentDevice && !next.some(device => device.id === currentDevice.id)) next.unshift(currentDevice);
  return next;
}
