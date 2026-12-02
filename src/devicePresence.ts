import type { Device } from "./signaling";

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
