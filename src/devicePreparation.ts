export type DevicePreparationState = "preparing" | "failed";

export function selectDevicePreparationState(signedIn: boolean, deviceReady: boolean, serviceStatus: string): DevicePreparationState | null {
  if (!signedIn || deviceReady) return null;
  return serviceStatus === "Disconnected" ? "failed" : "preparing";
}

export function updateDevicePreparationError(current: string, next: string | null): string {
  if (next === null) return "";
  const message = next.trim();
  return message || current;
}

export function devicePreparationMessage(state: DevicePreparationState, previousError: string): string {
  const detail = previousError.trim();
  if (state === "preparing") {
    return detail
      ? `上次准备失败：${detail} 正在自动重试。`
      : "正在确认登录身份并注册这台设备，完成后即可查看设备和使用远程协助。";
  }
  return detail
    ? `设备准备未能完成：${detail}`
    : "设备准备未能完成，暂时无法开始远程连接。可重试准备，或检查连接服务。";
}
