import type { View } from "./ux";
import { browserContinuationStorage } from "./serviceSwitchContinuation.ts";

const storageKey = "remoteassist.guestServiceContinuation";
const validViews = new Set<View>(["My Devices", "Remote Assist", "Sessions"]);

export type GuestServiceContinuationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type GuestServiceContinuationStorageSource = () => GuestServiceContinuationStorage;
export type GuestServiceContinuationReason = "one_time_code_service_check" | "guest_service_settings";
export type GuestServiceContinuation = { view: View; reason: GuestServiceContinuationReason | null };

const browserStorage: GuestServiceContinuationStorageSource = () => browserContinuationStorage;

export function rememberGuestServiceContinuation(
  view: View,
  serviceAddress: string,
  getStorage: GuestServiceContinuationStorageSource = browserStorage,
  reason: GuestServiceContinuationReason | null = null,
): boolean {
  if (!validViews.has(view) || !serviceAddress) return false;
  try {
    getStorage().setItem(storageKey, JSON.stringify({ view, serviceAddress, ...(reason ? { reason } : {}) }));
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
    const { view, serviceAddress: savedAddress, reason } = continuation as { view?: unknown; serviceAddress?: unknown; reason?: unknown };
    const validReason = reason === "one_time_code_service_check" || reason === "guest_service_settings" ? reason : null;
    return savedAddress === serviceAddress && typeof view === "string" && validViews.has(view as View)
      ? { view: view as View, reason: validReason }
      : null;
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
