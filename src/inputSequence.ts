// Ordered button messages and lossy motion messages can arrive across streams.
// A delayed motion must never move the pointer behind an already-applied click.
export class PointerOrder {
  private latest = 0;
  private suspended = false;

  suspend(): void {
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
  }

  canAccept(type: string, sequence: unknown): boolean {
    const barrier=type==="release_all"||type==="disconnect";
    if (this.suspended && type === "mouse_down") return false;
    if (!barrier&&(!type.startsWith("mouse_") || type === "mouse_wheel")) return true;
    if (barrier && sequence == null) return true;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return false;
    const pointerMotion = type === "mouse_move" || type === "mouse_relative";
    return !pointerMotion || (!this.suspended && sequence > this.latest);
  }

  accept(type: string, sequence: unknown): boolean {
    if (!this.canAccept(type, sequence)) return false;
    const barrier=type==="release_all"||type==="disconnect";
    if (!barrier&&(!type.startsWith("mouse_") || type === "mouse_wheel")) return true;
    if (barrier && sequence == null) return true;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return false;
    const previous = this.latest;
    this.latest = Math.max(this.latest, sequence);
    if (type === "release_all" && this.suspended && sequence > previous) this.suspended = false;
    // Reliable releases/clicks must still execute even if newer motion arrived.
    return true;
  }
}
