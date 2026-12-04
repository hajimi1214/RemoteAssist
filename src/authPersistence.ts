export async function commitAfterPersistence(
  persist: () => Promise<void>,
  commit: () => void
): Promise<void> {
  await persist();
  commit();
}
