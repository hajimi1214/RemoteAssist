import { remainingAssistCodeSeconds, shouldRevealAssistCode } from "./assistCodeExpiry.ts";

export type AssistCodeCopyResult = "copied" | "unavailable" | "failed";

export async function copyAssistCode(
  code: string,
  expiresAt: string,
  consumed: boolean,
  writeText?: (text: string) => Promise<void>,
  nowMs?: number,
  now: () => number = nowMs === undefined ? Date.now : () => nowMs,
): Promise<AssistCodeCopyResult> {
  const requestedAt = nowMs ?? now();
  if (!shouldRevealAssistCode(consumed, remainingAssistCodeSeconds(expiresAt, requestedAt))) return "unavailable";
  if (!writeText) return "failed";

  try {
    await writeText(code);
    if (!shouldRevealAssistCode(consumed, remainingAssistCodeSeconds(expiresAt, now()))) return "unavailable";
    return "copied";
  } catch {
    return "failed";
  }
}
