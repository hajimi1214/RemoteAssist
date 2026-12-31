export type RemoteAudioStream = Pick<MediaStream, "getAudioTracks">;

export type RemoteAudioElement = Pick<HTMLAudioElement, "muted" | "srcObject" | "play" | "pause"> & {
  setSinkId?: (sinkId: string) => Promise<void>;
  sinkId?: string;
};

type RemoteAudioOutputRouteQueue = { generation: number; attachmentGeneration: number; tail: Promise<void> };
const remoteAudioOutputRouteQueues = new WeakMap<object, RemoteAudioOutputRouteQueue>();

function outputRouteQueueFor(element: RemoteAudioElement): RemoteAudioOutputRouteQueue {
  const key = element as object;
  let queue = remoteAudioOutputRouteQueues.get(key);
  if (!queue) {
    queue = { generation: 0, attachmentGeneration: 0, tail: Promise.resolve() };
    remoteAudioOutputRouteQueues.set(key, queue);
  }
  return queue;
}

export class RemoteAudioPlaybackAttemptGate {
  private generation = 0;
  private activeAttempt: number | null = null;

  begin(): number {
    this.activeAttempt = null;
    return ++this.generation;
  }

  tryBegin(): number | null {
    if (this.activeAttempt !== null) return null;
    const attempt = ++this.generation;
    this.activeAttempt = attempt;
    return attempt;
  }

  complete(attempt: number): boolean {
    if (!this.isCurrent(attempt) || this.activeAttempt !== attempt) return false;
    this.activeAttempt = null;
    return true;
  }

  invalidate(): void {
    this.generation++;
    this.activeAttempt = null;
  }

  isCurrent(attempt: number): boolean {
    return Number.isSafeInteger(attempt) && attempt === this.generation;
  }
}

export class RemoteAudioPlayback {
  private stream: RemoteAudioStream | null = null;
  private generation = 0;
  private readonly outputRouteQueue: RemoteAudioOutputRouteQueue;
  private userEnabled = false;
  private mutedByRemote = false;
  private manualRecoveryOffered = false;
  private latestPlayAttemptGeneration = 0;
  private pendingPlayAttemptGeneration: number | null = null;

  constructor(private readonly element: RemoteAudioElement) {
    this.outputRouteQueue = outputRouteQueueFor(element);
    this.element.muted = true;
  }

  attach(stream: RemoteAudioStream | null): void {
    if (this.stream === stream) return;
    this.generation++;
    this.outputRouteQueue.generation++;
    this.outputRouteQueue.attachmentGeneration++;
    this.stream = stream;
    this.userEnabled = false;
    this.mutedByRemote = false;
    this.manualRecoveryOffered = false;
    this.latestPlayAttemptGeneration = 0;
    this.pendingPlayAttemptGeneration = null;
    this.element.pause();
    this.element.muted = true;
    this.element.srcObject = stream as MediaProvider | null;
  }

  hasLiveAudioTrack(): boolean {
    return this.stream?.getAudioTracks().some(track => track.readyState === "live") ?? false;
  }

  async setOutputDevice(sinkId: string): Promise<boolean> {
    const stream = this.stream;
    if (!stream || typeof this.element.setSinkId !== "function") return false;
    const queue = this.outputRouteQueue;
    const generation = ++queue.generation;
    const attachmentGeneration = queue.attachmentGeneration;
    const operation = queue.tail.catch(() => undefined).then(async () => {
      if (generation !== queue.generation || stream !== this.stream) return false;
      const previousSinkId = this.element.sinkId;
      try {
        await this.element.setSinkId!(sinkId);
      } catch {
        return false;
      }
      if (generation === queue.generation && attachmentGeneration === queue.attachmentGeneration && stream === this.stream) return true;
      if (attachmentGeneration !== queue.attachmentGeneration && previousSinkId !== undefined && this.element.sinkId === sinkId) {
        try { await this.element.setSinkId!(previousSinkId); } catch {}
      }
      return false;
    });
    queue.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async enableFromUserAction(): Promise<boolean> {
    const stream = this.stream;
    if (this.mutedByRemote || !stream || !stream.getAudioTracks().some(track => track.readyState === "live")) return false;
    const generation = ++this.generation;
    this.latestPlayAttemptGeneration = generation;
    this.pendingPlayAttemptGeneration = generation;
    this.manualRecoveryOffered = false;

    this.element.muted = false;
    try {
      await this.element.play();
      if (this.pendingPlayAttemptGeneration === generation) this.pendingPlayAttemptGeneration = null;
      if (generation !== this.generation || stream !== this.stream || !stream.getAudioTracks().some(track => track.readyState === "live")) {
        if (stream === this.stream && this.latestPlayAttemptGeneration === generation) {
          this.element.pause();
          this.element.muted = true;
        }
        return false;
      }
      this.userEnabled = true;
      this.element.muted = this.mutedByRemote;
      return true;
    } catch {
      if (this.pendingPlayAttemptGeneration === generation) this.pendingPlayAttemptGeneration = null;
      if (generation !== this.generation || stream !== this.stream) {
        if (stream === this.stream && this.latestPlayAttemptGeneration === generation) {
          this.element.pause();
          this.element.muted = true;
        }
        return false;
      }
      this.userEnabled = false;
      this.element.pause();
      this.element.muted = true;
      return false;
    }
  }

  disable(): void {
    this.generation++;
    this.userEnabled = false;
    this.manualRecoveryOffered = false;
    this.pendingPlayAttemptGeneration = null;
    this.element.pause();
    this.element.muted = true;
  }

  suspendForTrackMute(): boolean {
    return this.suspendForManualRecovery();
  }

  suspendForManualRecovery(): boolean {
    const offerRecovery = this.manualRecoveryOffered || !this.mutedByRemote && (this.userEnabled || this.pendingPlayAttemptGeneration !== null);
    this.generation++;
    this.userEnabled = false;
    this.manualRecoveryOffered = offerRecovery;
    this.element.pause();
    this.element.muted = true;
    return offerRecovery;
  }

  setMutedByRemote(muted: boolean): void {
    if (typeof muted !== "boolean") return;
    this.mutedByRemote = muted;
    this.element.muted = muted || !this.userEnabled;
  }

  dispose(): void {
    this.attach(null);
  }
}
