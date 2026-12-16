import type { View } from "./ux";
import { browserContinuationStorage } from "./serviceSwitchContinuation.ts";

const storageKey = "remoteassist.loginContinuation";
const validViews = new Set<View>(["Dashboard", "My Devices", "Remote Assist", "Sessions", "Settings"]);

export type AuthMode = "signin" | "register";
export type LoginContinuation = { view: View; mode: AuthMode; remember?: boolean; newAssistCode?: boolean; oneTimeCodeReauthentication?: boolean; deviceReauthentication?: boolean };
export type ResumedLoginTarget = Pick<LoginContinuation, "view" | "remember" | "newAssistCode" | "oneTimeCodeReauthentication" | "deviceReauthentication">;
export type LoginContinuationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type LoginContinuationStorageSource = () => LoginContinuationStorage;

const browserStorage: LoginContinuationStorageSource = () => browserContinuationStorage;

export function loginTargetFromContinuation(continuation: LoginContinuation): ResumedLoginTarget {
  return {
    view: continuation.view,
    ...(typeof continuation.remember === "boolean" ? { remember: continuation.remember } : {}),
    ...(continuation.newAssistCode ? { newAssistCode: true } : {}),
    ...(continuation.oneTimeCodeReauthentication ? { oneTimeCodeReauthentication: true } : {}),
    ...(continuation.deviceReauthentication ? { deviceReauthentication: true } : {}),
  };
}

export function rememberLoginContinuation(view: View, serviceAddress: string, mode: AuthMode = "signin", getStorage: LoginContinuationStorageSource = browserStorage, newAssistCode = false, oneTimeCodeReauthentication = false, remember?: boolean, deviceReauthentication = false): boolean {
  if (!serviceAddress || !validViews.has(view) || (mode !== "signin" && mode !== "register")) return false;
  try {
    getStorage().setItem(storageKey, JSON.stringify({
      view,
      serviceAddress,
      mode,
      ...(typeof remember === "boolean" ? { remember } : {}),
      ...(newAssistCode ? { newAssistCode: true } : {}),
      ...(oneTimeCodeReauthentication ? { oneTimeCodeReauthentication: true } : {}),
      ...(deviceReauthentication ? { deviceReauthentication: true } : {}),
    }));
    return true;
  } catch {
    return false;
  }
}

export function consumeLoginContinuation(serviceAddress: string, getStorage: LoginContinuationStorageSource = browserStorage): LoginContinuation | null {
  try {
    const storage = getStorage();
    const raw = storage.getItem(storageKey);
    try { storage.removeItem(storageKey); } catch { /* Sign-in must still work if cleanup is unavailable. */ }
    if (!raw) return null;
    const continuation: unknown = JSON.parse(raw);
    if (!continuation || typeof continuation !== "object") return null;
    const { view, serviceAddress: savedAddress, mode = "signin", remember, newAssistCode = false, oneTimeCodeReauthentication = false, deviceReauthentication = false } = continuation as { view?: unknown; serviceAddress?: unknown; mode?: unknown; remember?: unknown; newAssistCode?: unknown; oneTimeCodeReauthentication?: unknown; deviceReauthentication?: unknown };
    if (savedAddress !== serviceAddress || typeof view !== "string" || !validViews.has(view as View) || (mode !== "signin" && mode !== "register")) return null;
    return {
      view: view as View,
      mode,
      ...(typeof remember === "boolean" ? { remember } : {}),
      ...(newAssistCode === true ? { newAssistCode: true } : {}),
      ...(oneTimeCodeReauthentication === true ? { oneTimeCodeReauthentication: true } : {}),
      ...(deviceReauthentication === true ? { deviceReauthentication: true } : {}),
    };
  } catch {
    return null;
  }
}

export function clearLoginContinuation(getStorage: LoginContinuationStorageSource = browserStorage): void {
  try { getStorage().removeItem(storageKey); } catch { /* Session storage is optional. */ }
}
