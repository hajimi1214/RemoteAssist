type VideoCodecCapability = { channels?: number; clockRate: number; mimeType: string; sdpFmtpLine?: string };

export function h264PreferredVideoCodecs<SenderCodec extends VideoCodecCapability, ReceiverCodec extends VideoCodecCapability>(
  senderCodecs: readonly SenderCodec[] | null | undefined,
  receiverCodecs: readonly ReceiverCodec[] | null | undefined,
): ReceiverCodec[] | undefined {
  if (!senderCodecs?.some(codec => normalizedMimeType(codec) === "video/h264")) return;
  if (!receiverCodecs) return;
  const h264 = receiverCodecs
    .filter(codec => normalizedMimeType(codec) === "video/h264")
    .sort((left, right) => h264HardwarePreferenceScore(left) - h264HardwarePreferenceScore(right));
  if (h264.length === 0) return;
  return [...h264, ...receiverCodecs.filter(codec => normalizedMimeType(codec) !== "video/h264")];
}

function normalizedMimeType(codec: VideoCodecCapability): string {
  return codec.mimeType.trim().toLowerCase();
}

function h264HardwarePreferenceScore(codec: VideoCodecCapability): number {
  const fmtp = codec.sdpFmtpLine?.toLowerCase() ?? "";
  return (hasFmtpParameter(fmtp, "packetization-mode", "1") ? 0 : 2) +
    (hasFmtpParameter(fmtp, "profile-level-id", "42e01f") ? 0 : 1);
}

function hasFmtpParameter(fmtp: string, name: string, expected: string): boolean {
  return fmtp.split(";").some(parameter => {
    const separator = parameter.indexOf("=");
    return separator >= 0 && parameter.slice(0, separator).trim() === name && parameter.slice(separator + 1).trim() === expected;
  });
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
