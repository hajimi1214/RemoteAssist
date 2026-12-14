import { remainingAssistCodeSeconds, shouldRevealAssistCode } from "./assistCodeExpiry.ts";
import { classifyServiceAddress, type ServiceProfile } from "./serviceProfile.ts";

export function formatAssistInvite({
  serviceAddress,
  serviceProfile,
  code,
  expiresAt,
  consumed,
  nowMs = Date.now(),
}: {
  serviceAddress: string;
  serviceProfile: ServiceProfile;
  code: string;
  expiresAt: string;
  consumed: boolean;
  nowMs?: number;
}): string | null {
  const classifiedProfile = classifyServiceAddress(serviceAddress);
  if (
    classifiedProfile === "unconfigured" ||
    classifiedProfile === "invalid" ||
    classifiedProfile !== serviceProfile ||
    !/^\d{8}$/.test(code) ||
    !shouldRevealAssistCode(consumed, remainingAssistCodeSeconds(expiresAt, nowMs))
  ) return null;

  let serviceOrigin: string;
  try {
    serviceOrigin = new URL(serviceAddress).origin;
  } catch {
    return null;
  }

  const remainingSeconds = remainingAssistCodeSeconds(expiresAt, nowMs);
  if (remainingSeconds === null || remainingSeconds === 0) return null;
  const hours = Math.floor(remainingSeconds / 3600);
  const minutes = Math.floor((remainingSeconds % 3600) / 60);
  const seconds = remainingSeconds % 60;
  const remainingLabel = hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  const expiryLabel = new Date(Date.parse(expiresAt)).toISOString();

  return [
    "RemoteAssist 远程协助邀请",
    `服务地址：${serviceOrigin}`,
    `一次性操控码：${code}`,
    `复制时剩余有效时间：${remainingLabel}`,
    `到期时间（UTC）：${expiryLabel}`,
    "",
    "请在客户端打开“远程协助”→“我来协助别人”，核对服务地址后手动输入此码并点击“连接电脑”。不会自动连接；请只交给你信任的人。",
  ].join("\n");
}
