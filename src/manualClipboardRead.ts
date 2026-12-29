import { MAX_CLIPBOARD_TRANSFER_BYTES } from "./clipboardTransfer.ts";

export type ManualClipboardReadResult = {
  status: "read" | "empty" | "unavailable" | "failed" | "too_large";
  text: string;
};

export async function readManualClipboardText(readText?: () => Promise<string>): Promise<ManualClipboardReadResult> {
  if (!readText) return { status: "unavailable", text: "" };
  try {
    const text = await readText();
    if (text.length > MAX_CLIPBOARD_TRANSFER_BYTES) return { status: "too_large", text: "" };
    if (new TextEncoder().encode(text).byteLength > MAX_CLIPBOARD_TRANSFER_BYTES) return { status: "too_large", text: "" };
    return text.length > 0 ? { status: "read", text } : { status: "empty", text: "" };
  } catch {
    return { status: "failed", text: "" };
  }
}
