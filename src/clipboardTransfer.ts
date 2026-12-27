export const MAX_CLIPBOARD_TRANSFER_BYTES = 4_096;
export const MAX_CLIPBOARD_TRANSFER_REQUEST_ID = 2_147_483_647;
export const MAX_CLIPBOARD_TRANSFER_MESSAGE_BYTES = MAX_CLIPBOARD_TRANSFER_BYTES * 6 + 512;
export const CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS = 15_000;

export interface ClipboardTextProposal {
  requestId: number;
  text: string;
}

export type ClipboardTextDecision = "copied" | "declined" | "copy_failed" | "superseded" | "expired";
export type ClipboardTextRequester = "host" | "controller";

const utf8 = new TextEncoder();
const decodedUtf8 = new TextDecoder("utf-8", { fatal: true });

export function validClipboardTransferText(text: unknown): text is string {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_CLIPBOARD_TRANSFER_BYTES || text.includes("\0")) return false;
  const encoded = utf8.encode(text);
  return encoded.byteLength <= MAX_CLIPBOARD_TRANSFER_BYTES && decodedUtf8.decode(encoded) === text;
}
