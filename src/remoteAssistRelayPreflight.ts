import type { SignalingClient } from "./signaling.ts";
import {
  testTurnRelay,
  TURN_RELAY_CHECK_TIMEOUT_MS,
  type TurnRelayCheckResult,
} from "./turnRelayCheck.ts";

export type RemoteAssistRelayPreflightStatus = TurnRelayCheckResult["status"] | "configuration_failed";

export type RemoteAssistRelayPreflightResult = {
  status: RemoteAssistRelayPreflightStatus;
  relayProtocol?: TurnRelayCheckResult["relayProtocol"];
};

export type RemoteAssistRelayCheck = typeof testTurnRelay;

export async function runRemoteAssistRelayPreflight({
  signaling,
  accessToken,
  signal,
  checkRelay = testTurnRelay,
}: {
  signaling: Pick<SignalingClient, "iceServers">;
  accessToken: string;
  signal: AbortSignal;
  checkRelay?: RemoteAssistRelayCheck;
}): Promise<RemoteAssistRelayPreflightResult> {
  if (signal.aborted) return { status: "cancelled" };

  try {
    const iceServers = await signaling.iceServers(accessToken, signal);
    if (signal.aborted) return { status: "cancelled" };
    const result = await checkRelay(iceServers, { signal, timeoutMs: TURN_RELAY_CHECK_TIMEOUT_MS });
    return signal.aborted ? { status: "cancelled" } : result;
  } catch {
    return { status: signal.aborted ? "cancelled" : "configuration_failed" };
  }
}

export function remoteAssistRelayPreflightMessage(result: RemoteAssistRelayPreflightResult): string {
  switch (result.status) {
    case "passed":
      return "本机 TURN 中继检查通过。结果仅代表这台设备本次测试，不代表另一台设备或公网已验证。";
    case "turn_not_configured":
      return "当前服务未配置 TURN 中继。";
    case "allocation_failed":
      return "无法申请到 TURN 中继资源，请检查服务端配置或防火墙。";
    case "relay_connectivity_failed":
      return "本机 TURN 中继连通性检查未通过，请检查当前网络或服务配置。";
    case "timeout":
      return "TURN 中继测试超时，可稍后重试。";
    case "unsupported":
      return "当前设备不支持本机 TURN 检查。";
    case "configuration_failed":
      return "无法读取当前服务的 ICE 配置，请检查登录状态和服务连接。";
    case "cancelled":
      return "已取消 TURN 测试。";
  }
}
