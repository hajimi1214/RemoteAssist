export async function renewExpiredAssistCode({
  codeExpired,
  codeConsumed,
  stop,
  start,
}: {
  codeExpired: boolean;
  codeConsumed: boolean;
  stop: () => Promise<void>;
  start: () => Promise<void>;
}): Promise<boolean> {
  if (!codeExpired || codeConsumed) return false;
  await stop();
  await start();
  return true;
}
