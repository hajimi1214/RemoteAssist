import { classifyDirectControlClient } from "./deviceActivation.ts";
import type { PresenceDevice } from "./devicePresence.ts";
import type { Device } from "./signaling.ts";

export function deviceAvailabilityHint(item: PresenceDevice, currentDevice: Device | null): string {
  if (item.current || item.id === currentDevice?.id) return "保持登录，即可从其他设备连接这台电脑。";
  if (item.osName === "Android" || item.osName === "Web Controller") {
    return "Android 和浏览器控制端只能发起连接，不能作为被控电脑；请选择在线 Windows 电脑。";
  }
  if (item.osName !== "Windows") return "使用此设备连接同账号的在线电脑。";

  const compatibility = classifyDirectControlClient(item);
  if (compatibility === "outdated") return "请将电脑客户端升级到 0.10 或更新版本。";
  if (compatibility === "unknown") return "无法确认客户端版本，请刷新设备信息或更新电脑客户端。";
  if (item.presenceUnknown) return "当前无法确认设备状态，请检查信令服务后刷新设备。";
  if (!item.online) return "请在被控电脑打开 RemoteAssist，登录同一服务和账号，恢复远程访问后刷新设备。";
  return "";
}
