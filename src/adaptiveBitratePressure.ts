export type AdaptiveBitratePressure = "none" | "bandwidth" | "remote-jitter" | "packet-loss" | "multiple";

export type BitrateCeilings = {
  bandwidth?: number;
  remoteJitter?: number;
  packetLoss?: number;
};

export function parseAdaptiveBitratePressure(value: unknown): AdaptiveBitratePressure | undefined {
  return value === "none" || value === "bandwidth" || value === "remote-jitter" || value === "packet-loss" || value === "multiple"
    ? value
    : undefined;
}

export function activeBitratePressure(requestedBitrate: number, ceilings: BitrateCeilings): AdaptiveBitratePressure {
  if (!Number.isFinite(requestedBitrate) || requestedBitrate <= 0) return "none";
  const active = (Object.entries(ceilings) as Array<[keyof BitrateCeilings, number | undefined]>)
    .filter((entry): entry is [keyof BitrateCeilings, number] => {
      const value = entry[1];
      return typeof value === "number" && Number.isFinite(value) && value >= 0 && value < requestedBitrate;
    });
  if (active.length === 0) return "none";
  const lowest = Math.min(...active.map(([, value]) => value));
  const lowestKeys = active.filter(([, value]) => value === lowest).map(([key]) => key);
  if (lowestKeys.length > 1) return "multiple";
  if (lowestKeys[0] === "bandwidth") return "bandwidth";
  if (lowestKeys[0] === "remoteJitter") return "remote-jitter";
  return "packet-loss";
}

export function adaptiveBitratePressureLabel(value: unknown): string {
  switch (value) {
    case "bandwidth": return "可用带宽压力";
    case "remote-jitter": return "远端抖动压力";
    case "packet-loss": return "远端丢包压力";
    case "multiple": return "带宽与远端反馈共同施压";
    case "none": return "未检测到硬性限速压力";
    default: return "暂不可用";
  }
}
