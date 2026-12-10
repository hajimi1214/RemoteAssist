import { SignalingHttpError } from "./signaling.ts";

export function bootstrapRetryDelay(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 0) return null;
  return attempt >= 5 ? 30_000 : 1_000 * 2 ** attempt;
}

export function isRetryableBootstrapFailure(error: unknown): boolean {
  if (error instanceof SignalingHttpError) {
    return error.status >= 500;
  }
  return error instanceof TypeError ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}
