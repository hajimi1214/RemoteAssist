type StringStorage = Pick<Storage, "setItem" | "removeItem">;

export function verifyServerAddressWritable(storage: StringStorage, key: string, value: string): void {
  let probeKey: string;
  try {
    probeKey = `${key}.write-probe.${crypto.randomUUID()}`;
  } catch {
    throw new Error("server_address_storage_unavailable");
  }

  try {
    storage.setItem(probeKey, value);
  } catch {
    try {
      storage.removeItem(probeKey);
    } catch {
      throw new Error("server_address_storage_probe_cleanup_failed");
    }
    throw new Error("server_address_storage_unavailable");
  }

  try {
    storage.removeItem(probeKey);
  } catch {
    throw new Error("server_address_storage_probe_cleanup_failed");
  }
}
