import type { IceConfiguration } from "./signaling";

export interface IceServerPreload<T> {
  readonly promise: Promise<T>;
  refresh(): Promise<T>;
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

function remainingLifetimeIsSufficient(
  preload: PreloadedIceConfiguration,
  now: number,
  negotiationWindowMs: number,
): boolean {
  const servers = preload.configuration.iceServers;
  if (!Array.isArray(servers)) return false;
  const hasTurnServer = servers.some(server => Array.isArray(server.urls) &&
    server.urls.some(url => typeof url === "string" && /^turns?:/i.test(url)));
  if (!hasTurnServer) return true;
  const lifetimeSeconds = preload.configuration.credentialLifetimeSeconds;
  if (lifetimeSeconds === undefined) return false;
  const ageMs = now - preload.requestStartedAt;
  return Number.isFinite(lifetimeSeconds) && lifetimeSeconds > 0 &&
    Number.isFinite(ageMs) && ageMs >= 0 &&
    Number.isFinite(negotiationWindowMs) && negotiationWindowMs >= 0 &&
    ageMs + negotiationWindowMs < lifetimeSeconds * 1000;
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
  const hasTurnServer = preload.configuration.iceServers.some(server =>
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
  } else {
    try {
      loaded = await preload.promise;
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && error.name === "AbortError") throw error;
      loaded = await preload.refresh();
    }
  }
  if (!forceRefresh && canReusePreloadedIceConfiguration(loaded, performance.now(), negotiationWindowMs)) {
    return loaded.configuration.iceServers;
  }
  if (!forceRefresh) loaded = await preload.refresh();
  if (!canUseFreshIceConfiguration(loaded, performance.now(), negotiationWindowMs)) {
    throw new Error("ice_credentials_expiring");
  }
  return loaded.configuration.iceServers;
}

export function preloadIceServers<T>(load: (signal: AbortSignal) => Promise<T>): IceServerPreload<T> {
  let activeController: AbortController | null = null;
  let inFlight: Promise<T> | null = null;
  let lastPromise: Promise<T> | null = null;
  let hasValue = false;
  let aborted = false;

  const startLoad = (): Promise<T> => {
    const controller = new AbortController();
    activeController = controller;
    let request: Promise<T>;
    try {
      request = Promise.resolve(load(controller.signal));
    } catch (error) {
      request = Promise.reject(error);
    }
    const tracked = request.then(result => {
      hasValue = !controller.signal.aborted;
      return result;
    }, error => {
      hasValue = false;
      throw error;
    }).finally(() => {
      if (activeController === controller) activeController = null;
      if (inFlight === tracked) inFlight = null;
    });
    void tracked.catch(() => undefined);
    inFlight = tracked;
    lastPromise = tracked;
    return tracked;
  };

  startLoad();
  return {
    get promise() {
      if (aborted) return Promise.reject(new DOMException("ICE server preload was aborted", "AbortError"));
      return inFlight ?? (hasValue ? lastPromise! : startLoad());
    },
    refresh() {
      if (aborted) return Promise.reject(new DOMException("ICE server preload was aborted", "AbortError"));
      return inFlight ?? startLoad();
    },
    abort() {
      if (aborted) return;
      aborted = true;
      activeController?.abort();
    },
  };
}
