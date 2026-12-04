type RuntimeImportMeta = ImportMeta & { env?: { DEV?: boolean; VITE_LAN_TEST?: string } };

const buildEnvironment = (import.meta as RuntimeImportMeta).env;

export const developmentBuild = buildEnvironment?.DEV === true;
export const lanTestBuild = buildEnvironment?.VITE_LAN_TEST === "true";

export function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const octets = host.split(".").map(Number);
  return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) && octets[0] === 127;
}

export function isPrivateLanHost(hostname: string): boolean {
  const parts = hostname.split(".").map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168);
}

export function allowsLanHttp(url: URL): boolean {
  return lanTestBuild && url.protocol === "http:" && isPrivateLanHost(url.hostname);
}

export function allowsLocalDevelopmentHttp(url: URL, enabled = developmentBuild): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return enabled && url.protocol === "http:" && isLoopbackHost(host);
}

export function canUseLanHttp(url: URL, enabled: boolean): boolean {
  return enabled && url.protocol === "http:" && isPrivateLanHost(url.hostname);
}
