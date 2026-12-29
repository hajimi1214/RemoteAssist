type FrameScheduler = (callback: () => void) => number;
type PointerMoveLike = { clientX: number; clientY: number; button: number; sessionKey?: string };

function sameFrameValue<T>(first: T, second: T): boolean {
  if (Object.is(first, second)) return true;
  if (!first || !second || typeof first !== "object" || typeof second !== "object") return false;
  const left = first as Partial<PointerMoveLike>;
  const right = second as Partial<PointerMoveLike>;
  return typeof left.clientX === "number" && typeof left.clientY === "number" && typeof left.button === "number" &&
    typeof right.clientX === "number" && typeof right.clientY === "number" && typeof right.button === "number" &&
    left.clientX === right.clientX && left.clientY === right.clientY && left.button === right.button &&
    left.sessionKey === right.sessionKey;
}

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
  private lastSent?: T;
  private hasLastSent = false;

  constructor(
    private readonly send: (value: T) => void,
    private readonly schedule: FrameScheduler = schedulePointerFrame,
    private readonly cancel: (frameId: number) => void = cancelPointerFrame
  ) {}

  push(value: T): void {
    if (this.closed) return;
    if ((this.hasLastSent && sameFrameValue(this.lastSent as T, value)) ||
      (this.pending !== undefined && sameFrameValue(this.pending.value, value))) return;
    if (this.frameId === undefined && this.pending === undefined) {
      this.send(value);
      this.lastSent = value;
      this.hasLastSent = true;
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
    this.lastSent = undefined;
    this.hasLastSent = false;
  }

  close(): void {
    this.discard();
    this.closed = true;
  }

  private deliver(): void {
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      this.send(pending.value);
      this.lastSent = pending.value;
      this.hasLastSent = true;
    }
  }

  private cancelScheduledFrame(): void {
    this.generation++;
    if (this.frameId === undefined) return;
    this.cancel(this.frameId);
    this.frameId = undefined;
  }
}
