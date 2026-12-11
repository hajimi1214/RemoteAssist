import { remainingAssistCodeSeconds, shouldRevealAssistCode } from "./assistCodeExpiry.ts";

export type AssistCodeCopyResult = "copied" | "unavailable" | "failed";

export async function copyAssistCode(
  code: string,
  expiresAt: string,
  consumed: boolean,
  writeText?: (text: string) => Promise<void>,
  nowMs = Date.now(),
): Promise<AssistCodeCopyResult> {
  if (!shouldRevealAssistCode(consumed, remainingAssistCodeSeconds(expiresAt, nowMs))) return "unavailable";
  if (!writeText) return "failed";

  try {
    await writeText(code);
    return "copied";
  } catch {
    return "failed";
  }
}
