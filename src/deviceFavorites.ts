export function removeDeviceFavorite(ids: readonly string[], deviceId: string): string[] {
  return ids.filter(id => id !== deviceId);
}
