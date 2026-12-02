import { allowsLanHttp, isPrivateLanHost } from "./lanTest.ts";

export type ServiceProfile = "unconfigured" | "local" | "lan" | "self-hosted" | "invalid";

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const octets = host.split(".").map(Number);
  return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) && octets[0] === 127;
}

function isIPv4LinkLocal(host: string): boolean {
  const octets = host.split(".");
  if (octets.length !== 4 || octets.some(part => !/^\d{1,3}$/.test(part))) return false;
  const values = octets.map(Number);
  return values.every(value => value <= 255) && values[0] === 169 && values[1] === 254;
}

function isLanHost(host: string): boolean {
  if (isPrivateLanHost(host) || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  if (isIPv4LinkLocal(host)) return true;
  if (host.includes(":") && (/^(fc|fd)/.test(host) || /^fe[89ab]/.test(host))) return true;
  return false;
}

export function classifyServiceAddress(value: string): ServiceProfile {
  const trimmed = value.trim();
  if (!trimmed) return "unconfigured";

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "invalid";
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return "invalid";

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isLoopbackHost(host)) {
    return url.protocol === "https:" || url.protocol === "http:" ? "local" : "invalid";
  }
  if (isLanHost(host)) {
    if (url.protocol !== "https:" && !allowsLanHttp(url)) return "invalid";
    return "lan";
  }
  if (url.protocol === "https:") return "self-hosted";
  return "invalid";
}

export function serviceProfileLabel(profile: ServiceProfile): string {
  switch (profile) {
    case "local": return "本机开发服务";
    case "lan": return "局域网服务";
    case "self-hosted": return "公网 HTTPS 服务";
    case "unconfigured": return "尚未配置";
    case "invalid": return "地址无效或不安全";
  }
}

export function serviceProfileDescription(profile: ServiceProfile): string {
  switch (profile) {
    case "local": return "仅本机开发环境使用；手机或另一台电脑通常无法访问 localhost。";
    case "lan": return "面向同一局域网的自建服务。正式客户端要求 HTTPS 和受信任的 IP/主机名证书。";
    case "self-hosted": return "根据公网 HTTPS 地址推断，不代表验证了运营者身份；请仅连接你自行部署或明确授权的服务。远端访问还需要网络与 TURN 配置。";
    case "unconfigured": return "可填写本机开发、局域网或自建公网服务地址。";
    case "invalid": return "客户端只接受 HTTPS 服务；仅隔离 LAN 测试构建可用私有 IPv4 HTTP。";
  }
}
