export class DeviceRefreshEpochs {
  private nextEpoch = 0;
  private appliedEpoch = 0;

  beginRequest(): number {
    this.nextEpoch += 1;
    return this.nextEpoch;
  }

  invalidatePendingRequests(): void {
    this.nextEpoch += 1;
    this.appliedEpoch = this.nextEpoch;
  }

  applyResult(epoch: number, apply: () => void): boolean {
    if (epoch <= this.appliedEpoch) return false;
    this.appliedEpoch = epoch;
    apply();
    return true;
  }
}
