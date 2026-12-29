export type RemoteAudioStream = Pick<MediaStream, "getAudioTracks">;

export type RemoteAudioElement = Pick<HTMLAudioElement, "muted" | "srcObject" | "play" | "pause"> & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export class RemoteAudioPlaybackAttemptGate {
  private generation = 0;

  begin(): number {
    return ++this.generation;
  }

  invalidate(): void {
    this.generation++;
  }

  isCurrent(attempt: number): boolean {
    return Number.isSafeInteger(attempt) && attempt === this.generation;
  }
}

export class RemoteAudioPlayback {
  private stream: RemoteAudioStream | null = null;
  private generation = 0;
  private outputGeneration = 0;

  constructor(private readonly element: RemoteAudioElement) {
    this.element.muted = true;
  }

  attach(stream: RemoteAudioStream | null): void {
    if (this.stream === stream) return;
    this.generation++;
    this.outputGeneration++;
    this.stream = stream;
    this.element.pause();
    this.element.muted = true;
    this.element.srcObject = stream as MediaProvider | null;
  }

  hasLiveAudioTrack(): boolean {
    return this.stream?.getAudioTracks().some(track => track.readyState === "live") ?? false;
  }

  async setOutputDevice(sinkId: string): Promise<boolean> {
    const stream = this.stream;
    if (!sinkId || !stream || typeof this.element.setSinkId !== "function") return false;
    const generation = ++this.outputGeneration;
    try {
      await this.element.setSinkId(sinkId);
      return generation === this.outputGeneration && stream === this.stream;
    } catch {
      return false;
    }
  }

  async enableFromUserAction(): Promise<boolean> {
    const stream = this.stream;
    const generation = this.generation;
    if (!stream || !stream.getAudioTracks().some(track => track.readyState === "live")) return false;

    this.element.muted = false;
    try {
      await this.element.play();
      if (generation !== this.generation || stream !== this.stream) {
        return false;
      }
      return true;
    } catch {
      if (generation !== this.generation || stream !== this.stream) return false;
      this.element.pause();
      this.element.muted = true;
      return false;
    }
  }

  disable(): void {
    this.generation++;
    this.element.pause();
    this.element.muted = true;
  }

  dispose(): void {
    this.attach(null);
  }
}
