const DIRECT_HOST_POLL_BASE_MS = 2_500;
const DIRECT_HOST_POLL_MAX_MS = 30_000;

export function nextDirectHostPollDelay(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return DIRECT_HOST_POLL_BASE_MS;
  return Math.min(DIRECT_HOST_POLL_BASE_MS * 2 ** Math.floor(consecutiveFailures), DIRECT_HOST_POLL_MAX_MS);
}
