import type { ServiceProfile } from "./serviceProfile";

export function canCopyServiceAddress(address: string, profile: ServiceProfile): boolean {
  return address.trim() !== "" && profile !== "unconfigured" && profile !== "invalid";
}

export async function copyServiceAddress(
  address: string,
  profile: ServiceProfile,
  clipboard: Pick<Clipboard, "writeText"> | null | undefined
): Promise<boolean> {
  if (!canCopyServiceAddress(address, profile) || !clipboard) return false;
  await clipboard.writeText(address);
  return true;
}
