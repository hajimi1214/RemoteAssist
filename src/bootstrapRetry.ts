import { SignalingHttpError } from "./signaling.ts";

export const BOOTSTRAP_DEVICE_IDENTITY_ERROR = "无法保存这台设备的稳定身份，设备尚未注册。请检查应用存储权限后重试。";

export function clearBootstrapDeviceIdentityError(currentError: string): string {
  return currentError === BOOTSTRAP_DEVICE_IDENTITY_ERROR ? "" : currentError;
}

export function bootstrapRetryDelay(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 0) return null;
  return attempt >= 5 ? 30_000 : 1_000 * 2 ** attempt;
}

export function isRetryableBootstrapFailure(error: unknown): boolean {
  if (error instanceof SignalingHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return error instanceof TypeError ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}
