type ContinuationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type ContinuationHistory = Pick<History, "state" | "replaceState">;
const historyField = "remoteassistContinuations";
const allowedKeys = ["remoteassist.loginContinuation", "remoteassist.guestServiceContinuation"];

export function createContinuationStorage(
  getSessionStorage: () => ContinuationStorage,
  getHistory: () => ContinuationHistory,
): ContinuationStorage {
  function validateKey(key: string) {
    if (!allowedKeys.includes(key)) throw new Error("unsupported_continuation_key");
  }

  function readHistory() {
    const history = getHistory();
    const state: unknown = history.state;
    if (state !== null && (typeof state !== "object" || Array.isArray(state))) {
      throw new Error("unsupported_continuation_history_state");
    }
    const root = (state ?? {}) as Record<string, unknown>;
    const entries = root[historyField];
    const values: Record<string, string> = {};
    if (entries && typeof entries === "object" && !Array.isArray(entries)) {
      for (const key of allowedKeys) {
        const value = (entries as Record<string, unknown>)[key];
        if (typeof value === "string") values[key] = value;
      }
    }
    return { history, root, values };
  }

  function writeHistory(key: string, value: string | null) {
    const { history, root, values } = readHistory();
    if (value === null && !(key in values)) return;
    if (value === null) delete values[key];
    else values[key] = value;
    const next = { ...root };
    if (Object.keys(values).length) next[historyField] = values;
    else delete next[historyField];
    history.replaceState(next, "");
  }

  return {
    getItem(key) {
      validateKey(key);
      let value: string | null = null;
      let sessionFailure: unknown;
      try { value = getSessionStorage().getItem(key); } catch (error) { sessionFailure = error; }
      if (value !== null) return value;
      try { return readHistory().values[key] ?? null; } catch (historyFailure) {
        if (sessionFailure !== undefined) throw sessionFailure;
        throw historyFailure;
      }
    },
    setItem(key, value) {
      validateKey(key);
      try { getSessionStorage().setItem(key, value); } catch {
        try { getSessionStorage().removeItem(key); } catch { /* The history value remains the fallback if the session value is inaccessible. */ }
        writeHistory(key, value);
        return;
      }
      try {
        writeHistory(key, null);
      } catch {
        // A successful session write remains authoritative if history cleanup is unavailable.
      }
    },
    removeItem(key) {
      validateKey(key);
      let sessionFailure: unknown;
      try { getSessionStorage().removeItem(key); } catch (error) { sessionFailure = error; }
      writeHistory(key, null);
      if (sessionFailure !== undefined) throw sessionFailure;
    },
  };
}

export const browserContinuationStorage = createContinuationStorage(
  () => globalThis.sessionStorage,
  () => globalThis.history,
);
