export function shouldShowServiceSetupPrompt(
  remoteDeviceCount: number,
  group: "all" | "favorites",
  query: string,
  filter: "all" | "online" | "offline" | "windows",
) {
  return remoteDeviceCount === 0 && group === "all" && !query.trim() && filter === "all";
}
