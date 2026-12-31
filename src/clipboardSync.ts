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

export function clipboardTextSupportAfterConnection(supported: boolean, status: string): boolean {
  return status === "recovering" || status === "connected" ? supported : false;
}

export function shouldRunClipboardSync(enabled: boolean, supported: boolean, visible: boolean, focused: boolean): boolean {
  return enabled && supported && visible && focused;
}

export function shouldResetClipboardConsent(previousSessionKey: string | undefined, currentSessionKey: string | undefined): boolean {
  return previousSessionKey !== currentSessionKey;
}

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
  private generation = 0;
  private inFlight?: { generation: number; promise: Promise<void> };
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
    this.generation++;
    this.emit("reading");
    this.timer = setInterval(() => { void this.pollNow(); }, this.intervalMs);
    void this.pollNow();
  }

  stop(): void {
    this.active = false;
    this.generation++;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.inFlight = undefined;
    this.emit("idle");
  }

  getLastObservedText(): string | undefined {
    return this.lastObservedText;
  }

  ignoreText(text: string): void {
    if (typeof text === "string") this.lastObservedText = text;
  }

  pollNow(): Promise<void> {
    if (!this.active) return Promise.resolve();
    const generation = this.generation;
    if (this.inFlight?.generation === generation) return this.inFlight.promise;
    const task = this.pollOnce(generation);
    const tracked = task.finally(() => {
      if (this.inFlight?.promise === tracked) this.inFlight = undefined;
    });
    this.inFlight = { generation, promise: tracked };
    return tracked;
  }

  private async pollOnce(generation: number): Promise<void> {
    let text: string;
    try {
      text = await this.read();
    } catch {
      if (this.active && generation === this.generation) this.emit("unavailable");
      return;
    }
    if (!this.active || generation !== this.generation) return;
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
      if (!this.active || generation !== this.generation) return;
      this.emit("waiting");
      return;
    }
    if (!this.active || generation !== this.generation) return;
    this.lastObservedText = text;
    this.emit("synced");
  }

  private emit(status: ClipboardSyncStatus): void {
    this.onStatus?.(status);
  }
}
