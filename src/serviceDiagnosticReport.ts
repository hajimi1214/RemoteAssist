import { isServiceHealthCheckFresh, SERVICE_HEALTH_RESULT_TTL_MS } from "./serviceHealthCheckStatus.ts";
import type { ServiceProfile } from "./serviceProfile.ts";

export type ServiceDiagnosticHealthResult = {
  address: string;
  ok: boolean;
  checkedAt: number;
} | null;

export type ServiceDiagnosticReportInput = {
  clientVersion: string;
  serviceProfile: ServiceProfile;
  signalingStatus: string;
  serviceAddress: string;
  healthCheckPending: boolean;
  healthCheckResult: ServiceDiagnosticHealthResult;
  serverVersion: string | null;
};

const profileLabels: Record<ServiceProfile, string> = {
  local: "本机服务",
  lan: "局域网服务",
  "self-hosted": "自建公网服务",
  unconfigured: "尚未配置",
  invalid: "地址无效或不安全",
};

function safeVersion(value: string | null): string {
  const version = value?.trim() ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(version) ? version : "未知";
}

function signalingLabel(status: string): string {
  switch (status) {
    case "Connected": return "在线";
    case "Connecting": return "连接中";
    case "Disconnected": return "离线";
    default: return "未知";
  }
}

function healthSummary(input: ServiceDiagnosticReportInput, now: number): string {
  if (input.healthCheckPending) return "检查中";

  const result = input.healthCheckResult;
  if (!result || result.address !== input.serviceAddress || !Number.isFinite(result.checkedAt)) return "未检查";

  const checkedAt = new Date(result.checkedAt);
  if (!Number.isFinite(checkedAt.getTime())) return "检查时间无效";
  const checkedAtText = checkedAt.toISOString();
  if (isServiceHealthCheckFresh(result, input.serviceAddress, now)) {
    return `${result.ok ? "通过" : "未通过"}（${checkedAtText}）`;
  }
  if (now - result.checkedAt > SERVICE_HEALTH_RESULT_TTL_MS) return `已过期（最近检查：${checkedAtText}）`;
  return "检查时间无效";
}

export function createServiceDiagnosticReport(input: ServiceDiagnosticReportInput, now = Date.now()): string {
  return [
    "RemoteAssist 服务诊断",
    `客户端版本：${safeVersion(input.clientVersion)}`,
    `服务类型：${profileLabels[input.serviceProfile] ?? "未知"}`,
    `信令连接：${signalingLabel(input.signalingStatus)}`,
    `最近健康检查：${healthSummary(input, now)}`,
    `服务端版本：${safeVersion(input.serverVersion)}`,
    "隐私：未包含服务地址、账号标识、凭据或会话媒体数据。",
  ].join("\n");
}
