export function shouldSuggestServiceSettingsAfterClose({
  closeCode,
}: {
  closeCode: number;
}): boolean {
  return closeCode === 1001;
}

export function shouldSuggestServiceSettingsAfterResumeFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === "direct_host_resume_timeout" || error.message === "direct_host_resume_attempt_timeout";
}
