type FrameScheduler = (callback: () => void) => number;

function schedulePointerFrame(callback: () => void): number {
  if (typeof globalThis.requestAnimationFrame === "function") return globalThis.requestAnimationFrame(callback);
  queueMicrotask(callback);
  return Number.NaN;
}

function cancelPointerFrame(frameId: number): void {
  if (Number.isSafeInteger(frameId) && typeof globalThis.cancelAnimationFrame === "function")
    globalThis.cancelAnimationFrame(frameId);
}

export class LatestFrame<T> {
  private pending: { value: T } | undefined;
  private frameId: number | undefined;
  private generation = 0;
  private closed = false;

  constructor(
    private readonly send: (value: T) => void,
    private readonly schedule: FrameScheduler = schedulePointerFrame,
    private readonly cancel: (frameId: number) => void = cancelPointerFrame
  ) {}

  push(value: T): void {
    if (this.closed) return;
    if (this.frameId === undefined && this.pending === undefined) {
      this.send(value);
      this.scheduleFrame();
      return;
    }
    this.pending = { value };
    if (this.frameId !== undefined) return;
    this.scheduleFrame();
  }

  private scheduleFrame(): void {
    const generation = ++this.generation;
    this.frameId = this.schedule(() => {
      if (this.closed || generation !== this.generation) return;
      this.frameId = undefined;
      const hadPending = this.pending !== undefined;
      this.deliver();
      if (hadPending && !this.closed && this.frameId === undefined) this.scheduleFrame();
    });
  }

  flush(): void {
    if (this.closed) return;
    this.cancelScheduledFrame();
    this.deliver();
  }

  discard(): void {
    this.cancelScheduledFrame();
    this.pending = undefined;
  }

  close(): void {
    this.discard();
    this.closed = true;
  }

  private deliver(): void {
    const pending = this.pending;
    this.pending = undefined;
    if (pending) this.send(pending.value);
  }

  private cancelScheduledFrame(): void {
    this.generation++;
    if (this.frameId === undefined) return;
    this.cancel(this.frameId);
    this.frameId = undefined;
  }
}
