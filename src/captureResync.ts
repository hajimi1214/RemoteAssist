const maximumResyncAttempts = 3;

export class CaptureResyncBudget {
  private attempts = 0;

  consumeAttempt(): boolean {
    if (this.attempts >= maximumResyncAttempts) return false;
    this.attempts += 1;
    return true;
  }

  reset(): void {
    this.attempts = 0;
  }
}
