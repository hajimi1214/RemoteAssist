import { readServiceAddress, serviceProfileLabel, type ServiceProfile } from "./serviceProfile.ts";

export function getAuthServiceTarget(signaling: { serviceURL(): string }): {
  profile: ServiceProfile;
  label: string;
  origin: string | null;
} {
  const { address, profile } = readServiceAddress(signaling);
  if (profile !== "local" && profile !== "lan" && profile !== "self-hosted") {
    return { profile, label: serviceProfileLabel(profile), origin: null };
  }

  try {
    return { profile, label: serviceProfileLabel(profile), origin: new URL(address).origin };
  } catch {
    // Fail closed if address classification and URL parsing ever disagree.
    return { profile: "invalid", label: serviceProfileLabel("invalid"), origin: null };
  }
}
