export function remainingAssistCodeSeconds(expiresAt: string, nowMs = Date.now()): number | null {
  const expiryMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiryMs) || !Number.isFinite(nowMs)) return null;
  return Math.max(0, Math.ceil((expiryMs - nowMs) / 1000));
}

export function shouldRevealAssistCode(consumed: boolean, remainingSeconds: number | null): boolean {
  return !consumed && remainingSeconds !== null && remainingSeconds > 0;
}
