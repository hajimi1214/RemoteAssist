export async function switchServerAfterAuthClear(
  clearAuth: () => Promise<void>,
  saveServerAddress: () => void,
  reload: () => void,
): Promise<void> {
  await clearAuth();
  saveServerAddress();
  reload();
}
