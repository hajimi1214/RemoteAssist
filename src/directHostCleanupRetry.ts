export type ClearDirectCapture = (requestId: string) => Promise<void>;

type PendingCleanup = {
  clear: ClearDirectCapture;
  retry?: Promise<void>;
};

/** Keeps request-scoped native cleanup retryable across Direct Host effect lifetimes. */
export class DirectHostCleanupRetryRegistry {
  private readonly pending = new Map<string, PendingCleanup>();
  private snapshot: readonly string[] = Object.freeze([]);

  getSnapshot = (): readonly string[] => this.snapshot;

  hasPending = (): boolean => this.snapshot.length > 0;

  register(requestId: string, clear: ClearDirectCapture, inFlight?: Promise<void>): void {
    if (!requestId || this.pending.has(requestId)) return;
    const cleanup: PendingCleanup = { clear };
    this.pending.set(requestId, cleanup);
    this.publish();
    if (inFlight) this.track(requestId, cleanup, inFlight);
  }

  retry(requestId: string): Promise<void> {
    const cleanup = this.pending.get(requestId);
    if (!cleanup) return Promise.resolve();
    if (cleanup.retry) return cleanup.retry;

    let retry: Promise<void>;
    retry = Promise.resolve()
      .then(() => cleanup.clear(requestId))
      .then(() => {
        if (this.pending.get(requestId) !== cleanup) return;
        this.pending.delete(requestId);
        this.publish();
      })
      .finally(() => {
        if (this.pending.get(requestId) === cleanup && cleanup.retry === retry) {
          cleanup.retry = undefined;
        }
      });
    cleanup.retry = retry;
    return retry;
  }

  async retryAll(): Promise<void> {
    const requestIds = [...this.snapshot];
    await Promise.all(requestIds.map(requestId => this.retry(requestId)));
  }

  private track(requestId: string, cleanup: PendingCleanup, inFlight: Promise<void>): void {
    cleanup.retry = inFlight;
    void inFlight.then(
      () => {
        if (this.pending.get(requestId) !== cleanup) return;
        this.pending.delete(requestId);
        this.publish();
      },
      () => {
        if (this.pending.get(requestId) === cleanup && cleanup.retry === inFlight) {
          cleanup.retry = undefined;
        }
      },
    );
  }

  private publish(): void {
    this.snapshot = Object.freeze([...this.pending.keys()]);
  }
}

export const directHostCleanupRetries = new DirectHostCleanupRetryRegistry();
