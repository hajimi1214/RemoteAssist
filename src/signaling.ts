import { configuredServer, androidClient } from "./platform.ts";
import { allowsLanHttp, allowsLocalDevelopmentHttp, developmentBuild } from "./lanTest.ts";
export type SessionState =
  | "CREATED"
  | "WAITING_FOR_CONTROLLER"
  | "WAITING_FOR_HOST_APPROVAL"
  | "AUTHORIZED_ACTIVE"
  | "DISCONNECTED"
  | "EXPIRED"
  | "REJECTED";

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface IceConfiguration {
  iceServers: IceServer[];
  credentialLifetimeSeconds?: number;
}

export interface User {
  id: string;
  username: string;
  email: string;
  role: "user" | "admin";
}

export interface AuthResult {
  user: User;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export class SignalingHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "SignalingHttpError";
  }
}

export type UnauthorizedAccessRecovery = (failedAccessToken: string) => Promise<string | null>;

export interface Device {
  id: string;
  userId: string;
  deviceName: string;
  deviceFingerprint: string;
  osName: string;
  appVersion: string;
  note: string;
  lastSeenAt: string;
  online: boolean;
  current: boolean;
}

export interface DirectSession {
  id: string;
  controllerToken: string;
  state: SessionState;
  expiresAt: string;
  hostDeviceId: string;
  controllerDeviceId: string;
}
export interface DirectPending {id:string;hostToken:string;expiresAt:string;controllerDeviceName:string;hostDeviceId:string;controllerDeviceId:string}
export interface CodeHostSession {id:string;code:string;hostToken:string;expiresAt:string}
export interface CodeControlSession {id:string;controllerToken:string;expiresAt:string}

type ClientBuildEnv = { VITE_SIGNALING_URL?: string };
const clientBuildEnv = (import.meta as ImportMeta & { env?: ClientBuildEnv }).env ?? {};
const productionBuild = import.meta.env?.PROD === true;
const defaultBaseURL = configuredServer() || clientBuildEnv.VITE_SIGNALING_URL || (developmentBuild && !androidClient ? "http://localhost:8080" : "");

function validateServiceURL(baseURL: string): string {
  if (!baseURL) throw new Error("signaling_service_not_configured");
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw new Error("invalid_signaling_service_url");
  }
  if (!(url.protocol === "https:" || allowsLocalDevelopmentHttp(url) || allowsLanHttp(url))) {
    throw new Error("signaling_service_requires_tls");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("invalid_signaling_service_url");
  }
  return url.toString().replace(/\/$/, "");
}

export class SignalingClient {
  private refreshFlight?: { token: string; result: Promise<AuthResult> };
  private unauthorizedAccessRecovery?: UnauthorizedAccessRecovery;
  private readonly baseURL: string;
  constructor(baseURL = defaultBaseURL) { this.baseURL = baseURL.replace(/\/$/, ""); }
  serviceURL():string { return this.getBaseURL(); }
  setUnauthorizedAccessRecovery(recovery?: UnauthorizedAccessRecovery): void {
    this.unauthorizedAccessRecovery = recovery;
  }
  async connectDevice(accessToken:string, hostDeviceId:string, controllerDeviceId:string):Promise<DirectSession> {
    return this.request(`/api/v1/devices/${encodeURIComponent(hostDeviceId)}/connect`,{method:"POST",body:JSON.stringify({controllerDeviceId})},accessToken);
  }
  async incomingDevices(accessToken:string,hostDeviceId:string):Promise<DirectPending[]> {
    const response=await this.request<{sessions:DirectPending[]}>(`/api/v1/devices/${encodeURIComponent(hostDeviceId)}/direct-sessions`,{},accessToken);return response.sessions??[];
  }
  async createCodeSession(accessToken:string):Promise<CodeHostSession> {
    return this.request("/api/v1/share-sessions",{method:"POST",body:JSON.stringify({})},accessToken);
  }
  async joinCodeSession(accessToken:string,code:string):Promise<CodeControlSession> {
    return this.request("/api/v1/control-sessions/join",{method:"POST",body:JSON.stringify({code})},accessToken);
  }

  async register(username: string, email: string, password: string, signal?: AbortSignal): Promise<AuthResult> {
    return this.request<AuthResult>("/api/v1/auth/register", {
      method: "POST",
      body: JSON.stringify({ username, email, password }), signal
    });
  }

