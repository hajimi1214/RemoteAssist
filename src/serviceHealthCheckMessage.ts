import { SignalingHttpError } from "./signaling.ts";

export function serviceHealthCheckSuccessMessage(durationMs: number): string {
  return `健康检查通过。本次耗时 ${durationMs.toFixed(1)} ms。仅表示当前服务的信令健康端点已就绪，不代表设备在线或远程桌面媒体连接正常。`;
}

export function serviceHealthCheckMessage(error: unknown): string {
  if (error instanceof SignalingHttpError) {
    if (error.status === 503) return "服务已响应，但暂未就绪（HTTP 503）。请稍后重试，并检查服务和数据库状态。";
    return `服务已响应，但健康检查未通过（HTTP ${error.status}）。请检查服务地址和部署配置。`;
  }
  if (error instanceof Error) {
    if (error.message === "signaling_health_invalid_response") return "服务已响应，但响应格式不符合健康检查要求。请确认地址指向 RemoteAssist 服务。";
    if (error.message === "signaling_health_unhealthy") return "服务已响应，但健康检查报告未就绪。请检查服务和数据库状态后重试。";
    if (error.name === "TimeoutError") return "健康检查等待超时。服务可能响应较慢；请检查服务状态、网络和防火墙后重试。";
  }
  return "无法连接或服务未就绪。请检查 HTTPS 地址、证书信任、网络和防火墙设置。";
}
