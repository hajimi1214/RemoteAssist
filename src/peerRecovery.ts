export const PEER_RECOVERY_WINDOW_MS = 5_000;

export class PeerRecoveryWindow {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly onExpired: () => void;
  private readonly schedule: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  private readonly cancel: (timer: ReturnType<typeof setTimeout>) => void;

  constructor(
    onExpired: () => void,
    schedule: (callback: () => void, delay: number) => ReturnType<typeof setTimeout> = setTimeout,
    cancel: (timer: ReturnType<typeof setTimeout>) => void = clearTimeout
  ) {
    this.onExpired = onExpired;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  get recovering(): boolean { return this.timer !== undefined; }

  disconnected(): boolean {
    if (this.timer !== undefined) return false;
    this.timer = this.schedule(() => {
      this.timer = undefined;
      this.onExpired();
    }, PEER_RECOVERY_WINDOW_MS);
    return true;
  }

  connected(): boolean {
    if (this.timer === undefined) return false;
    this.cancel(this.timer);
    this.timer = undefined;
    return true;
  }

  close(): void {
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
  }
}
