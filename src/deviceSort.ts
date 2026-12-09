import type { Device } from "./signaling.ts";

export type DeviceSort = "lastSeen" | "name";

const nameCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

function displayName(device: Device): string {
  return device.note || device.deviceName || "";
}

function compareId(a: Device, b: Device): number {
  const left = a.id ?? "";
  const right = b.id ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareName(a: Device, b: Device): number {
  return nameCollator.compare(displayName(a), displayName(b)) || compareId(a, b);
}

export function sortDevices(devices: Device[], sort: DeviceSort): Device[] {
  return devices
    .map((device, index) => ({
      device,
      index,
      lastSeen: typeof device.lastSeenAt === "string" ? Date.parse(device.lastSeenAt) : Number.NaN,
    }))
    .sort((a, b) => {
      if (sort === "name") return compareName(a.device, b.device) || a.index - b.index;

      const aValid = Number.isFinite(a.lastSeen);
      const bValid = Number.isFinite(b.lastSeen);
      if (aValid !== bValid) return aValid ? -1 : 1;
      if (aValid && a.lastSeen !== b.lastSeen) return b.lastSeen - a.lastSeen;
      return compareName(a.device, b.device) || a.index - b.index;
    })
    .map(({ device }) => device);
}
