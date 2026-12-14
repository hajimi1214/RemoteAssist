import { normalizeAssistCodePaste } from "./assistCodeInput.ts";

export type AssistInvitePasteResult =
  | { kind: "code"; code: string }
  | { kind: "mismatch"; configuredOrigin: string; inviteOrigin: string }
  | { kind: "invalid" };

export type AssistInvitePasteInput = {
  text: string;
  configuredServiceAddress: string;
};

function readOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (
      url.username ||
      url.password ||
      url.origin === "null" ||
      (url.protocol !== "http:" && url.protocol !== "https:")
    ) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function readSingleLineValue(text: string, label: string): string | null {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...text.matchAll(new RegExp(`^[\\t ]*${escapedLabel}[\\t ]*[:：][\\t ]*([^\\r\\n]*?)[\\t ]*$`, "gmu"))];
  return matches.length === 1 ? matches[0]?.[1]?.trim() ?? null : null;
}

/**
 * Parses either the existing code-only paste form or one complete formatted
 * invite. An invite can supply a code only when its origin matches the
 * already configured service; this helper never changes that configuration or
 * initiates a connection.
 */
export function parseAssistInvitePaste({
  text,
  configuredServiceAddress,
}: AssistInvitePasteInput): AssistInvitePasteResult {
  if (typeof text !== "string" || !text.trim()) return { kind: "invalid" };
  const directCode = normalizeAssistCodePaste(text);
  if (directCode !== null) return { kind: "code", code: directCode };

  const configuredOrigin = readOrigin(configuredServiceAddress);
  const inviteAddress = readSingleLineValue(text, "服务地址");
  const inviteCode = readSingleLineValue(text, "一次性操控码");
  if (configuredOrigin === null || inviteAddress === null || inviteCode === null) return { kind: "invalid" };
  if (!/^\d{8}$/.test(inviteCode)) return { kind: "invalid" };

  const inviteOrigin = readOrigin(inviteAddress);
  if (inviteOrigin === null) return { kind: "invalid" };
  if (inviteOrigin !== configuredOrigin) return { kind: "mismatch", configuredOrigin, inviteOrigin };
  return { kind: "code", code: inviteCode };
}
