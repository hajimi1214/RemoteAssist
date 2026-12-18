type VideoCodecCapability = { channels?: number; clockRate: number; mimeType: string; sdpFmtpLine?: string };

function codecKey(codec: VideoCodecCapability): string {
  return [codec.mimeType.toLowerCase(), codec.clockRate, codec.channels ?? "", codec.sdpFmtpLine?.toLowerCase() ?? ""].join("|");
}

export function h264PreferredVideoCodecs<Codec extends VideoCodecCapability>(
  senderCodecs: readonly Codec[] | null | undefined,
  receiverCodecs: readonly Codec[] | null | undefined,
): Codec[] | undefined {
  if (!senderCodecs?.some(codec => codec.mimeType.toLowerCase() === "video/h264")) return;

  const seen = new Set<string>();
  const codecs = [...senderCodecs, ...(receiverCodecs ?? [])].filter(codec => {
    const key = codecKey(codec);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const h264 = codecs.filter(codec => codec.mimeType.toLowerCase() === "video/h264");
  if (h264.length === 0) return;

  return [...h264, ...codecs.filter(codec => codec.mimeType.toLowerCase() !== "video/h264")];
}

export function applyH264VideoCodecPreference<Codec extends VideoCodecCapability>(
  transceiver: { setCodecPreferences?: (codecs: Codec[]) => void },
  senderCodecs: readonly Codec[] | null | undefined,
  receiverCodecs: readonly Codec[] | null | undefined,
): boolean {
  if (typeof transceiver.setCodecPreferences !== "function") return false;
  const codecs = h264PreferredVideoCodecs(senderCodecs, receiverCodecs);
  if (!codecs) return false;
  try {
    transceiver.setCodecPreferences(codecs);
    return true;
  } catch {
    return false;
  }
}
