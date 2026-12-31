export type SecondaryDisplayStatus = "idle" | "active" | "ended";

export function updateSecondaryDisplayStatus(
  current: SecondaryDisplayStatus,
  streamCount: number,
): SecondaryDisplayStatus {
  if (!Number.isSafeInteger(streamCount) || streamCount < 0) return current;
  if (streamCount > 0) return "active";
  return current === "active" ? "ended" : current;
}
