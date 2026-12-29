export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_TIMEOUT_MS = 8_000;
export const NEGOTIATION_TIMEOUT_MS = 25_000;
export const POINTER_MAX_AGE_MS = 150;
export const POINTER_INTERVAL_MS = 1000 / 90;
export const RELATIVE_POINTER_INTERVAL_MS = 1000 / 90;
export const POINTER_IDLE_RECONCILIATION_MS = 100;
export const RATE_LIMITED_POINTER_INTERVAL_MS = 1000 / 60;
export const POINTER_RATE_LIMIT_RECOVERY_MS = 5_000;
export const INTERACTIVE_INPUT_POINTER_RESERVE_MS = 1_000;
export const MAX_POINTER_RATE_DURING_INTERACTION = 60;
export const MIN_POINTER_RATE_DURING_INTERACTION = 15;
export const INPUT_EVENT_RATE_BUDGET = 120;
const INTERACTIVE_EVENT_BURST_CAPACITY = INPUT_EVENT_RATE_BUDGET * 2;
const RELIABLE_INPUT_RESERVE_EVENTS_PER_SECOND = 15;

export class PointerPacingBackoff {
  private limitedUntil = -Infinity;
  private reliableInputTimes: number[] = [];
  private reliableInputHead = 0;
  private lastReliableInputAt?: number;
  private readonly backpressuredChannels = new Set<"input" | "pointer">();

  noteLimited(now: number): void {
    if (!Number.isFinite(now) || now < 0) return;
    this.limitedUntil = Math.max(this.limitedUntil, now + POINTER_RATE_LIMIT_RECOVERY_MS);
  }

  noteInteractiveInput(now: number): void {
    if (!Number.isFinite(now) || now < 0) return;
    if (this.lastReliableInputAt !== undefined && now < this.lastReliableInputAt) {
      this.reliableInputTimes = [];
      this.reliableInputHead = 0;
    }
    this.lastReliableInputAt = now;
    this.expireReliableInput(now);
    this.reliableInputTimes.push(now);
    if (this.reliableInputTimes.length - this.reliableInputHead > INTERACTIVE_EVENT_BURST_CAPACITY)
      this.reliableInputHead = this.reliableInputTimes.length - INTERACTIVE_EVENT_BURST_CAPACITY;
  }

  noteBackpressure(channel: "input" | "pointer"): void { this.backpressuredChannels.add(channel); }
  clearBackpressure(channel: "input" | "pointer"): void { this.backpressuredChannels.delete(channel); }
  isBackpressured(channel: "input" | "pointer"): boolean { return this.backpressuredChannels.has(channel); }

  interval(defaultIntervalMs: number, now: number): number {
    const validNow = Number.isFinite(now) && now >= 0;
    if (validNow) this.expireReliableInput(now);
    const rateLimited = this.backpressuredChannels.size > 0 || (validNow && now < this.limitedUntil);
    const reliableInputCount = validNow ? this.reliableInputTimes.length - this.reliableInputHead : 0;
    if (!rateLimited && reliableInputCount === 0) return defaultIntervalMs;
    const reservedPointerRate = reliableInputCount > 0
      ? Math.min(MAX_POINTER_RATE_DURING_INTERACTION, Math.max(MIN_POINTER_RATE_DURING_INTERACTION,
        INPUT_EVENT_RATE_BUDGET - reliableInputCount - RELIABLE_INPUT_RESERVE_EVENTS_PER_SECOND))
      : MAX_POINTER_RATE_DURING_INTERACTION;
    return Math.max(defaultIntervalMs, 1_000 / (rateLimited ? Math.min(reservedPointerRate, MAX_POINTER_RATE_DURING_INTERACTION) : reservedPointerRate));
  }

  reset(): void {
    this.limitedUntil = -Infinity;
    this.reliableInputTimes = [];
    this.reliableInputHead = 0;
    this.lastReliableInputAt = undefined;
    this.backpressuredChannels.clear();
  }

  private expireReliableInput(now: number): void {
    const cutoff = now - INTERACTIVE_INPUT_POINTER_RESERVE_MS;
    while (this.reliableInputHead < this.reliableInputTimes.length && this.reliableInputTimes[this.reliableInputHead]! <= cutoff)
      this.reliableInputHead++;
    if (this.reliableInputHead > 32 && this.reliableInputHead * 2 > this.reliableInputTimes.length) {
      this.reliableInputTimes = this.reliableInputTimes.slice(this.reliableInputHead);
      this.reliableInputHead = 0;
    }
  }
}

// Monotonic time and individually correlated probes support RTTs longer than
// one probe interval; a late pong must not be compared with the newest ping.
export class HeartbeatTracker {
  private sequence = 0;
  private readonly pending = new Map<number, number>();
  private acknowledgedAt: number;

  constructor(startedAt: number) { this.acknowledgedAt = validMonotonicTime(startedAt) ? startedAt : 0; }

  probe(now: number): number {
    const observedAt = validMonotonicTime(now) ? now : this.acknowledgedAt;
    for (const [id, sent] of this.pending) if (observedAt - sent >= HEARTBEAT_TIMEOUT_MS) this.pending.delete(id);
    const id = ++this.sequence;
    this.pending.set(id, observedAt);
    // This class also stays bounded if a caller sends more often than intended.
    while (this.pending.size > 8) this.pending.delete(this.pending.keys().next().value!);
    return id;
  }

