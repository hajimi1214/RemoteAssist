import type { SignalingClient } from "./signaling.ts";

export interface BoundServiceVersion {
  serviceAddress: string;
  userId: string;
  version: string | null;
}

export async function loadBoundServiceVersion(
  signaling: Pick<SignalingClient, "serviceVersion">,
  accessToken: string,
  serviceAddress: string,
  userId: string,
  isCurrent: () => boolean,
): Promise<BoundServiceVersion | null> {
  const version = await signaling.serviceVersion(accessToken);
  if (!isCurrent()) return null;
  return { serviceAddress, userId, version };
}

export function selectBoundServiceVersion(
  result: BoundServiceVersion | null,
  serviceAddress: string,
  userId: string | null | undefined,
): string | null {
  if (!result || !userId || result.serviceAddress !== serviceAddress || result.userId !== userId) return null;
  return result.version;
}
