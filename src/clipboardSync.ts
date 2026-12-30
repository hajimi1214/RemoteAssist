import { validClipboardTransferText } from "./clipboardTransfer.ts";

export const CLIPBOARD_SYNC_INTERVAL_MS = 1_200;

export type ClipboardSyncStatus =
  | "idle"
  | "reading"
  | "synced"
  | "empty"
  | "unavailable"
  | "too_large"
  | "waiting";

export type ClipboardSyncPollerOptions = {
  read: () => Promise<string>;
  send: (text: string) => number | undefined;
  intervalMs?: number;
  onStatus?: (status: ClipboardSyncStatus) => void;
};

export class ClipboardSyncPoller {
  private readonly read: () => Promise<string>;
  private readonly send: (text: string) => number | undefined;
  private readonly intervalMs: number;
  private readonly onStatus?: (status: ClipboardSyncStatus) => void;
  private active = false;
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private lastObservedText?: string;

  constructor(options: ClipboardSyncPollerOptions) {
    this.read = options.read;
    this.send = options.send;
    this.intervalMs = Number.isFinite(options.intervalMs) && (options.intervalMs ?? 0) >= 250
      ? Math.round(options.intervalMs as number)
      : CLIPBOARD_SYNC_INTERVAL_MS;
    this.onStatus = options.onStatus;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.emit("reading");
    this.timer = setInterval(() => { void this.pollNow(); }, this.intervalMs);
    void this.pollNow();
  }

  stop(): void {
    this.active = false;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.emit("idle");
  }

  ignoreText(text: string): void {
    if (typeof text === "string") this.lastObservedText = text;
  }

  pollNow(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const task = this.pollOnce();
    const tracked = task.finally(() => {
      if (this.inFlight === tracked) this.inFlight = undefined;
    });
    this.inFlight = tracked;
    return tracked;
  }

  private async pollOnce(): Promise<void> {
    let text: string;
    try {
      text = await this.read();
    } catch {
      if (this.active) this.emit("unavailable");
      return;
    }
    if (!this.active) return;
    if (text === this.lastObservedText) return;
    if (text.length === 0) {
      this.lastObservedText = text;
      this.emit("empty");
      return;
    }
    if (!validClipboardTransferText(text)) {
      this.lastObservedText = text;
      this.emit("too_large");
      return;
    }
    if (this.send(text) === undefined) {
      this.emit("waiting");
      return;
    }
    this.lastObservedText = text;
    this.emit("synced");
  }

  private emit(status: ClipboardSyncStatus): void {
    this.onStatus?.(status);
  }
}
