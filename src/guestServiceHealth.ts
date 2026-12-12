import { normalizeServerAddress } from "./mobileInput.ts";
import { classifyServiceAddress } from "./serviceProfile.ts";
import { serviceHealthCheckMessage } from "./serviceHealthCheckMessage.ts";

export type GuestServiceHealthResult =
  | { kind: "healthy"; address: string; elapsedMs: number }
  | { kind: "error"; address: string; message: string }
  | { kind: "stale" };

const unavailableMessage = "未配置有效的服务地址。请先设置一个有效的 RemoteAssist 服务地址。";

function currentAddress(getCurrentAddress: () => string | null): string | null {
  try {
    const address = getCurrentAddress();
    return address ? normalizeServerAddress(address) : null;
  } catch {
    return null;
  }
}

export async function checkGuestServiceHealth(
  address: string | null,
  getCurrentAddress: () => string | null,
  check: (url: string, signal: AbortSignal) => Promise<number>,
  signal: AbortSignal,
): Promise<GuestServiceHealthResult> {
  if (signal.aborted) return { kind: "stale" };

  let url: string;
  let profile: ReturnType<typeof classifyServiceAddress>;
  try {
    if (!address?.trim()) return { kind: "error", address: "", message: unavailableMessage };
    url = normalizeServerAddress(address);
    profile = classifyServiceAddress(url);
  } catch {
    return { kind: "error", address: "", message: unavailableMessage };
  }
  if (profile === "unconfigured" || profile === "invalid") {
    return { kind: "error", address: "", message: unavailableMessage };
  }

  if (currentAddress(getCurrentAddress) !== url) return { kind: "stale" };

  try {
    const elapsedMs = await check(url, signal);
    if (signal.aborted || currentAddress(getCurrentAddress) !== url) return { kind: "stale" };
    return { kind: "healthy", address: url, elapsedMs: Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0 };
  } catch (error: unknown) {
    if (signal.aborted || currentAddress(getCurrentAddress) !== url) return { kind: "stale" };
    return { kind: "error", address: url, message: serviceHealthCheckMessage(error) };
  }
}
