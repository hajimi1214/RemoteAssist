import { sessionResult, type SessionSummary } from "./sessionJournal.ts";

export function sessionHistoryRecoveryTarget(record: SessionSummary): string | null {
  if (record.role !== "control" || !["failed", "interrupted", "expired"].includes(sessionResult(record))) return null;
  const targetName = record.targetName?.trim();
  return targetName || null;
}
