export function shouldSuggestServiceSettingsAfterClose({
  closeCode,
}: {
  closeCode: number;
}): boolean {
  return closeCode === 1001;
}
