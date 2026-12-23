// Ordered button messages and lossy motion messages can arrive across streams.
// A delayed motion must never move the pointer behind an already-applied click.
export class PointerOrder {
  private latest = 0;
  private suspended = false;

  suspend(): void {
    this.suspended = true;
  }

  accept(type: string, sequence: unknown): boolean {
    const barrier=type==="release_all"||type==="disconnect";
    if (this.suspended && type === "mouse_down") return false;
    if (!barrier&&(!type.startsWith("mouse_") || type === "mouse_wheel")) return true;
    if (barrier && sequence == null) return true;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return false;
    const pointerMotion = type === "mouse_move" || type === "mouse_relative";
    if (pointerMotion && (this.suspended || sequence <= this.latest)) return false;
    const previous = this.latest;
    this.latest = Math.max(this.latest, sequence);
    if (type === "release_all" && this.suspended && sequence > previous) this.suspended = false;
    // Reliable releases/clicks must still execute even if newer motion arrived.
    return true;
  }
}
