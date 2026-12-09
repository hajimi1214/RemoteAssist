export function formatDeviceLastSeen(lastSeenAt: string): string {
  try {
    if (typeof lastSeenAt !== "string" || !lastSeenAt.trim()) return "时间待更新";
    const date = new Date(lastSeenAt);
    return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN") : "时间待更新";
  } catch {
    return "时间待更新";
  }
}
