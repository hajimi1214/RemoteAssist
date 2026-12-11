export function shouldShowServiceSetupPrompt(
  deviceCount: number,
  group: "all" | "favorites",
  query: string,
  filter: "all" | "online" | "offline" | "windows",
) {
  return deviceCount === 0 && group === "all" && !query.trim() && filter === "all";
}