  async login(login: string, password: string, signal?: AbortSignal): Promise<AuthResult> {
    return this.request<AuthResult>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ login, password }), signal
    });
  }

  async refresh(refreshToken: string): Promise<AuthResult> {
    if (this.refreshFlight?.token === refreshToken) return this.refreshFlight.result;
    const result = this.request<AuthResult>("/api/v1/auth/refresh", {
      method: "POST",
      body: JSON.stringify({ refreshToken })
    }).finally(() => {
      if (this.refreshFlight?.token === refreshToken) this.refreshFlight = undefined;
    });
    this.refreshFlight = { token: refreshToken, result };
    return result;
  }

  async logout(refreshToken: string): Promise<void> {
    await this.request("/api/v1/auth/logout", {
      method: "POST",
      body: JSON.stringify({ refreshToken })
    });
  }

  async me(accessToken: string): Promise<User> {
    const body = await this.request<{ user: User }>("/api/v1/auth/me", {}, accessToken);
    return body.user;
  }

  async adminStatus(accessToken: string, signal?: AbortSignal): Promise<{status:string;identityStorage:string;requiresHostConsent:boolean}> {
    return this.request("/api/v1/admin/status",{signal},accessToken);
  }

  async serviceVersion(accessToken: string): Promise<string | null> {
    try {
      const body = await this.request<unknown>("/api/v1/service/version", {}, accessToken);
      if (!body || typeof body !== "object" || Array.isArray(body)) return null;
      const version = (body as { version?: unknown }).version;
      return typeof version === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(version)
        ? version
        : null;
    } catch {
      return null;
    }
  }

  async registerDevice(accessToken: string, refreshToken: string, device: Pick<Device, "deviceName" | "deviceFingerprint" | "osName" | "appVersion">): Promise<Device> {
    const body = await this.request<{ device: Device }>("/api/v1/devices/register", {
      method: "POST",
      body: JSON.stringify({ ...device, refreshToken })
    }, accessToken);
    return body.device;
  }

  async devices(accessToken: string, currentDeviceId: string): Promise<Device[]> {
    const body = await this.request<{ devices: Device[] }>(`/api/v1/devices?currentDeviceId=${encodeURIComponent(currentDeviceId)}`, {}, accessToken);
    return body.devices ?? [];
  }

  async updateDevice(accessToken: string, id: string, note: string): Promise<Device> {
    const body = await this.request<{ device: Device }>(`/api/v1/devices/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ note })
    }, accessToken);
    return body.device;
  }

  async revokeDevice(accessToken: string, id: string): Promise<void> {
    await this.request(`/api/v1/devices/${encodeURIComponent(id)}`, { method: "DELETE" }, accessToken);
  }

  async heartbeat(accessToken: string, id: string): Promise<Device> {
    const body = await this.request<{ device: Device }>(`/api/v1/devices/${encodeURIComponent(id)}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({})
    }, accessToken);
    return body.device;
  }

  async iceServers(accessToken: string, signal?: AbortSignal): Promise<IceServer[]> {
    return (await this.iceConfiguration(accessToken, signal)).iceServers;
  }

  async iceConfiguration(accessToken: string, signal?: AbortSignal): Promise<IceConfiguration> {
    return this.request<IceConfiguration>("/api/v1/ice-config", { signal }, accessToken);
  }

  async testServerHealth(candidateBaseURL: string, signal?: AbortSignal): Promise<number> {
    const serviceURL = validateServiceURL(candidateBaseURL);
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
    requestSignal.throwIfAborted();
    const startedAt = performance.now();
    const response = await fetch(`${serviceURL}/healthz`, {
      method: "GET",
      signal: requestSignal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (response.status !== 200) throw new SignalingHttpError(response.status, `Health check failed: ${response.status}`);

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      requestSignal.throwIfAborted();
      throw new Error("signaling_health_invalid_response");
    }
    requestSignal.throwIfAborted();
    if (!body || typeof body !== "object" || Array.isArray(body) || (body as { status?: unknown }).status !== "ok") {
      throw new Error("signaling_health_unhealthy");
    }
    return Math.max(0, performance.now() - startedAt);
  }

  async disconnect(id: string, token: string): Promise<void> {
    await this.request(`/api/v1/share-sessions/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
      body: JSON.stringify({ token })
    });
  }

  wsURL(sessionId: string, role: "host" | "controller"): string {
    const url = new URL(this.getBaseURL());
    const lanHttp = allowsLanHttp(url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (productionBuild && url.protocol !== "wss:" && !lanHttp) {
      throw new Error("production_signaling_requires_tls");
    }
    url.pathname = "/api/v1/ws";
    url.searchParams.set("sessionId", sessionId);
    url.searchParams.set("role", role);
    return url.toString();
  }

  private async request<T = unknown>(path: string, init: RequestInit = {}, accessToken = "", alreadyRetried = false): Promise<T> {
    const response = await fetch(`${this.getBaseURL()}${path}`, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...init.headers
      }
    });
    init.signal?.throwIfAborted();
    if (!response.ok) {
      if (response.status === 401 && accessToken && !alreadyRetried && path !== "/api/v1/auth/me" && this.unauthorizedAccessRecovery) {
        try {
          const recoveredToken = await this.unauthorizedAccessRecovery(accessToken);
          if (recoveredToken && recoveredToken !== accessToken) {
            return this.request<T>(path, init, recoveredToken, true);
          }
        } catch {
          // Keep the protected request's 401 as the public failure contract.
        }
      }
      const error = await response.text();
      throw new SignalingHttpError(response.status, `Request failed: ${response.status} ${error}`);
    }
    const body = (await response.json()) as T;
    init.signal?.throwIfAborted();
    return body;
  }

  private getBaseURL(): string {
    return validateServiceURL(this.baseURL);
  }
}
