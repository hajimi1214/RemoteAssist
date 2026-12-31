export const MAX_MANUAL_FILE_BYTES = 32 * 1024 * 1024;
export const MANUAL_FILE_CHUNK_BYTES = 16 * 1024;
export const MANUAL_FILE_BUFFER_LIMIT_BYTES = 64 * 1024;
export const MAX_MANUAL_FILE_NAME_BYTES = 255;
export const MAX_MANUAL_FILE_MIME_TYPE_CHARS = 128;
export const MAX_MANUAL_FILE_REQUEST_ID = 2_147_483_647;
export const MANUAL_FILE_OFFER_TIMEOUT_MS = 30_000;
export const MANUAL_FILE_COMPLETION_TIMEOUT_MS = 15_000;

export type ManualFileRole = "host" | "controller";
export type ManualFileTransferStatus = "offered" | "accepted" | "sending" | "completed" | "declined" | "cancelled" | "expired" | "failed";
export type ManualFileFailureReason = "receiver_not_retained" | "integrity_mismatch" | "integrity_unavailable";

export interface ManualFileOffer {
  requestId: number;
  requester: ManualFileRole;
  name: string;
  mimeType: string;
  size: number;
}

export interface ManualFileProgress extends ManualFileOffer {
  direction: "incoming" | "outgoing";
  status: ManualFileTransferStatus;
  transferredBytes: number;
  failureReason?: ManualFileFailureReason;
}

export interface ManualReceivedFile extends ManualFileOffer {
  blob: Blob;
}

export interface ManualFileTransferCallbacks {
  onOffer?: (offer: ManualFileOffer) => void;
  onProgress?: (progress: ManualFileProgress) => void;
  onReceived?: (file: ManualReceivedFile) => boolean | void;
  onResendRequest?: (offer: ManualFileOffer) => void;
}

type FileControlType = "file_offer" | "file_accept" | "file_decline" | "file_cancel" | "file_finish" | "file_complete" | "file_resend_request";

interface FileControlPayload {
  type: FileControlType;
  requester: ManualFileRole;
  requestId: number;
  name?: string;
  mimeType?: string;
  size?: number;
  reason?: ManualFileFailureReason;
  sha256?: string;
}

interface OutgoingTransfer {
  file: File;
  offer: ManualFileOffer;
  transferredBytes: number;
  lastSendingProgressBytes?: number;
  offerTimer?: ReturnType<typeof setTimeout>;
  offerDeadline?: number;
  offerRemainingMs: number;
  offerGeneration: number;
  accepted: boolean;
  awaitingCompletion: boolean;
  completionTimer?: ReturnType<typeof setTimeout>;
  completionDeadline?: number;
  completionRemainingMs: number;
  completionGeneration: number;
}

interface IncomingTransfer {
  offer: ManualFileOffer;
  chunks: ArrayBuffer[];
  transferredBytes: number;
  lastSendingProgressBytes?: number;
  offerTimer?: ReturnType<typeof setTimeout>;
  offerDeadline?: number;
  offerRemainingMs: number;
  offerGeneration: number;
  accepted: boolean;
  finishing?: boolean;
}

interface SerializedControl {
  text: string;
  bytes: number;
}

const MAX_CONTROL_MESSAGE_BYTES = 2 * 1024;
const MAX_SESSION_TOKEN_BYTES = 512;
const BACKPRESSURE_POLL_INTERVAL_MS = 20;
const MANUAL_FILE_PROGRESS_INTERVAL_BYTES = 256 * 1024;
const utf8 = new TextEncoder();
const decodedUtf8 = new TextDecoder("utf-8", { fatal: true });
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const INVALID_BASENAME_CHARACTER = /[<>:"/\\|?*\u0000-\u001f\u007f]/u;
const INVALID_MIME_CHARACTER = /[\u0000-\u001f\u007f]/u;
const SHA256_HEX = /^[0-9a-f]{64}$/;

async function sha256Hex(blob: Blob): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return;
  try {
    const digest = new Uint8Array(await subtle.digest("SHA-256", await blob.arrayBuffer()));
    return Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  } catch {
    return;
  }
}

function isRole(value: unknown): value is ManualFileRole {
  return value === "host" || value === "controller";
}

function validRequestId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_MANUAL_FILE_REQUEST_ID;
}

