type VideoCodecCapability = { channels?: number; clockRate: number; mimeType: string; sdpFmtpLine?: string };

export function h264PreferredVideoCodecs<SenderCodec extends VideoCodecCapability, ReceiverCodec extends VideoCodecCapability>(
  senderCodecs: readonly SenderCodec[] | null | undefined,
  receiverCodecs: readonly ReceiverCodec[] | null | undefined,
): ReceiverCodec[] | undefined {
  if (!senderCodecs?.some(codec => codec.mimeType.toLowerCase() === "video/h264")) return;
  if (!receiverCodecs) return;
  const h264 = receiverCodecs.filter(codec => codec.mimeType.toLowerCase() === "video/h264");
  if (h264.length === 0) return;
  return [...h264, ...receiverCodecs.filter(codec => codec.mimeType.toLowerCase() !== "video/h264")];
}

export function applyH264VideoCodecPreference<SenderCodec extends VideoCodecCapability, ReceiverCodec extends VideoCodecCapability>(
  transceiver: { setCodecPreferences?: (codecs: ReceiverCodec[]) => void },
  senderCodecs: readonly SenderCodec[] | null | undefined,
  receiverCodecs: readonly ReceiverCodec[] | null | undefined,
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
