import type { View } from "./ux";
import { browserContinuationStorage } from "./serviceSwitchContinuation.ts";
import { isServiceHealthCheckFresh } from "./serviceHealthCheckStatus.ts";

const storageKey = "remoteassist.guestServiceContinuation";
const validViews = new Set<View>(["My Devices", "Remote Assist", "Sessions"]);

export type GuestServiceContinuationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type GuestServiceContinuationStorageSource = () => GuestServiceContinuationStorage;
export type GuestServiceContinuationReason = "one_time_code_service_check" | "guest_service_settings";
export type GuestHealthCheckContinuation = { address: string; checkedAt: number; elapsedMs?: number };
export type GuestServiceContinuation = { view: View; reason: GuestServiceContinuationReason | null; healthCheck?: GuestHealthCheckContinuation };

const browserStorage: GuestServiceContinuationStorageSource = () => browserContinuationStorage;

export function rememberGuestServiceContinuation(
  view: View,
  serviceAddress: string,
  getStorage: GuestServiceContinuationStorageSource = browserStorage,
  reason: GuestServiceContinuationReason | null = null,
  healthCheck?: GuestHealthCheckContinuation | null,
): boolean {
  if (!validViews.has(view) || !serviceAddress) return false;
  try {
    const validHealthCheck = healthCheck?.address === serviceAddress &&
      isServiceHealthCheckFresh(healthCheck, serviceAddress) &&
      (healthCheck.elapsedMs === undefined || Number.isFinite(healthCheck.elapsedMs) && healthCheck.elapsedMs >= 0)
      ? { address: healthCheck.address, checkedAt: healthCheck.checkedAt, ...(healthCheck.elapsedMs === undefined ? {} : { elapsedMs: healthCheck.elapsedMs }) }
      : null;
    getStorage().setItem(storageKey, JSON.stringify({ view, serviceAddress, ...(reason ? { reason } : {}), ...(validHealthCheck ? { healthCheck: validHealthCheck } : {}) }));
    return true;
  } catch {
    return false;
  }
}

export function consumeGuestServiceContinuationDetails(
  serviceAddress: string,
  getStorage: GuestServiceContinuationStorageSource = browserStorage,
): GuestServiceContinuation | null {
  try {
    const storage = getStorage();
    const raw = storage.getItem(storageKey);
    try { storage.removeItem(storageKey); } catch { /* Consume once even if cleanup is unavailable. */ }
    if (!raw) return null;
    const continuation: unknown = JSON.parse(raw);
    if (!continuation || typeof continuation !== "object") return null;
    const { view, serviceAddress: savedAddress, reason, healthCheck } = continuation as { view?: unknown; serviceAddress?: unknown; reason?: unknown; healthCheck?: unknown };
    const validReason = reason === "one_time_code_service_check" || reason === "guest_service_settings" ? reason : null;
    if (savedAddress !== serviceAddress || typeof view !== "string" || !validViews.has(view as View)) return null;
    const evidence = healthCheck && typeof healthCheck === "object" ? healthCheck as Partial<GuestHealthCheckContinuation> : null;
    const validHealthCheck = evidence?.address === serviceAddress && typeof evidence.checkedAt === "number" &&
      isServiceHealthCheckFresh({ address: evidence.address, checkedAt: evidence.checkedAt }, serviceAddress) &&
      (evidence.elapsedMs === undefined || typeof evidence.elapsedMs === "number" && Number.isFinite(evidence.elapsedMs) && evidence.elapsedMs >= 0)
      ? { address: evidence.address, checkedAt: evidence.checkedAt, ...(evidence.elapsedMs === undefined ? {} : { elapsedMs: evidence.elapsedMs }) }
      : undefined;
    return { view: view as View, reason: validReason, ...(validHealthCheck ? { healthCheck: validHealthCheck } : {}) };
  } catch {
    return null;
  }
}

export function consumeGuestServiceContinuation(
  serviceAddress: string,
  getStorage: GuestServiceContinuationStorageSource = browserStorage,
): View | null {
  return consumeGuestServiceContinuationDetails(serviceAddress, getStorage)?.view ?? null;
}

export function clearGuestServiceContinuation(getStorage: GuestServiceContinuationStorageSource = browserStorage): void {
  try { getStorage().removeItem(storageKey); } catch { /* Session storage is optional. */ }
}
