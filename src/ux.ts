export type View = "Dashboard" | "My Devices" | "Remote Assist" | "Sessions" | "Settings";
export type Theme = "system" | "light" | "dark";
export type RemoteScreenDisplayMode = "fit" | "fill" | "100" | "150";

export function remoteScreenDisplayMode(value: unknown): RemoteScreenDisplayMode {
  return value === "fill" || value === "100" || value === "150" || value === "fit" ? value : "fit";
}

export const SERVICE_DISCONNECTED_BANNER_MESSAGE = "暂时无法连接信令服务。已有会话会在短暂中断时尝试恢复，恢复期间远程输入会暂停；如果会话已结束，请重新连接。";

export const pages: Record<View, { title: string; description: string }> = {
  Dashboard: { title: "工作台", description: "设备、连接和协助入口，都在这里。" },
  "My Devices": { title: "我的设备", description: "选择同账号在线电脑，直接进入桌面。" },
  "Remote Assist": { title: "远程协助", description: "使用一次性操控码连接另一位用户。" },
  Sessions: { title: "会话记录", description: "在本机查看协助时间、结果与传输路径。" },
  Settings: { title: "设置", description: "管理远程体验、连接服务、辅助功能和账号信息。" }
};

export function remainingTime(expiresAt: number, now: number): string {
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return "00:00";
  const seconds = Math.ceil((expiresAt - now) / 1000);
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

export function friendlyError(error: unknown): string {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (status === 401) return "登录已过期或账号密码不正确，请重新登录。";
  if (status === 403) return "服务器拒绝此操作，请确认账号或设备权限；如果问题持续，请联系服务管理员。";
  if (status === 404) return "未找到该设备或会话，请检查设备状态后重试。";
  if (status === 409) return "当前状态已改变，或账号已存在。请刷新后重试。";
  if (status === 410) return "远程会话已过期，请重新进入设备。";
  if (status === 429) return "操作有些频繁，请稍候再试。";
  if (typeof status === "number" && status >= 500) return "服务器暂时不可用，请稍后重试。";
  if (status === 400) return "请检查填写内容后再试。";
  if (name === "TimeoutError" || name === "AbortError") return "连接超时，请检查网络后重试。";
  if (name === "NotAllowedError") return "你取消了屏幕共享，尚未向对方共享画面。";
  if (message.includes("signaling_service_not_configured")) return "尚未配置服务地址，请前往连接服务设置配置可信地址。";
  if (message.includes("ice_configuration_invalid")) return "自建服务返回的 ICE 配置格式无效，请检查 STUN/TURN 配置后重试。";
  if (message.includes("ice_credentials_expiring")) return "STUN/TURN 凭据在连接协商期间已失效，请检查自建服务的 ICE 凭据配置后重试。";
  if (message.includes("signaling_service") || message.includes("requires_tls")) return "服务地址无效，请使用 HTTPS 服务地址。";
  if (message.includes("primary full display")) return "请选择整个显示器，窗口和标签页暂不支持；连接后可在会话内手动选择其他已连接显示器。";
  if (name === "TypeError") return "无法连接服务器，请检查网络与服务地址。";
  return "操作未完成，请检查连接后重试。";
}

export function connectionLabel(status: string): string {
  const labels: Record<string, string> = {
    "Waiting for device":"等待设备就绪", Idle: "尚未连接", Closed: "会话已关闭", connected: "已连接", connecting: "正在建立连接",
    new: "等待连接", failed: "连接失败", disconnected: "连接已中断", recovering: "网络暂时中断，正在恢复…", closed: "会话已关闭",
    Disconnected: "已断开", "Connection failed": "连接失败", "Connection lost": "连接已中断",
    Rejected: "连接已被拒绝", "Invalid signaling message": "信令消息无效，连接已停止",
    "Service unavailable": "信令服务已关闭",
    "Session ended": "会话已结束", "Session expired": "会话已到期",
    "Capture stopped": "屏幕共享已停止", "Stopped by host": "已停止共享", "Stopped by controller": "已断开连接",
    "signaling error": "连接协商失败"
  };
  return labels[status] ?? "正在连接";
}

export function remoteConnectionLabel(status: string, frameReady: boolean): string {
  if (status === "connected") return frameReady ? "画面已就绪" : "已连接，等待首帧";
  return connectionLabel(status);
}

export function isRemoteFrameReady(status: string, sessionId: string | null | undefined, readySessionId: string | null): boolean {
  return status === "connected" && sessionId != null && readySessionId === sessionId;
}

export function connectionCloseNotice(code: number, oneTimeCodeSession: boolean): string {
  if (code === 1008) {
    return oneTimeCodeSession
      ? "本次远程协助授权已失效，远程输入已停止。请让主机重新生成操控码后再试。"
      : "设备连接授权已失效，远程输入已停止。请使用原账号重新登录后重新连接设备。";
  }
  if (code === 1001) {
    return oneTimeCodeSession
      ? "信令服务已关闭或正在重启，协助已停止。请让主机重新生成操控码，再返回输入新码。"
      : "信令服务已关闭或正在重启，协助已停止。请确认服务恢复后重新连接设备。";
  }
  return "连接已中断，远程输入已停止。请检查网络后重试。";
}

export function connectionResumeFailureNotice(oneTimeCodeSession: boolean): string {
  return oneTimeCodeSession
    ? "连接恢复失败，远程输入已停止。请让主机重新生成操控码，再返回输入新码。"
    : "连接恢复失败，远程输入已停止。请检查网络后重新连接设备。";
}

export function connectionRouteLabel(status: string, route: "P2P" | "TURN Relay" | "Unknown", relayProtocol?: "udp" | "tcp" | "tls"): string {
  if (route === "P2P") return "设备直连";
  if (route === "TURN Relay") return `中继连接 · TURN ${relayProtocol?.toUpperCase() ?? "传输未知"}`;
  if (status === "recovering") return "正在恢复，路径待重新检测";
  if (status === "connected") return "路径信息待获取";
  if (["connecting", "new", "Waiting for device"].includes(status)) return "等待路径检测";
  if ([
    "Idle", "failed", "disconnected", "closed", "Closed", "Disconnected", "Connection failed", "Connection lost",
    "Rejected", "Invalid signaling message", "Service unavailable",
    "Session ended", "Session expired", "Capture stopped", "Stopped by host", "Stopped by controller", "signaling error",
  ].includes(status)) {
    return "无活动路径";
  }
  return "路径未知";
}

export function shouldOfferConnectionDiagnostics(reason: string): boolean {
  return ["negotiation_timeout", "negotiation_failed", "media_network_failed", "display_switch_failed", "connection_lost",
    "heartbeat_timeout", "signaling_unavailable", "signaling_overload", "signaling_congested", "input_channel_closed", "input_channel_failed", "input_delivery_failed"].includes(reason);
}

export function transportFailure(reason:string):string {
  const messages:Record<string,string>={
    negotiation_timeout:"画面连接超时，请检查双方网络或中继服务，再重新发起协助。",
    heartbeat_timeout:"心跳已超时，远程输入已停止。可查看诊断信息，再手动重新连接；不会自动重连。",
    input_congested:"输入通道积压，已停止控制以避免延迟操作。请等待网络恢复后重试。",
    input_authorization_lost:"本机远程控制会话已失效，已停止操作。请重新连接设备。",
    negotiation_failed:"画面协商未完成，请检查服务与网络后重试。",
    media_network_failed:"媒体网络连接失败，远程输入已停止。请检查双方网络及自建服务端的 STUN/TURN 配置后重试；这不表示某一项配置一定有误。",
    display_switch_failed:"共享显示器切换未完成，已安全停止控制。请检查主机显示器和网络后手动重新连接；不会自动切换或重连。",
    connection_lost:"网络连接已中断，远程输入已停止。",
    input_channel_closed:"控制输入通道意外关闭，已安全停止操作。请检查网络后重新连接。",
    input_channel_failed:"控制输入通道发生错误，已安全停止操作。请检查连接后重试。",
    input_delivery_failed:"远程输入未能送达，已安全停止操作。请检查连接后手动重试；不会自动重连。",
    signaling_unavailable:"信令连接已断开，协助已停止。",
    signaling_overload:"信令消息积压过多，协商已安全停止。可查看诊断信息，再手动重新连接；不会自动重连。",
    signaling_congested:"信令发送队列过大，协商已安全停止。可查看诊断信息并检查网络后手动重新连接；不会自动重连。"
  };
  return messages[reason]??"通信通道不可用，已安全结束本次协助。请重新连接。";
}

export function remoteLayout(container: { width: number; height: number }, source: { width: number; height: number }, mode: "fit" | "100" | "150") {
  if (![container.width, container.height, source.width, source.height].every((n) => Number.isFinite(n) && n > 0)) return { width: 0, height: 0, scale: 1 };
  const scale = mode === "fit" ? Math.min(container.width / source.width, container.height / source.height) : mode === "150" ? 1.5 : 1;
  return { width: mode === "fit" ? Math.min(container.width,source.width * scale) : source.width*scale, height: mode === "fit" ? Math.min(container.height,source.height * scale) : source.height*scale, scale };
}
