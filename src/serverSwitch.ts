export async function switchServerAfterAuthClear(
  verifyAddressWritable: () => void,
  stopActiveSession: () => Promise<void>,
  clearAuth: () => Promise<void>,
  saveServerAddress: () => void,
  reload: () => void,
  verifyAuthCleared: () => void = () => {},
  verifyAuthBeforeClear: () => void = () => {},
): Promise<void> {
  try {
    verifyAddressWritable();
  } catch (error) {
    if (error instanceof Error && error.message === "server_address_storage_probe_cleanup_failed") throw error;
    throw new Error("server_address_storage_unavailable");
  }
  await stopActiveSession();
  verifyAuthBeforeClear();
  await clearAuth();
  verifyAuthCleared();
  try {
    saveServerAddress();
  } catch {
    throw new Error("server_address_save_after_auth_clear_failed");
  }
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
