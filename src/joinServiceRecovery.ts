export function shouldSuggestJoinServiceSettings({
  joinCode,
  hasSession,
  closeCode,
}: {
  joinCode?: string;
  hasSession: boolean;
  closeCode: number;
}): boolean {
  return !!joinCode && !hasSession && closeCode === 1001;
}
