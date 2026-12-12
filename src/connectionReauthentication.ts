export function canOfferDeviceReauthentication({
  closeCode,
  oneTimeCodeSession,
}: {
  closeCode: number;
  oneTimeCodeSession: boolean;
}): boolean {
  return closeCode === 1008 && !oneTimeCodeSession;
}

export async function reauthenticateDeviceConnection(
  clearPersistedAuth: () => Promise<void>,
  openLogin: () => void,
): Promise<boolean> {
  try {
    await clearPersistedAuth();
  } catch {
    return false;
  }
  openLogin();
  return true;
}
