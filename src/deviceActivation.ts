import type { Device } from "./signaling.ts";

export type DeviceActivationTarget = Pick<Device, "id" | "current" | "online" | "osName" | "appVersion">;

export type DirectControlClientCompatibility = "supported" | "outdated" | "unknown";

const directControlClientVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)?$/;

export function classifyDirectControlClient(target: Pick<Device, "appVersion">): DirectControlClientCompatibility {
  if (typeof target.appVersion !== "string") return "unknown";
  const match = directControlClientVersionPattern.exec(target.appVersion);
  if (!match) return "unknown";

  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return "unknown";
  return major > 0 || minor >= 10 ? "supported" : "outdated";
}

export function supportsDirectControlClient(target: Pick<Device, "appVersion">): boolean {
  return classifyDirectControlClient(target) === "supported";
}

export function canDirectControl(target: DeviceActivationTarget, currentDevice: Device | null): boolean {
  return !!currentDevice && !target.current && target.online && target.osName === "Windows" && supportsDirectControlClient(target);
}

export function activateDeviceFromList(
  target: Device,
  currentDevice: Device | null,
  connect: (device: Device) => void,
  inspect: (device: Device) => void,
): "connected" | "selected" {
  if (canDirectControl(target, currentDevice)) {
    connect(target);
    return "connected";
  }
  inspect(target);
  return "selected";
}
