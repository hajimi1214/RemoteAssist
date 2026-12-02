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

export async function stopNativeSessionsForServerSwitch(
  clearInputAuthorization: (() => Promise<void>) | null,
  stopDirectHost: () => Promise<void>,
  stopCodeAssistHost: () => Promise<void>,
): Promise<void> {
  if (clearInputAuthorization) {
    try {
      await clearInputAuthorization();
    } catch {
      throw new Error("native_capture_clear_failed");
    }
  }

  await stopDirectHost();
  await stopCodeAssistHost();
}
