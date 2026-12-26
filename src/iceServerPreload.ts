import type { IceConfiguration } from "./signaling";

export interface IceServerPreload<T> {
  readonly promise: Promise<T>;
  refresh(): Promise<T>;
  throwIfAborted(): void;
  abort(): void;
}

export interface PreloadedIceConfiguration {
  configuration: IceConfiguration;
  requestStartedAt: number;
}

export function preloadIceConfiguration(
  load: (signal: AbortSignal) => Promise<IceConfiguration>,
): IceServerPreload<PreloadedIceConfiguration> {
  return preloadIceServers(async signal => {
    const requestStartedAt = performance.now();
    const configuration = await load(signal);
    return { configuration, requestStartedAt };
  });
}

function validIceServerList(value: unknown): value is IceConfiguration["iceServers"] {
  if (!Array.isArray(value)) return false;
  return value.every((server: unknown) => {
    if (server === null || typeof server !== "object" || !("urls" in server)) return false;
    const record = server as Record<string, unknown>;
    const urls = record.urls;
    return Array.isArray(urls) && urls.length > 0 &&
      urls.every((url: unknown) => typeof url === "string" && url.length > 0 && url === url.trim() && /^(?:stuns?|turns?):/i.test(url)) &&
      (record.username === undefined || typeof record.username === "string") &&
      (record.credential === undefined || typeof record.credential === "string");
  });
}

function remainingLifetimeIsSufficient(
  preload: PreloadedIceConfiguration,
  now: number,
  negotiationWindowMs: number,
): boolean {
  const servers = preload.configuration.iceServers;
  if (!validIceServerList(servers)) return false;
  const hasTurnServer = servers.some(server =>
    server.urls.some(url => typeof url === "string" && /^turns?:/i.test(url)));
  if (!hasTurnServer) return true;
  const lifetimeSeconds = preload.configuration.credentialLifetimeSeconds;
  if (lifetimeSeconds === undefined) return false;
  const ageMs = now - preload.requestStartedAt;
  const lifetimeMs = lifetimeSeconds * 1000;
  return Number.isFinite(lifetimeSeconds) && lifetimeSeconds > 0 &&
    Number.isFinite(lifetimeMs) &&
    Number.isFinite(ageMs) && ageMs >= 0 &&
    Number.isFinite(negotiationWindowMs) && negotiationWindowMs >= 0 &&
    ageMs + negotiationWindowMs < lifetimeMs;
}

export function canReusePreloadedIceConfiguration(
  preload: PreloadedIceConfiguration,
  now: number,
  negotiationWindowMs: number,
): boolean {
  return remainingLifetimeIsSufficient(preload, now, negotiationWindowMs);
}

export function canUseFreshIceConfiguration(
  preload: PreloadedIceConfiguration,
  now: number,
  negotiationWindowMs: number,
): boolean {
  const servers = preload.configuration.iceServers;
  if (!validIceServerList(servers)) return false;
  const hasTurnServer = servers.some(server =>
    server.urls.some(url => /^turns?:/i.test(url)));
  if (hasTurnServer && preload.configuration.credentialLifetimeSeconds === undefined) return true;
  return remainingLifetimeIsSufficient(preload, now, negotiationWindowMs);
}

export async function loadIceServersWithinNegotiationWindow(
  preload: IceServerPreload<PreloadedIceConfiguration>,
  negotiationWindowMs: number,
  forceRefresh = false,
): Promise<IceConfiguration["iceServers"]> {
  let loaded: PreloadedIceConfiguration;
  if (forceRefresh) {
    loaded = await preload.refresh();
    preload.throwIfAborted();
  } else {
    try {
      loaded = await preload.promise;
      preload.throwIfAborted();
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && error.name === "AbortError") throw error;
      loaded = await preload.refresh();
      preload.throwIfAborted();
    }
  }
  if (!forceRefresh && canReusePreloadedIceConfiguration(loaded, performance.now(), negotiationWindowMs)) {
    return loaded.configuration.iceServers;
  }
  if (!forceRefresh) {
    loaded = await preload.refresh();
    preload.throwIfAborted();
  }
  if (!validIceServerList(loaded.configuration.iceServers)) {
    throw new Error("ice_configuration_invalid");
  }
  if (!canUseFreshIceConfiguration(loaded, performance.now(), negotiationWindowMs)) {
    throw new Error("ice_credentials_expiring");
  }
  return loaded.configuration.iceServers;
}

export function preloadIceServers<T>(load: (signal: AbortSignal) => Promise<T>): IceServerPreload<T> {
  let initialFlight: Promise<T> | null = null;
  let refreshFlight: Promise<T> | null = null;
  let cachedValue: T | undefined;
  let hasCachedValue = false;
  let requestSequence = 0;
  let cachedSequence = 0;
  const activeControllers = new Set<AbortController>();
  let aborted = false;

  const abortError = () => new DOMException("ICE server preload was aborted", "AbortError");
  const throwIfAborted = () => {
    if (aborted) throw abortError();
  };
  const startLoad = (kind: "initial" | "refresh"): Promise<T> => {
    const controller = new AbortController();
    const sequence = ++requestSequence;
    activeControllers.add(controller);
    let request: Promise<T>;
    try {
      request = Promise.resolve(load(controller.signal));
    } catch (error) {
      request = Promise.reject(error);
    }
    const tracked = request.then(result => {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (sequence > cachedSequence) {
        cachedSequence = sequence;
        cachedValue = result;
        hasCachedValue = true;
      }
      return result;
    }).finally(() => {
      activeControllers.delete(controller);
      if (kind === "initial" && initialFlight === tracked) initialFlight = null;
      if (kind === "refresh" && refreshFlight === tracked) refreshFlight = null;
    });
    void tracked.catch(() => undefined);
    if (kind === "initial") initialFlight = tracked;
    else refreshFlight = tracked;
    return tracked;
  };

  startLoad("initial");
  return {
    get promise() {
      if (aborted) return Promise.reject(abortError());
      if (refreshFlight) return refreshFlight;
      if (hasCachedValue) return Promise.resolve(cachedValue!);
      return initialFlight ?? startLoad("initial");
    },
    refresh() {
      if (aborted) return Promise.reject(abortError());
      return refreshFlight ?? startLoad("refresh");
    },
    throwIfAborted,
    abort() {
      if (aborted) return;
      aborted = true;
      for (const controller of activeControllers) controller.abort();
    },
  };
}
