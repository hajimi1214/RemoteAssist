type HealthResult = { address: string; ok: boolean; message: string; checkedAt: number } | null;

export const SERVICE_HEALTH_RESULT_TTL_MS = 30_000;

export function isServiceHealthCheckFresh(
  result: { address: string; checkedAt: number } | null,
  currentAddress: string,
  now = Date.now(),
): boolean {
  if (!result || result.address !== currentAddress || !Number.isFinite(result.checkedAt) || !Number.isFinite(now)) return false;
  const age = now - result.checkedAt;
  return age >= 0 && age <= SERVICE_HEALTH_RESULT_TTL_MS;
}

export function claimServiceHealthAutoCheck(
  checkedAddresses: Set<string>,
  address: string,
  result: { address: string; checkedAt: number } | null,
  inFlight: boolean,
  now = Date.now(),
): boolean {
  if (inFlight || isServiceHealthCheckFresh(result, address, now)) return false;
  checkedAddresses.delete(address);
  checkedAddresses.add(address);
  return true;
}

export function serviceHealthCheckStatus({
  userPresent,
  serviceStatus,
  currentAddress,
  healthResult,
  now = Date.now(),
}: {
  userPresent: boolean;
  serviceStatus: string;
  currentAddress: string;
  healthResult: HealthResult;
  now?: number;
}): { label: string; online: boolean; healthResult: Exclude<HealthResult, null> | null } {
  const matchingResult = healthResult?.address === currentAddress ? healthResult : null;
  const currentResult = isServiceHealthCheckFresh(matchingResult, currentAddress, now) ? matchingResult : null;
  if (!userPresent) {
    if (matchingResult && !currentResult) {
      return {
        label: "上次健康检查已过期或时间异常，请重新检查。",
        online: false,
        healthResult: null,
      };
    }
    return {
      label: currentResult ? currentResult.ok ? "信令服务在线" : "服务健康检查未通过" : "登录后检查连接状态",
      online: currentResult?.ok === true,
      healthResult: currentResult,
    };
  }

  return {
    label: serviceStatus === "Connected" ? "信令服务在线" : serviceStatus === "Connecting" ? "正在连接信令服务…" : "信令服务暂时无法连接",
    online: serviceStatus === "Connected",
    healthResult: currentResult,
  };
}