function validBasename(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0 || value === "." || value === "..") return false;
  if (value.endsWith(".") || value.endsWith(" ") || INVALID_BASENAME_CHARACTER.test(value)) return false;
  const bytes = utf8.encode(value);
  if (bytes.byteLength > MAX_MANUAL_FILE_NAME_BYTES) return false;
  try {
    if (decodedUtf8.decode(bytes) !== value) return false;
  } catch {
    return false;
  }
  const windowsStem = value.split(".", 1)[0].replace(/[ .]+$/g, "");
  return !WINDOWS_RESERVED_NAME.test(windowsStem);
}

function validMimeType(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_MANUAL_FILE_MIME_TYPE_CHARS && !INVALID_MIME_CHARACTER.test(value);
}

function validFileMetadata(file: unknown): file is File {
  if (typeof file !== "object" || file === null) return false;
  const candidate = file as Partial<File>;
  return validBasename(candidate.name) && validMimeType(candidate.type) && Number.isSafeInteger(candidate.size) &&
    (candidate.size as number) > 0 && (candidate.size as number) <= MAX_MANUAL_FILE_BYTES && typeof candidate.slice === "function";
}

function validOfferMessage(message: Record<string, unknown>, sessionToken: string, peerRole: ManualFileRole): ManualFileOffer | undefined {
  if (message.type !== "file_offer" || message.sessionToken !== sessionToken || message.requester !== peerRole || !validRequestId(message.requestId) ||
      !validBasename(message.name) || !validMimeType(message.mimeType) || !Number.isSafeInteger(message.size) ||
      (message.size as number) <= 0 || (message.size as number) > MAX_MANUAL_FILE_BYTES) return undefined;
  return { requestId: message.requestId, requester: peerRole, name: message.name, mimeType: message.mimeType, size: message.size as number };
}

function byteLength(data: string | ArrayBuffer): number {
  return typeof data === "string" ? utf8.encode(data).byteLength : data.byteLength;
}

export class ManualFileTransfer {
  private readonly peerRole: ManualFileRole;
  private closed = false;
  private suspended = false;
  private resumeSignal?: Promise<void>;
  private resolveResume?: () => void;
  private nextRequestId = 1;
  private outgoing?: OutgoingTransfer;
  private incoming?: IncomingTransfer;
  private bulkChannel?: RTCDataChannel;
  private readonly queuedControlMessages = new Map<string, SerializedControl>();
  private flushingControlMessages = false;

  constructor(
    private readonly channel: RTCDataChannel,
    private readonly sessionToken: string,
    private readonly role: ManualFileRole,
    private readonly callbacks: ManualFileTransferCallbacks = {},
    bulkChannel?: RTCDataChannel,
  ) {
    if (!channel || typeof channel.send !== "function") throw new TypeError("manual_file_transfer_invalid_channel");
    if (channel.ordered === false) throw new TypeError("manual_file_transfer_requires_ordered_channel");
    if (!isRole(role)) throw new TypeError("manual_file_transfer_invalid_role");
    if (typeof sessionToken !== "string" || sessionToken.length === 0 || utf8.encode(sessionToken).byteLength > MAX_SESSION_TOKEN_BYTES) {
      throw new TypeError("manual_file_transfer_invalid_session_token");
    }
    this.peerRole = role === "host" ? "controller" : "host";
    this.setBulkChannel(bulkChannel);
  }

  setBulkChannel(channel?: RTCDataChannel): void {
    if (channel?.ordered === false) throw new TypeError("manual_file_transfer_requires_ordered_bulk_channel");
    this.bulkChannel = channel;
  }

