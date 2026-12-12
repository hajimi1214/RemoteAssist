export class DeviceRefreshGate {
  private owner: string | null = null;
  private activeRequest: number | null = null;
  private nextRequest = 0;

  begin(owner: string): number | null {
    if (this.owner !== owner) {
      this.owner = owner;
      this.activeRequest = null;
    }
    if (this.activeRequest !== null) return null;
    this.activeRequest = ++this.nextRequest;
    return this.activeRequest;
  }

  finish(owner: string, request: number): boolean {
    if (this.owner !== owner || this.activeRequest !== request) return false;
    this.activeRequest = null;
    return true;
  }

  isRefreshing(owner: string): boolean {
    return this.owner === owner && this.activeRequest !== null;
  }
}
