export type ManualClipboardReadResult = {
  status: "read" | "empty" | "unavailable" | "failed";
  text: string;
};

export async function readManualClipboardText(readText?: () => Promise<string>): Promise<ManualClipboardReadResult> {
  if (!readText) return { status: "unavailable", text: "" };
  try {
    const text = await readText();
    return text.length > 0 ? { status: "read", text } : { status: "empty", text: "" };
  } catch {
    return { status: "failed", text: "" };
  }
}