  acknowledge(id: unknown, now: number): number | null {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || !validMonotonicTime(now)) return null;
    const sent = this.pending.get(id);
    if (sent == null || now < sent || now - sent >= HEARTBEAT_TIMEOUT_MS) return null;
    this.pending.delete(id);
    this.acknowledgedAt = now;
    return Math.round(now - sent);
  }

  expired(now: number): boolean { return !validMonotonicTime(now) || now - this.acknowledgedAt >= HEARTBEAT_TIMEOUT_MS; }
}

function validMonotonicTime(value: number): boolean { return Number.isFinite(value) && value >= 0; }

// Keep only the latest position while pacing or briefly backpressured. A false
// send result retries, but never replays motion older than the short age limit.
// Keys/buttons never use this queue; release barriers discard it immediately.
export class LatestPointer<T> {
  private value?: T;
  private queuedAt = 0;
  private lastSent = -Infinity;
  private scheduled?: ReturnType<typeof setTimeout>;
  private scheduleGeneration = 0;
  private closed = false;
  private paused = false;
  private readonly send: (value: T) => boolean | void;
  private intervalMs: number;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly cancel: (id: ReturnType<typeof setTimeout>) => void;
  private readonly merge?: (older: T, newer: T) => T;
  private readonly maxAgeMs: number;
  private lastObservedNow?: number;
  constructor(
    send: (value: T) => boolean | void,
    intervalMs = POINTER_INTERVAL_MS,
    now: () => number = () => performance.now(),
    schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn,ms)=>setTimeout(fn,ms),
    cancel: (id: ReturnType<typeof setTimeout>) => void = (id)=>clearTimeout(id),
    merge?: (older: T, newer: T) => T,
    maxAgeMs = POINTER_MAX_AGE_MS
  ) { this.send=send;this.intervalMs=intervalMs;this.now=now;this.schedule=schedule;this.cancel=cancel;this.merge=merge;this.maxAgeMs=maxAgeMs; }

  setIntervalMs(intervalMs: number): void {
    if (this.closed || !Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs === this.intervalMs) return;
    this.intervalMs = intervalMs;
    if (this.scheduled != null) {
      this.clearScheduled();
      this.flush();
    }
  }

  pause(): void {
    if(this.closed||this.paused)return;
    this.paused=true;
    this.clearScheduled();
  }

  resume(): void {
    if(this.closed||!this.paused)return;
    this.paused=false;
    this.flush();
  }

  push(value: T): void {
    if (this.closed) return;
    const now = this.now();
    if(!validMonotonicTime(now)){this.discard();return;}
    if(this.lastObservedNow!==undefined&&now<this.lastObservedNow){this.discard();this.lastSent=-Infinity;}
    this.lastObservedNow=now;
    if (this.merge && this.value !== undefined && now - this.queuedAt < this.maxAgeMs) this.value = this.merge(this.value, value);
    else { this.value = value; this.queuedAt = now; }
    if(this.paused)return;
    const remaining = this.intervalMs - (now - this.lastSent);
    if (remaining <= 0) this.flush();
    else if (this.scheduled == null) this.scheduleRetry(remaining);
  }

  flush(): void {
    this.clearScheduled();
    if (this.closed || this.paused || this.value === undefined) return;
    const now = this.now();
    if(!validMonotonicTime(now)){this.value=undefined;return;}
    if(this.lastObservedNow!==undefined&&now<this.lastObservedNow){this.discard();this.lastSent=-Infinity;this.lastObservedNow=now;return;}
    this.lastObservedNow=now;
    const remainingAge = this.maxAgeMs - (now - this.queuedAt);
    if (remainingAge <= 0) { this.value = undefined; return; }
    const remainingInterval = this.intervalMs - (now - this.lastSent);
    if (remainingInterval > 0) {
      this.scheduleRetry(Math.min(remainingInterval, remainingAge));
      return;
    }
    const value = this.value;
    const sent = this.send(value);
    // A failed send can close the peer and discard this queue synchronously.
    if (this.closed || this.value !== value) return;
    if (sent === false) { if(!this.paused)this.scheduleRetry(Math.min(this.intervalMs, remainingAge)); return; }
    this.value = undefined;
    this.lastSent = now;
  }

  flushWith(send: (value: T) => boolean | void): boolean {
    if (this.scheduled != null) this.cancel(this.scheduled);
    this.scheduled = undefined;
    if (this.closed) return false;
    const value = this.value;
    if (value === undefined) return true;
    const queuedAt = this.queuedAt;
    this.value = undefined;
    const now = this.now();
    if(!validMonotonicTime(now)){return false;}
    if(this.lastObservedNow!==undefined&&now<this.lastObservedNow){this.discard();this.lastSent=-Infinity;this.lastObservedNow=now;return false;}
    this.lastObservedNow=now;
    const remainingAge = this.maxAgeMs - (now - queuedAt);
    if (remainingAge <= 0) return false;
    if (send(value) === false) {
      if (!this.closed && this.value === undefined) {
        this.value = value;
        this.queuedAt = queuedAt;
        if(!this.paused)this.scheduleRetry(Math.min(this.intervalMs, remainingAge));
      }
      return false;
    }
    this.lastSent = now;
    return true;
  }

  private scheduleRetry(ms: number): void {
    const generation = ++this.scheduleGeneration;
    this.scheduled = this.schedule(() => {
      if (generation !== this.scheduleGeneration) return;
      this.scheduled = undefined;
      this.flush();
    }, ms);
  }

  discard(): void {
    this.clearScheduled();
    this.value = undefined;
  }

  close(): void { this.discard(); this.closed = true; }

  private clearScheduled(): void {
    this.scheduleGeneration++;
    if (this.scheduled != null) this.cancel(this.scheduled);
    this.scheduled = undefined;
  }
}
