type VideoCodecCapability = { channels?: number; clockRate: number; mimeType: string; sdpFmtpLine?: string };

export function h264PreferredVideoCodecs<SenderCodec extends VideoCodecCapability, ReceiverCodec extends VideoCodecCapability>(
  senderCodecs: readonly SenderCodec[] | null | undefined,
  receiverCodecs: readonly ReceiverCodec[] | null | undefined,
): ReceiverCodec[] | undefined {
  if (!senderCodecs?.some(codec => normalizedMimeType(codec) === "video/h264")) return;
  if (!receiverCodecs) return;
  const validReceiverCodecs = receiverCodecs.filter(codec => normalizedMimeType(codec) !== "");
  const h264 = validReceiverCodecs
    .filter(codec => normalizedMimeType(codec) === "video/h264")
    .sort((left, right) => {
      const preferenceScore = h264HardwarePreferenceScore(left) - h264HardwarePreferenceScore(right);
      return preferenceScore || h264LevelIdc(right) - h264LevelIdc(left);
    });
  if (h264.length === 0) return;
  return [...h264, ...validReceiverCodecs.filter(codec => normalizedMimeType(codec) !== "video/h264")];
}

function normalizedMimeType(codec: VideoCodecCapability | null | undefined): string {
  return typeof codec?.mimeType === "string" ? codec.mimeType.trim().toLowerCase() : "";
}

function h264HardwarePreferenceScore(codec: VideoCodecCapability | null | undefined): number {
  const fmtp = typeof codec?.sdpFmtpLine === "string" ? codec.sdpFmtpLine.toLowerCase() : "";
  return (hasFmtpParameter(fmtp, "packetization-mode", "1") ? 0 : 2) +
    (hasConstrainedBaselineProfile(fmtp) ? 0 : 1);
}

function hasConstrainedBaselineProfile(fmtp: string): boolean {
  const value = fmtpParameterValue(fmtp, "profile-level-id");
  return typeof value === "string" && /^[0-9a-f]{6}$/.test(value) && value.startsWith("42e0");
}

function h264LevelIdc(codec: VideoCodecCapability | null | undefined): number {
  const fmtp = typeof codec?.sdpFmtpLine === "string" ? codec.sdpFmtpLine.toLowerCase() : "";
  const value = fmtpParameterValue(fmtp, "profile-level-id");
  return typeof value === "string" && /^[0-9a-f]{6}$/.test(value)
    ? Number.parseInt(value.slice(4), 16)
    : -1;
}

function fmtpParameterValue(fmtp: string, name: string): string | undefined {
  const parameter = fmtp.split(";").map(value => value.trim()).find(value => {
    const separator = value.indexOf("=");
    return separator >= 0 && value.slice(0, separator).trim() === name;
  });
  if (parameter === undefined) return undefined;
  return parameter.slice(parameter.indexOf("=") + 1).trim();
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
