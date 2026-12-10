type HealthResult = { address: string; ok: boolean; message: string } | null;

export function serviceHealthCheckStatus({
  userPresent,
  serviceStatus,
  currentAddress,
  healthResult,
}: {
  userPresent: boolean;
  serviceStatus: string;
  currentAddress: string;
  healthResult: HealthResult;
}): { label: string; online: boolean; healthResult: Exclude<HealthResult, null> | null } {
  const currentResult = healthResult?.address === currentAddress ? healthResult : null;
  if (!userPresent) {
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