  private scheduleOfferExpiry(transfer: OutgoingTransfer | IncomingTransfer, callback: () => void): void {
    const generation = ++transfer.offerGeneration;
    transfer.offerDeadline = Date.now() + transfer.offerRemainingMs;
    const timer = globalThis.setTimeout(() => {
      if (transfer.offerGeneration !== generation || this.suspended ||
          (this.outgoing !== transfer && this.incoming !== transfer)) return;
      transfer.offerTimer = undefined;
      transfer.offerDeadline = undefined;
      transfer.offerRemainingMs = 0;
      callback();
    }, transfer.offerRemainingMs);
    transfer.offerTimer = timer;
    const unref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof unref === "function") unref.call(timer);
  }

  private clearOfferExpiry(transfer: OutgoingTransfer | IncomingTransfer): void {
    transfer.offerGeneration++;
    if (transfer.offerDeadline !== undefined) {
      transfer.offerRemainingMs = Math.max(0, transfer.offerDeadline - Date.now());
      transfer.offerDeadline = undefined;
    }
    if (transfer.offerTimer !== undefined) globalThis.clearTimeout(transfer.offerTimer);
    transfer.offerTimer = undefined;
  }

  private pauseOfferExpiry(transfer: OutgoingTransfer | IncomingTransfer): void {
    if (transfer.offerTimer !== undefined) this.clearOfferExpiry(transfer);
  }

  private resumeOfferExpiry(transfer: OutgoingTransfer | IncomingTransfer, callback: () => void): void {
    if (transfer.offerTimer !== undefined) return;
    if (transfer.offerRemainingMs > 0) this.scheduleOfferExpiry(transfer, callback);
    else callback();
  }

  private expireOutgoingOffer(transfer: OutgoingTransfer): void {
    if (this.outgoing !== transfer || transfer.accepted) return;
    this.outgoing = undefined;
    this.clearOfferExpiry(transfer);
    this.queueControl({ type: "file_cancel", requester: transfer.offer.requester, requestId: transfer.offer.requestId });
    this.notifyProgress(transfer.offer, "outgoing", "expired", transfer.transferredBytes);
  }

  private expireIncomingOffer(transfer: IncomingTransfer): void {
    if (this.incoming !== transfer || transfer.accepted) return;
    this.incoming = undefined;
    this.clearOfferExpiry(transfer);
    this.queueControl({ type: "file_decline", requester: transfer.offer.requester, requestId: transfer.offer.requestId });
    this.notifyProgress(transfer.offer, "incoming", "expired", transfer.transferredBytes);
  }

  handleMessage(data: unknown): boolean {
    if (this.closed) return false;
    if (data instanceof ArrayBuffer) return this.handleChunk(data);
    if (typeof data !== "string" || data.length > MAX_CONTROL_MESSAGE_BYTES) return false;
    let message: Record<string, unknown>;
    try {
      if (utf8.encode(data).byteLength > MAX_CONTROL_MESSAGE_BYTES) return false;
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      message = parsed as Record<string, unknown>;
    } catch {
      return false;
    }

    if (message.type === "file_offer") return this.handleOffer(message);
    if (message.sessionToken !== this.sessionToken || !validRequestId(message.requestId) || !isRole(message.requester)) return false;
    const requestId = message.requestId;

    if (message.type === "file_accept") {
      const transfer = this.outgoing;
      if (message.requester !== this.role || !transfer || transfer.offer.requestId !== requestId || transfer.accepted) return false;
      this.clearOfferExpiry(transfer);
      transfer.accepted = true;
      this.notifyProgress(transfer.offer, "outgoing", "accepted", transfer.transferredBytes);
      void this.sendFileChunks(transfer);
      return true;
    }

    if (message.type === "file_decline") {
      const transfer = this.outgoing;
      if (message.requester !== this.role || !transfer || transfer.offer.requestId !== requestId || transfer.accepted) return false;
      this.clearOfferExpiry(transfer);
      this.outgoing = undefined;
      this.notifyProgress(transfer.offer, "outgoing", "declined", transfer.transferredBytes);
      return true;
    }

    if (message.type === "file_resend_request") {
      if (message.requester !== this.role || !validBasename(message.name) || !validMimeType(message.mimeType) ||
          !Number.isSafeInteger(message.size) || (message.size as number) <= 0 || (message.size as number) > MAX_MANUAL_FILE_BYTES) return false;
      this.callbacks.onResendRequest?.({
        requestId,
        requester: message.requester,
        name: message.name,
        mimeType: message.mimeType,
        size: message.size as number,
      });
      return true;
    }

    if (message.type === "file_cancel") {
      if (message.reason !== undefined && message.reason !== "receiver_not_retained" &&
          message.reason !== "integrity_mismatch" && message.reason !== "integrity_unavailable") return false;
      return this.handleCancel(message.requester, requestId, message.reason as ManualFileFailureReason | undefined);
    }
    if (message.type === "file_finish") {
      if (message.sha256 === undefined) return this.handleFinish(message.requester, requestId);
      if (typeof message.sha256 !== "string" || !SHA256_HEX.test(message.sha256)) {
        const transfer = this.incoming;
        if (transfer?.offer.requestId === requestId && transfer.offer.requester === message.requester)
          this.failIncoming(transfer, "integrity_mismatch");
        return false;
      }
      return this.handleFinish(message.requester, requestId, message.sha256);
    }
    if (message.type === "file_complete") return this.handleComplete(message.requester, requestId);
    return false;
  }

  sendFile(file: File): number | undefined {
    if (this.closed || this.suspended || this.outgoing || this.channel.readyState !== "open" || !validFileMetadata(file)) return undefined;
    const requestId = this.allocateRequestId();
    const offer: ManualFileOffer = { requestId, requester: this.role, name: file.name, mimeType: file.type, size: file.size };
    const transfer: OutgoingTransfer = { file, offer, transferredBytes: 0, offerRemainingMs: MANUAL_FILE_OFFER_TIMEOUT_MS, offerGeneration: 0, accepted: false, awaitingCompletion: false, completionRemainingMs: MANUAL_FILE_COMPLETION_TIMEOUT_MS, completionGeneration: 0 };
    this.outgoing = transfer;
    if (!this.sendControl({ type: "file_offer", requester: this.role, requestId, name: offer.name, mimeType: offer.mimeType, size: offer.size })) {
      this.outgoing = undefined;
      return undefined;
    }
    this.notifyProgress(offer, "outgoing", "offered", 0);
    this.scheduleOfferExpiry(transfer, () => this.expireOutgoingOffer(transfer));
    return requestId;
  }

  suspend(): void {
    if (this.closed || this.suspended) return;
    this.suspended = true;
    if (this.outgoing && !this.outgoing.accepted) this.pauseOfferExpiry(this.outgoing);
    if (this.incoming && !this.incoming.accepted) this.pauseOfferExpiry(this.incoming);
    if (this.outgoing?.awaitingCompletion) this.clearCompletionTimer(this.outgoing);
    this.resumeSignal = new Promise(resolve => { this.resolveResume = resolve; });
  }

  resume(): void {
    if (this.closed || !this.suspended) return;
    this.suspended = false;
    const outgoing = this.outgoing;
    if (outgoing && !outgoing.accepted) this.resumeOfferExpiry(outgoing, () => this.expireOutgoingOffer(outgoing));
    const incoming = this.incoming;
    if (incoming && !incoming.accepted) this.resumeOfferExpiry(incoming, () => this.expireIncomingOffer(incoming));
    if (this.outgoing?.awaitingCompletion) this.startCompletionTimer(this.outgoing);
    const resolve = this.resolveResume;
    this.resolveResume = undefined;
    this.resumeSignal = undefined;
    resolve?.();
    void this.flushControlMessages();
  }

  accept(requestId: number): boolean {
    const transfer = this.incoming;
    if (this.closed || !validRequestId(requestId) || !transfer || transfer.offer.requestId !== requestId || transfer.accepted) return false;
    const sent = this.suspended
      ? this.queueControl({ type: "file_accept", requester: transfer.offer.requester, requestId })
      : this.sendControl({ type: "file_accept", requester: transfer.offer.requester, requestId });
    if (!sent) return false;
    this.clearOfferExpiry(transfer);
    transfer.accepted = true;
    this.notifyProgress(transfer.offer, "incoming", "accepted", transfer.transferredBytes);
    return true;
  }

  decline(requestId: number): boolean {
    const transfer = this.incoming;
    if (this.closed || !validRequestId(requestId) || !transfer || transfer.offer.requestId !== requestId || transfer.accepted) return false;
    const sent = this.suspended
      ? this.queueControl({ type: "file_decline", requester: transfer.offer.requester, requestId })
      : this.sendControl({ type: "file_decline", requester: transfer.offer.requester, requestId });
    if (!sent) return false;
    this.clearOfferExpiry(transfer);
    this.incoming = undefined;
    this.notifyProgress(transfer.offer, "incoming", "declined", transfer.transferredBytes);
    return true;
  }

  cancel(requestId: number, requester?: ManualFileRole): boolean {
    if (this.closed || !validRequestId(requestId)) return false;
    const outgoing = this.outgoing;
    if (outgoing?.offer.requestId === requestId && (requester === undefined || requester === outgoing.offer.requester)) {
      this.clearCompletionTimer(outgoing);
      this.clearOfferExpiry(outgoing);
      this.outgoing = undefined;
      this.queueControl({ type: "file_cancel", requester: outgoing.offer.requester, requestId });
      this.notifyProgress(outgoing.offer, "outgoing", "cancelled", outgoing.transferredBytes);
      return true;
    }
    const incoming = this.incoming;
    if (incoming?.offer.requestId === requestId && (requester === undefined || requester === incoming.offer.requester)) {
      this.clearOfferExpiry(incoming);
      this.incoming = undefined;
      this.queueControl({ type: "file_cancel", requester: incoming.offer.requester, requestId });
      this.notifyProgress(incoming.offer, "incoming", "cancelled", incoming.transferredBytes);
      return true;
    }
    return false;
  }

  requestResend(offer: ManualFileOffer): boolean {
    if (this.closed || this.suspended || this.channel.readyState !== "open" || offer.requester !== this.peerRole ||
        !validRequestId(offer.requestId) || !validBasename(offer.name) || !validMimeType(offer.mimeType) ||
        !Number.isSafeInteger(offer.size) || offer.size <= 0 || offer.size > MAX_MANUAL_FILE_BYTES) return false;
    return this.sendControl({ type: "file_resend_request", requester: offer.requester, requestId: offer.requestId,
      name: offer.name, mimeType: offer.mimeType, size: offer.size });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.suspended = false;
    const resolve = this.resolveResume;
    this.resolveResume = undefined;
    this.resumeSignal = undefined;
    resolve?.();
    const outgoing = this.outgoing;
    const incoming = this.incoming;
    if (outgoing) this.clearCompletionTimer(outgoing);
    if (outgoing) this.clearOfferExpiry(outgoing);
    if (incoming) this.clearOfferExpiry(incoming);
    this.outgoing = undefined;
    this.incoming = undefined;
    this.queuedControlMessages.clear();
    if (outgoing) this.notifyProgress(outgoing.offer, "outgoing", "cancelled", outgoing.transferredBytes);
    if (incoming) this.notifyProgress(incoming.offer, "incoming", "cancelled", incoming.transferredBytes);
  }

  private handleOffer(message: Record<string, unknown>): boolean {
    const offer = validOfferMessage(message, this.sessionToken, this.peerRole);
    if (!offer) return false;
    if (this.incoming) {
      this.queueControl({ type: "file_decline", requester: offer.requester, requestId: offer.requestId });
      return true;
    }
    const transfer: IncomingTransfer = { offer, chunks: [], transferredBytes: 0, offerRemainingMs: MANUAL_FILE_OFFER_TIMEOUT_MS, offerGeneration: 0, accepted: false };
    this.incoming = transfer;
    this.scheduleOfferExpiry(transfer, () => this.expireIncomingOffer(transfer));
    this.notifyOffer(offer);
    this.notifyProgress(offer, "incoming", "offered", 0);
    return true;
  }

  private handleChunk(chunk: ArrayBuffer): boolean {
    const transfer = this.incoming;
    if (!transfer?.accepted) return false;
    const remaining = transfer.offer.size - transfer.transferredBytes;
    const expectedBytes = Math.min(MANUAL_FILE_CHUNK_BYTES, remaining);
    if (expectedBytes <= 0 || chunk.byteLength !== expectedBytes) {
      this.failIncoming(transfer);
      return false;
    }
    transfer.chunks.push(chunk);
    transfer.transferredBytes += chunk.byteLength;
    this.notifySendingProgress(transfer, "incoming");
    return true;
  }

  private handleCancel(requester: ManualFileRole, requestId: number, reason?: ManualFileFailureReason): boolean {
    const outgoing = this.outgoing;
    if (requester === this.role && outgoing?.offer.requestId === requestId) {
      this.clearCompletionTimer(outgoing);
      this.clearOfferExpiry(outgoing);
      this.outgoing = undefined;
      this.notifyProgress(outgoing.offer, "outgoing", reason ? "failed" : "cancelled", outgoing.transferredBytes, reason);
      return true;
    }
    const incoming = this.incoming;
    if (requester === this.peerRole && incoming?.offer.requestId === requestId) {
      this.clearOfferExpiry(incoming);
      this.incoming = undefined;
      this.notifyProgress(incoming.offer, "incoming", "cancelled", incoming.transferredBytes);
      return true;
    }
    return false;
  }

  private handleFinish(requester: ManualFileRole, requestId: number, expectedSha256?: string): boolean {
    const transfer = this.incoming;
    if (requester !== this.peerRole || !transfer?.accepted || transfer.finishing || transfer.offer.requestId !== requestId) return false;
    if (transfer.transferredBytes !== transfer.offer.size) {
      this.failIncoming(transfer);
      return false;
    }
    if (expectedSha256 !== undefined) {
      transfer.finishing = true;
      const received = new Blob(transfer.chunks, { type: transfer.offer.mimeType });
      void this.verifyAndCompleteIncoming(transfer, received, expectedSha256);
      return true;
    }
    return this.completeIncoming(transfer, { ...transfer.offer, blob: new Blob(transfer.chunks, { type: transfer.offer.mimeType }) });
  }

  private async verifyAndCompleteIncoming(transfer: IncomingTransfer, received: ManualReceivedFile["blob"], expectedSha256: string): Promise<void> {
    const actualSha256 = await sha256Hex(received);
    if (this.incoming !== transfer || this.closed) return;
    if (actualSha256 === undefined) {
      this.failIncoming(transfer, "integrity_unavailable");
      return;
    }
    if (actualSha256 !== expectedSha256) {
      this.failIncoming(transfer, "integrity_mismatch");
      return;
    }
    this.completeIncoming(transfer, { ...transfer.offer, blob: received });
  }

  private completeIncoming(transfer: IncomingTransfer, received: ManualReceivedFile): boolean {
    if (this.incoming !== transfer) return false;
    const onReceived = this.callbacks.onReceived;
    if (!onReceived) {
      this.failIncoming(transfer, "receiver_not_retained");
      return false;
    }
    let retained = true;
    try {
      retained = onReceived(received) !== false;
    } catch {
      retained = false;
    }
    if (!retained) {
      this.failIncoming(transfer, "receiver_not_retained");
      return false;
    }
    this.incoming = undefined;
    this.notifyProgress(transfer.offer, "incoming", "completed", transfer.transferredBytes);
    this.queueControl({ type: "file_complete", requester: received.requester, requestId: transfer.offer.requestId });
    return true;
  }

  private handleComplete(requester: ManualFileRole, requestId: number): boolean {
    const transfer = this.outgoing;
    if (requester !== this.role || !transfer?.awaitingCompletion || transfer.offer.requestId !== requestId) return false;
    this.clearCompletionTimer(transfer);
    this.outgoing = undefined;
    this.notifyProgress(transfer.offer, "outgoing", "completed", transfer.transferredBytes);
    return true;
  }

  private failIncoming(transfer: IncomingTransfer, reason?: ManualFileFailureReason): void {
    if (this.incoming !== transfer) return;
    this.clearOfferExpiry(transfer);
    this.incoming = undefined;
    this.queueControl({ type: "file_cancel", requester: transfer.offer.requester, requestId: transfer.offer.requestId, reason });
    this.notifyProgress(transfer.offer, "incoming", "failed", transfer.transferredBytes, reason);
  }

  private async sendFileChunks(transfer: OutgoingTransfer): Promise<void> {
    let transferChannel = this.bulkChannel?.readyState === "open" ? this.bulkChannel : this.channel;
    try {
      while (this.outgoing === transfer && transfer.transferredBytes < transfer.offer.size) {
        const start = transfer.transferredBytes;
        const expectedBytes = Math.min(MANUAL_FILE_CHUNK_BYTES, transfer.offer.size - start);
        const chunk = await transfer.file.slice(start, start + expectedBytes).arrayBuffer();
        if (this.outgoing !== transfer) return;
        if (transferChannel !== this.channel && transfer.transferredBytes === 0 && transferChannel.readyState !== "open")
          transferChannel = this.channel;
        if (chunk.byteLength !== expectedBytes) {
          if (this.outgoing === transfer) this.failOutgoing(transfer);
          return;
        }
        if (!await this.waitForBufferRoom(chunk.byteLength, () => this.outgoing === transfer, transferChannel)) {
          if (transferChannel !== this.channel && transfer.transferredBytes === 0 &&
              transferChannel.readyState !== "open" && !this.closed && !this.suspended && this.outgoing === transfer) {
            transferChannel = this.channel;
            continue;
          }
          if (this.outgoing === transfer) this.failOutgoing(transfer);
          return;
        }
        if (this.suspended) continue;
        if (this.outgoing !== transfer || !this.sendData(chunk, chunk.byteLength, transferChannel)) {
          if (this.outgoing === transfer && transferChannel !== this.channel && transfer.transferredBytes === 0 &&
              this.channel.readyState === "open" && !this.closed && !this.suspended) {
            transferChannel = this.channel;
            continue;
          }
          if (this.outgoing === transfer) this.failOutgoing(transfer);
          return;
        }
        transfer.transferredBytes += chunk.byteLength;
        this.notifySendingProgress(transfer, "outgoing");
      }

      if (this.outgoing !== transfer) return;
      const sha256 = await sha256Hex(transfer.file);
      if (this.outgoing !== transfer) return;
      const finish = this.serializeControl({
        type: "file_finish",
        requester: transfer.offer.requester,
        requestId: transfer.offer.requestId,
        ...(sha256 ? { sha256 } : {}),
      });
      if (!finish || !await this.waitForBufferRoom(finish.bytes, () => this.outgoing === transfer, transferChannel)) {
        if (this.outgoing === transfer) this.failOutgoing(transfer);
        return;
      }
      if (this.suspended) {
        await this.resumeSignal;
        if (this.outgoing !== transfer) return;
      }
      if (this.outgoing !== transfer || !this.sendData(finish.text, finish.bytes, transferChannel)) {
        if (this.outgoing === transfer) this.failOutgoing(transfer);
        return;
      }
      transfer.awaitingCompletion = true;
      this.notifyProgress(transfer.offer, "outgoing", "accepted", transfer.transferredBytes);
      this.startCompletionTimer(transfer);
    } catch {
      if (this.outgoing === transfer) this.failOutgoing(transfer);
    }
  }

  private failOutgoing(transfer: OutgoingTransfer): void {
    if (this.outgoing !== transfer) return;
    this.clearCompletionTimer(transfer);
    this.clearOfferExpiry(transfer);
    this.outgoing = undefined;
    this.queueControl({ type: "file_cancel", requester: transfer.offer.requester, requestId: transfer.offer.requestId });
    this.notifyProgress(transfer.offer, "outgoing", "failed", transfer.transferredBytes);
  }

  private allocateRequestId(): number {
    const requestId = this.nextRequestId;
    this.nextRequestId = requestId >= MAX_MANUAL_FILE_REQUEST_ID ? 1 : requestId + 1;
    return requestId;
  }

  private startCompletionTimer(transfer: OutgoingTransfer): void {
    if (this.outgoing !== transfer || !transfer.awaitingCompletion || this.suspended || transfer.completionTimer !== undefined) return;
    const generation = ++transfer.completionGeneration;
    const delay = transfer.completionRemainingMs;
    transfer.completionDeadline = performance.now() + delay;
    transfer.completionTimer = setTimeout(() => {
      if (this.outgoing !== transfer || !transfer.awaitingCompletion || transfer.completionGeneration !== generation) return;
      this.clearCompletionTimer(transfer);
      this.outgoing = undefined;
      this.notifyProgress(transfer.offer, "outgoing", "failed", transfer.transferredBytes);
    }, Math.ceil(delay));
  }

  private clearCompletionTimer(transfer: OutgoingTransfer): void {
    transfer.completionGeneration++;
    if (transfer.completionDeadline !== undefined) {
      transfer.completionRemainingMs = Math.max(0, transfer.completionDeadline - performance.now());
      transfer.completionDeadline = undefined;
    }
    if (transfer.completionTimer !== undefined) clearTimeout(transfer.completionTimer);
    transfer.completionTimer = undefined;
  }

  private serializeControl(payload: FileControlPayload): SerializedControl | undefined {
    const text = JSON.stringify({ ...payload, sessionToken: this.sessionToken });
    const bytes = byteLength(text);
    return bytes <= MAX_CONTROL_MESSAGE_BYTES ? { text, bytes } : undefined;
  }

  private sendControl(payload: FileControlPayload): boolean {
    const serialized = this.serializeControl(payload);
    return serialized !== undefined && this.sendData(serialized.text, serialized.bytes);
  }

  private queueControl(payload: FileControlPayload): boolean {
    const serialized = this.serializeControl(payload);
    if (!serialized) return false;
    const key = `${payload.type}:${payload.requester}:${payload.requestId}`;
    if (!this.queuedControlMessages.has(key) && this.queuedControlMessages.size >= 32) return false;
    if (payload.type === "file_complete") {
      const queued = [...this.queuedControlMessages.entries()].filter(([queuedKey]) => queuedKey !== key);
      this.queuedControlMessages.clear();
      this.queuedControlMessages.set(key, serialized);
      for (const [queuedKey, queuedMessage] of queued) this.queuedControlMessages.set(queuedKey, queuedMessage);
    } else {
      this.queuedControlMessages.set(key, serialized);
    }
    void this.flushControlMessages();
    return true;
  }

  private async flushControlMessages(): Promise<void> {
    if (this.flushingControlMessages) return;
    this.flushingControlMessages = true;
    try {
      while (!this.closed && !this.suspended && this.channel.readyState === "open" && this.queuedControlMessages.size > 0) {
        const [key, serialized] = this.queuedControlMessages.entries().next().value as [string, SerializedControl];
        if (this.hasBufferRoom(serialized.bytes)) {
          if (this.sendData(serialized.text, serialized.bytes)) this.queuedControlMessages.delete(key);
          else return;
          continue;
        }
        await this.delayForBackpressure(this.channel, serialized.bytes);
      }
    } finally {
      this.flushingControlMessages = false;
    }
  }

  private async waitForBufferRoom(bytes: number, isCurrent: () => boolean, channel: RTCDataChannel): Promise<boolean> {
    while (!this.closed && isCurrent() && channel.readyState === "open") {
      if (this.suspended) {
        await this.resumeSignal;
        continue;
      }
      if (this.hasBufferRoom(bytes, channel)) return true;
      await this.delayForBackpressure(channel, bytes);
    }
    return false;
  }

  private hasBufferRoom(bytes: number, channel = this.channel): boolean {
    const bufferedAmount = channel.bufferedAmount;
    return Number.isFinite(bufferedAmount) && bufferedAmount >= 0 && bufferedAmount + bytes <= MANUAL_FILE_BUFFER_LIMIT_BYTES;
  }

  private sendData(data: string | ArrayBuffer, bytes = byteLength(data), channel = this.channel): boolean {
    if (this.closed || this.suspended || channel.readyState !== "open" || !this.hasBufferRoom(bytes, channel)) return false;
    try {
      if (typeof data === "string") channel.send(data);
      else channel.send(data);
      return true;
    } catch {
      return false;
    }
  }

  private delayForBackpressure(channel: RTCDataChannel, bytes: number): Promise<void> {
    const canAwaitBulkEvent = channel === this.bulkChannel &&
      typeof channel.addEventListener === "function" && typeof channel.removeEventListener === "function";
    if (!canAwaitBulkEvent) return new Promise(resolve => setTimeout(resolve, BACKPRESSURE_POLL_INTERVAL_MS));
    const target = Math.max(0, MANUAL_FILE_BUFFER_LIMIT_BYTES - bytes);
    channel.bufferedAmountLowThreshold = target;
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        channel.removeEventListener("bufferedamountlow", onLow);
        clearTimeout(timer);
        resolve();
      };
      const onLow = () => {
        if (channel.bufferedAmount <= target) finish();
      };
      const timer = setTimeout(finish, BACKPRESSURE_POLL_INTERVAL_MS);
      channel.addEventListener("bufferedamountlow", onLow);
      if (channel.bufferedAmount <= target) finish();
    });
  }

  private notifyOffer(offer: ManualFileOffer): void {
    try {
      this.callbacks.onOffer?.({ ...offer });
    } catch {
    }
  }

  private notifySendingProgress(transfer: OutgoingTransfer | IncomingTransfer, direction: ManualFileProgress["direction"]): void {
    const { offer, transferredBytes, lastSendingProgressBytes } = transfer;
    const crossedProgressInterval = lastSendingProgressBytes !== undefined &&
      Math.floor(transferredBytes / MANUAL_FILE_PROGRESS_INTERVAL_BYTES) >
        Math.floor(lastSendingProgressBytes / MANUAL_FILE_PROGRESS_INTERVAL_BYTES);
    if (lastSendingProgressBytes !== undefined && !crossedProgressInterval && transferredBytes !== offer.size) return;
    transfer.lastSendingProgressBytes = transferredBytes;
    this.notifyProgress(offer, direction, "sending", transferredBytes);
  }

  private notifyProgress(offer: ManualFileOffer, direction: ManualFileProgress["direction"], status: ManualFileTransferStatus, transferredBytes: number, failureReason?: ManualFileFailureReason): void {
    try {
      this.callbacks.onProgress?.({ ...offer, direction, status, transferredBytes, ...(failureReason ? { failureReason } : {}) });
    } catch {
    }
  }
}
