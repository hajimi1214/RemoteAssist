export function normalizeAssistCodePaste(text: string): string | null {
  if (!/^[0-9 -]+$/.test(text)) return null;
  const code = text.replace(/[ -]/g, "");
  return /^[0-9]{8}$/.test(code) ? code : null;
}
