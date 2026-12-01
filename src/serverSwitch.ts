export async function switchServerAfterAuthClear(
  stopActiveSession: () => Promise<void>,
  clearAuth: () => Promise<void>,
  saveServerAddress: () => void,
  reload: () => void,
): Promise<void> {
  await stopActiveSession();
  await clearAuth();
  saveServerAddress();
  reload();
}
