export function firstFrameRecoveryActions(connected:boolean,hasVideo:boolean,firstFrameTimedOut:boolean,playbackRetryError:boolean): {retryPlayback:boolean;disconnect:boolean} {
  return {
    retryPlayback:connected&&!hasVideo&&(firstFrameTimedOut||playbackRetryError),
    disconnect:connected&&!hasVideo&&firstFrameTimedOut
  };
}

export function disconnectAfterReleasingInput(onRelease:()=>void,onDisconnect:()=>void): void {
  onRelease();
  onDisconnect();
}

export class FirstFramePlaybackRetryGate {
  private generation = 0;
  private activeAttempt?: number;

  get pending(): boolean { return this.activeAttempt !== undefined; }

  begin(): number | undefined {
    if (this.pending) return undefined;
    const attempt = ++this.generation;
    this.activeAttempt = attempt;
    return attempt;
  }

  complete(attempt: number): boolean {
    if (this.activeAttempt !== attempt) return false;
    this.activeAttempt = undefined;
    return true;
  }

  cancel(): void {
    this.generation++;
    this.activeAttempt = undefined;
  }
}
