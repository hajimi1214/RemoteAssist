export function canOfferDeviceReauthentication({
  closeCode,
  httpStatus,
  oneTimeCodeSession,
}: {
  closeCode?: number;
  httpStatus?: number;
  oneTimeCodeSession: boolean;
}): boolean {
  return !oneTimeCodeSession && (closeCode === 1008 || httpStatus === 401);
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


export function canOfferOneTimeCodeReauthentication({ httpStatus }: { httpStatus?: number }): boolean {
  return httpStatus === 401;
}
