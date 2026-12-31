export class RemoteDisplayLabelRegistry {
  private readonly labels = new Map<string, string>();
  private nextLabelNumber = 1;

  labelFor(slotId: string): string {
    const existingLabel = this.labels.get(slotId);
    if (existingLabel) return existingLabel;
    const label = `副屏 ${this.nextLabelNumber}`;
    this.nextLabelNumber += 1;
    this.labels.set(slotId, label);
    return label;
  }
}
