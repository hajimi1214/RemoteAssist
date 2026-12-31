import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MANUAL_FILE_BUFFER_LIMIT_BYTES,
  MANUAL_FILE_CHUNK_BYTES,
  MANUAL_FILE_COMPLETION_TIMEOUT_MS,
  MANUAL_FILE_OFFER_TIMEOUT_MS,
  MAX_MANUAL_FILE_BYTES,
  MAX_MANUAL_FILE_MIME_TYPE_CHARS,
  MAX_MANUAL_FILE_NAME_BYTES,
  ManualFileTransfer,
} from "./manualFileTransfer.ts";
import type { ManualFileProgress, ManualReceivedFile } from "./manualFileTransfer.ts";

const panelSource = readFileSync(new URL("./ManualFileTransferPanel.tsx", import.meta.url), "utf8");
const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const directHostSource = readFileSync(new URL("./useDirectHost.ts", import.meta.url), "utf8");

test("file recovery callbacks carry a session key and ignore stale unscoped callbacks after disconnect", () => {
  assert.ok(panelSource.includes("onRecoveryStateChange?.({") && panelSource.includes("}, sessionKey);"));
  assert.ok(panelSource.includes("[onRecoveryStateChange, progress, recoverySnapshot, resendPending, resendRequest, selectedFiles, sessionKey]"));
  assert.ok(appSource.includes("const ignoreUnscopedFileRecoveryRef = useRef(false)"));
  assert.ok(appSource.includes("applySessionScopedRecoveryUpdate(current,summary,currentSessionKey,sourceSessionKey,ignoreUnscopedFileRecoveryRef.current)"));
  assert.ok(appSource.includes("ignoreUnscopedFileRecoveryRef.current = true;"));
  assert.ok(appSource.includes("onRecoveryStateChange={updateManualFileRecoverySummary}"));
  assert.ok(appSource.includes("const updateManualFileRecoverySummary = useCallback("));
  assert.ok(appSource.includes("setManualFileRecoverySummary(current=>applySessionScopedRecoveryUpdate("));
});

test("direct-host file recovery is session-scoped and preserves initial unscoped snapshots", () => {
  assert.match(directHostSource, /displaySessionGenerationRef\.current\+\+/);
  assert.ok(directHostSource.includes("displaySessionGeneration,"));
  assert.ok(appSource.includes("sessionKey={directHost.active?directHostFileRecoverySessionKey:undefined}"));
  assert.ok(appSource.includes("onRecoveryStateChange={updateDirectHostFileRecoverySummary}"));
  assert.ok(appSource.includes("applySessionScopedRecoveryUpdate(current,summary,currentSessionKey,sourceSessionKey,sessionEnded)"));
  assert.ok(appSource.includes("setDirectHostFileRecoverySummary(current=>applySessionScopedRecoveryUpdate("));
  assert.ok(appSource.includes("ignoreUnscopedDirectHostRecoveryRef.current||(!directHost.active&&directHostWasActiveRef.current)"));
  assert.ok(appSource.includes("if(!directHost.receivedFile)setDirectHostFileRecoverySummary(null)"));
});

type SentData = string | ArrayBuffer;

class FakeDataChannel {
  readyState: RTCDataChannelState = "open";
  ordered = true;
  bufferedAmount: number;
  maxBufferedAmount: number;
  throwOnSend = false;
  readonly sent: SentData[] = [];
  bufferedAmountLowThreshold = 0;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(initialBufferedAmount = 0) {
    this.bufferedAmount = initialBufferedAmount;
    this.maxBufferedAmount = initialBufferedAmount;
  }

  send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
    if (this.throwOnSend) throw new Error("synthetic data channel send failure");
    const bytes = typeof data === "string" ? new TextEncoder().encode(data).byteLength : data instanceof ArrayBuffer ? data.byteLength : data instanceof Blob ? data.size : data.byteLength;
    this.bufferedAmount += bytes;
    this.maxBufferedAmount = Math.max(this.maxBufferedAmount, this.bufferedAmount);
    if (typeof data === "string" || data instanceof ArrayBuffer) this.sent.push(data);
    else throw new TypeError("unexpected fake data channel payload");
  }

  addEventListener(type: string, listener: () => void): void {
    let listeners = this.listeners.get(type);
    if (!listeners) { listeners = new Set(); this.listeners.set(type, listeners); }
    listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  asChannel(): RTCDataChannel {
    return this as unknown as RTCDataChannel;
  }
}

function fakeFile(name: string, size: number, type = "application/octet-stream", fillByte = 0x41): File {
  return {
    name,
    size,
    type,
    async arrayBuffer() {
      const bytes = new Uint8Array(size);
      bytes.fill(fillByte);
      return bytes.buffer;
    },
    slice(start = 0, end = size) {
      const length = Math.max(0, Math.min(size, end) - Math.max(0, start));
      const bytes = new Uint8Array(length);
      bytes.fill(fillByte);
      return { arrayBuffer: async () => bytes.buffer };
    },
  } as unknown as File;
}

function jsonMessages(channel: FakeDataChannel): Record<string, unknown>[] {
  return channel.sent.filter((data): data is string => typeof data === "string").map(data => JSON.parse(data) as Record<string, unknown>);
}

function messageOfType(channel: FakeDataChannel, type: string): Record<string, unknown> | undefined {
  return jsonMessages(channel).find(message => message.type === type);
}

function protocolMessage(type: string, requester: "host" | "controller", requestId: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, sessionToken: "file-session", requester, requestId, ...overrides });
}

function offerMessage(requestId: number, overrides: Record<string, unknown> = {}): string {
  return protocolMessage("file_offer", "host", requestId, { name: "incoming.txt", mimeType: "text/plain", size: 3, ...overrides });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("timed out waiting for manual file transfer state");
}

function sha256Hex(data: ArrayBuffer): string {
  return createHash("sha256").update(new Uint8Array(data)).digest("hex");
}

async function prepareIntegrityTransfer() {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  const received: ManualReceivedFile[] = [];
  const senderProgress: ManualFileProgress[] = [];
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", {
    onProgress: progress => senderProgress.push(progress),
  });
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", {
    onReceived: file => { received.push(file); },
  });
  const requestId = sender.sendFile(fakeFile("integrity.txt", 5, "text/plain"));
  if (requestId === undefined) throw new Error("fixture sender did not create a transfer");
  const offer = messageOfType(senderChannel, "file_offer");
  if (!offer || !receiver.handleMessage(JSON.stringify(offer))) throw new Error("fixture receiver did not accept the offer");
  if (!receiver.accept(requestId)) throw new Error("fixture receiver could not accept the transfer");
  const acceptance = messageOfType(receiverChannel, "file_accept");
  if (!acceptance || !sender.handleMessage(JSON.stringify(acceptance))) throw new Error("fixture sender did not receive acceptance");
  await waitFor(() => senderChannel.sent.some(data => data instanceof ArrayBuffer) && messageOfType(senderChannel, "file_finish") !== undefined);
  const chunk = senderChannel.sent.find((data): data is ArrayBuffer => data instanceof ArrayBuffer);
  const finish = messageOfType(senderChannel, "file_finish");
  if (!chunk || !finish) throw new Error("fixture sender did not finish sending the file bytes");
  return { sender, receiver, senderChannel, receiverChannel, senderProgress, received, finish, chunk, digest: sha256Hex(chunk) };
}

test("SHA-256 file_finish accepts and completes an unchanged end-to-end transfer", async () => {
  const transfer = await prepareIntegrityTransfer();
  try {
    const chunkAccepted = transfer.receiver.handleMessage(transfer.chunk);
    const finishAccepted = transfer.receiver.handleMessage(JSON.stringify(transfer.finish));
    await waitFor(() => messageOfType(transfer.receiverChannel, "file_complete") !== undefined);
    const completion = messageOfType(transfer.receiverChannel, "file_complete");
    const senderCompleted = completion ? transfer.sender.handleMessage(JSON.stringify(completion)) : false;
    assert.deepEqual({
      finishDigest: transfer.finish.sha256,
      chunkAccepted,
      finishAccepted,
      receivedText: await transfer.received[0]?.blob.text(),
      senderCompleted,
      senderStatus: transfer.senderProgress.at(-1)?.status,
    }, {
      finishDigest: transfer.digest,
      chunkAccepted: true,
      finishAccepted: true,
      receivedText: "AAAAA",
      senderCompleted: true,
      senderStatus: "completed",
    });
  } finally {
    transfer.sender.close();
    transfer.receiver.close();
  }
});

test("a tampered chunk is rejected when file_finish carries the sender SHA-256", async () => {
  const transfer = await prepareIntegrityTransfer();
  try {
    const tamperedChunk = transfer.chunk.slice(0);
    new Uint8Array(tamperedChunk)[0] ^= 0xff;
    assert.equal(transfer.receiver.handleMessage(tamperedChunk), true);
    assert.equal(transfer.receiver.handleMessage(JSON.stringify({ ...transfer.finish, sha256: transfer.digest })), true);
    await waitFor(() => messageOfType(transfer.receiverChannel, "file_cancel") !== undefined);
    assert.equal(transfer.received.length, 0);
  } finally {
    transfer.sender.close();
    transfer.receiver.close();
  }
});

test("a mismatched file_finish SHA-256 never delivers a file", async () => {
  const transfer = await prepareIntegrityTransfer();
  try {
    const tamperedChunk = transfer.chunk.slice(0);
    new Uint8Array(tamperedChunk)[0] ^= 0xff;
    transfer.receiver.handleMessage(tamperedChunk);
    transfer.receiver.handleMessage(JSON.stringify({ ...transfer.finish, sha256: transfer.digest }));
    await waitFor(() => messageOfType(transfer.receiverChannel, "file_cancel") !== undefined);
    assert.equal(transfer.received.length, 0);
  } finally {
    transfer.sender.close();
    transfer.receiver.close();
  }
});

test("malformed file_finish digests fail the active receive without retaining content", () => {
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  const received: ManualReceivedFile[] = [];
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "controller", {
    onProgress: item => progress.push(item),
    onReceived: file => { received.push(file); },
  });
  assert.equal(transfer.handleMessage(offerMessage(7, { size: 1 })), true);
  assert.equal(transfer.accept(7), true);
  assert.equal(transfer.handleMessage(new Uint8Array([0x41]).buffer), true);
  assert.equal(transfer.handleMessage(protocolMessage("file_finish", "host", 7, { sha256: "invalid" })), false);
  assert.equal(received.length, 0);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.equal(progress.at(-1)?.failureReason, "integrity_mismatch");
  transfer.close();
});

test("a digest mismatch sends cancellation and fails the sender transfer", async () => {
  const transfer = await prepareIntegrityTransfer();
  try {
    const tamperedChunk = transfer.chunk.slice(0);
    new Uint8Array(tamperedChunk)[0] ^= 0xff;
    transfer.receiver.handleMessage(tamperedChunk);
    transfer.receiver.handleMessage(JSON.stringify({ ...transfer.finish, sha256: transfer.digest }));
    await waitFor(() => messageOfType(transfer.receiverChannel, "file_cancel") !== undefined);
    const cancellation = messageOfType(transfer.receiverChannel, "file_cancel");
    const senderReceivedCancellation = cancellation ? transfer.sender.handleMessage(JSON.stringify(cancellation)) : false;
    assert.deepEqual({
      cancellationType: cancellation?.type,
      senderReceivedCancellation,
      senderStatus: transfer.senderProgress.at(-1)?.status,
    }, { cancellationType: "file_cancel", senderReceivedCancellation: true, senderStatus: "failed" });
  } finally {
    transfer.sender.close();
    transfer.receiver.close();
  }
});

test("legacy file_finish without a digest still delivers the complete file", async () => {
  const transfer = await prepareIntegrityTransfer();
  try {
    const chunkAccepted = transfer.receiver.handleMessage(transfer.chunk);
    const legacyFinish = { ...transfer.finish };
    delete legacyFinish.sha256;
    const finishAccepted = transfer.receiver.handleMessage(JSON.stringify(legacyFinish));
    const completion = messageOfType(transfer.receiverChannel, "file_complete");
    const senderCompleted = completion ? transfer.sender.handleMessage(JSON.stringify(completion)) : false;
    assert.deepEqual({
      finishHasDigest: Object.hasOwn(legacyFinish, "sha256"),
      chunkAccepted,
      finishAccepted,
      receivedText: await transfer.received[0]?.blob.text(),
      senderCompleted,
    }, { finishHasDigest: false, chunkAccepted: true, finishAccepted: true, receivedText: "AAAAA", senderCompleted: true });
  } finally {
    transfer.sender.close();
    transfer.receiver.close();
  }
});

test("a retained file completion ACK goes ahead of stale queued control after recovery", async () => {
  const transfer = await prepareIntegrityTransfer();
  try {
    transfer.receiver.suspend();
    assert.equal(transfer.receiver.handleMessage(offerMessage(99)), true, "a competing offer is declined while suspended");
    assert.equal(transfer.receiver.handleMessage(transfer.chunk), true);
    assert.equal(transfer.receiver.handleMessage(JSON.stringify(transfer.finish)), true);
    await waitFor(() => transfer.received.length === 1);
    assert.equal(transfer.received.length, 1, "the completed file is retained before ACK delivery");

    transfer.receiver.resume();
    const controls = jsonMessages(transfer.receiverChannel);
    assert.deepEqual(controls.map(message => message.type), ["file_accept", "file_complete", "file_decline"]);
    assert.equal(transfer.sender.handleMessage(JSON.stringify(controls[1])), true);
    assert.equal(transfer.senderProgress.at(-1)?.status, "completed");
  } finally {
    transfer.sender.close();
    transfer.receiver.close();
  }
});

test("offers require the session and peer role, explicit consent, and complete bounded receipt", async () => {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  const senderProgress: ManualFileProgress[] = [];
  const received: ManualReceivedFile[] = [];
  const offers: unknown[] = [];
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", { onProgress: progress => senderProgress.push(progress) });
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", {
    onOffer: offer => offers.push(offer),
    onReceived: file => { received.push(file); },
  });

  const requestId = sender.sendFile(fakeFile("hello.txt", 5, "text/plain"));
  assert.equal(requestId, 1);
  const offer = messageOfType(senderChannel, "file_offer");
  assert.equal(offer?.requester, "host");
  assert.equal(receiver.handleMessage(protocolMessage("file_offer", "host", requestId, { sessionToken: "other-session" })), false);
  assert.equal(receiver.handleMessage(protocolMessage("file_offer", "controller", requestId)), false);
  assert.equal(receiver.handleMessage(offerMessage(requestId, { name: "../unsafe.txt" })), false);
  assert.equal(offers.length, 0);
  assert.equal(receiver.handleMessage(JSON.stringify(offer)), true);
  assert.equal(offers.length, 1);
  assert.equal(receiver.handleMessage(new ArrayBuffer(5)), false);
  assert.equal(received.length, 0);
  assert.equal(receiver.accept(requestId), true);
  assert.equal(receiver.accept(requestId), false);
  assert.equal(sender.handleMessage(protocolMessage("file_accept", "host", requestId, { sessionToken: "other-session" })), false);
  assert.equal(sender.handleMessage(protocolMessage("file_accept", "controller", requestId)), false);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_accept"))), true);

  await waitFor(() => senderChannel.sent.some(data => data instanceof ArrayBuffer) && messageOfType(senderChannel, "file_finish") !== undefined);
  const chunk = senderChannel.sent.find((data): data is ArrayBuffer => data instanceof ArrayBuffer);
  const finish = messageOfType(senderChannel, "file_finish");
  assert.ok(chunk);
  assert.equal(chunk.byteLength, 5);
  assert.equal(receiver.handleMessage(chunk), true);
  assert.equal((receiver as unknown as { incoming?: { chunks: ArrayBuffer[] } }).incoming?.chunks[0], chunk);
  assert.equal(receiver.handleMessage(JSON.stringify(finish)), true);
  await waitFor(() => messageOfType(receiverChannel, "file_complete") !== undefined);
  assert.equal(receiver.handleMessage(JSON.stringify(finish)), false);
  assert.equal(received.length, 1);
  assert.equal(received[0].requester, "host");
  assert.equal(received[0].name, "hello.txt");
  assert.equal(received[0].size, 5);
  assert.equal(received[0].blob.type, "text/plain");
  assert.equal(await received[0].blob.text(), "AAAAA");
  assert.deepEqual(senderProgress.map(progress => progress.status), ["offered", "accepted", "sending", "accepted"]);
  assert.equal(sender.handleMessage(protocolMessage("file_complete", "controller", requestId)), false);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_complete"))), true);
  assert.equal(senderProgress.at(-1)?.status, "completed");
  assert.equal(receiver.handleMessage(protocolMessage("file_cancel", "host", requestId)), false);
  sender.close();
  receiver.close();
});

test("a closed optional bulk channel falls back to the legacy reliable input channel",async()=>{
  const senderControl=new FakeDataChannel();
  const unavailableBulk=new FakeDataChannel();
  unavailableBulk.readyState="closed";
  const receiverControl=new FakeDataChannel();
  const received:ManualReceivedFile[]=[];
  const sender=new ManualFileTransfer(senderControl.asChannel(),"file-session","host",{},unavailableBulk.asChannel());
  const receiver=new ManualFileTransfer(receiverControl.asChannel(),"file-session","controller",{onReceived:file=>{received.push(file);}});
  const requestId=sender.sendFile(fakeFile("legacy.txt",5,"text/plain"));
  assert.ok(requestId);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderControl,"file_offer"))),true);
  assert.equal(receiver.accept(requestId),true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverControl,"file_accept"))),true);
  await waitFor(()=>senderControl.sent.some(data=>data instanceof ArrayBuffer)&&messageOfType(senderControl,"file_finish")!==undefined);
  assert.equal(unavailableBulk.sent.length,0);
  const chunk=senderControl.sent.find((data):data is ArrayBuffer=>data instanceof ArrayBuffer);
  assert.ok(chunk);
  assert.equal(receiver.handleMessage(chunk),true);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderControl,"file_finish"))),true);
  await waitFor(() => messageOfType(receiverControl,"file_complete") !== undefined);
  assert.equal(await received[0]?.blob.text(),"AAAAA");
  sender.close();
  receiver.close();
});

test("a legacy peer closing the bulk channel before the first chunk falls back safely",async()=>{
  const senderControl=new FakeDataChannel();
  const bulk=new FakeDataChannel();
  const receiverControl=new FakeDataChannel();
  const received:ManualReceivedFile[]=[];
  const sender=new ManualFileTransfer(senderControl.asChannel(),"file-session","host",{},bulk.asChannel());
  const receiver=new ManualFileTransfer(receiverControl.asChannel(),"file-session","controller",{onReceived:file=>{received.push(file);}});
  const requestId=sender.sendFile(fakeFile("legacy-race.txt",5,"text/plain"));
  assert.ok(requestId);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderControl,"file_offer"))),true);
  assert.equal(receiver.accept(requestId),true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverControl,"file_accept"))),true);
  bulk.readyState="closed";
  await waitFor(()=>senderControl.sent.some(data=>data instanceof ArrayBuffer)&&messageOfType(senderControl,"file_finish")!==undefined);
  assert.equal(bulk.sent.length,0);
  const chunk=senderControl.sent.find((data):data is ArrayBuffer=>data instanceof ArrayBuffer);
  assert.ok(chunk);
  assert.equal(receiver.handleMessage(chunk),true);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderControl,"file_finish"))),true);
  await waitFor(() => messageOfType(receiverControl,"file_complete") !== undefined);
  assert.equal(await received[0]?.blob.text(),"AAAAA");
  sender.close();
  receiver.close();
});

test("a bulk channel send failure before the first chunk falls back to reliable input",async()=>{
  const senderControl=new FakeDataChannel();
  const bulk=new FakeDataChannel();
  bulk.throwOnSend=true;
  const receiverControl=new FakeDataChannel();
  const received:ManualReceivedFile[]=[];
  const sender=new ManualFileTransfer(senderControl.asChannel(),"file-session","host",{},bulk.asChannel());
  const receiver=new ManualFileTransfer(receiverControl.asChannel(),"file-session","controller",{onReceived:file=>{received.push(file);}});
  const requestId=sender.sendFile(fakeFile("bulk-send-failure.txt",5,"text/plain"));
  assert.ok(requestId);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderControl,"file_offer"))),true);
  assert.equal(receiver.accept(requestId),true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverControl,"file_accept"))),true);
  await waitFor(()=>senderControl.sent.some(data=>data instanceof ArrayBuffer)&&messageOfType(senderControl,"file_finish")!==undefined);
  assert.equal(bulk.sent.length,0,"the failed optional bulk send does not leak a partial chunk");
  const chunk=senderControl.sent.find((data):data is ArrayBuffer=>data instanceof ArrayBuffer);
  assert.ok(chunk);
  assert.equal(receiver.handleMessage(chunk),true);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderControl,"file_finish"))),true);
  await waitFor(() => messageOfType(receiverControl,"file_complete") !== undefined);
  assert.equal(await received[0]?.blob.text(),"AAAAA");
  sender.close();
  receiver.close();
});

test("an ICE-style suspension pauses an accepted transfer and resume continues its chunks", async () => {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host");
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", { onReceived: () => true });

  const requestId = sender.sendFile(fakeFile("paused.txt", MANUAL_FILE_CHUNK_BYTES + 1));
  assert.equal(requestId, 1);
  const offer = messageOfType(senderChannel, "file_offer");
  assert.equal(receiver.handleMessage(JSON.stringify(offer)), true);
  sender.suspend();
  assert.equal(receiver.accept(requestId as number), true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_accept"))), true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(senderChannel.sent.some(data => data instanceof ArrayBuffer), false, "suspension does not send file chunks");

  sender.resume();
  await waitFor(() => senderChannel.sent.some(data => data instanceof ArrayBuffer));
  assert.equal(senderChannel.sent.filter(data => data instanceof ArrayBuffer)[0]?.byteLength, MANUAL_FILE_CHUNK_BYTES);
  sender.close();
  receiver.close();
});

test("a suspension after buffer admission keeps the outgoing file resumable", async () => {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  let bufferedAmount = 0;
  let pauseOnBufferRead = false;
  let sender!: ManualFileTransfer;
  Object.defineProperty(senderChannel, "bufferedAmount", {
    configurable: true,
    get: () => {
      if (pauseOnBufferRead) {
        pauseOnBufferRead = false;
        sender.suspend();
      }
      return bufferedAmount;
    },
    set: (value: number) => { bufferedAmount = value; },
  });
  const progress: ManualFileProgress[] = [];
  sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", { onProgress: value => progress.push(value) });
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", { onReceived: () => true });
  const requestId = sender.sendFile(fakeFile("race-resume.bin", 9));
  assert.equal(requestId, 1);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderChannel, "file_offer"))), true);
  assert.equal(receiver.accept(requestId), true);
  pauseOnBufferRead = true;
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_accept"))), true);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(senderChannel.sent.some(data => data instanceof ArrayBuffer), false, "the chunk is not sent after transport suspension");
  assert.equal(progress.some(item => item.status === "failed"), false, "a transient pause does not fail the accepted transfer");
  sender.resume();
  await waitFor(() => senderChannel.sent.some(data => data instanceof ArrayBuffer));
  assert.equal((senderChannel.sent.find(data => data instanceof ArrayBuffer) as ArrayBuffer).byteLength, 9);
  assert.equal(progress.some(item => item.status === "failed"), false);
  sender.close();
  receiver.close();
});

test("a suspension after the final chunk delays file finish until resume", async () => {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  let bufferedAmount = 0;
  let pauseOnFinishRead = false;
  let sender!: ManualFileTransfer;
  Object.defineProperty(senderChannel, "bufferedAmount", {
    configurable: true,
    get: () => {
      if (pauseOnFinishRead && senderChannel.sent.some(data => data instanceof ArrayBuffer)) {
        pauseOnFinishRead = false;
        sender.suspend();
      }
      return bufferedAmount;
    },
    set: (value: number) => { bufferedAmount = value; },
  });
  sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host");
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", { onReceived: () => true });
  const requestId = sender.sendFile(fakeFile("finish-resume.bin", 7));
  assert.equal(requestId, 1);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderChannel, "file_offer"))), true);
  assert.equal(receiver.accept(requestId), true);
  const send = senderChannel.send.bind(senderChannel);
  senderChannel.send = data => {
    send(data);
    if (data instanceof ArrayBuffer) pauseOnFinishRead = true;
  };
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_accept"))), true);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(senderChannel.sent.some(data => typeof data === "string" && JSON.parse(data).type === "file_finish"), false);
  sender.resume();
  await waitFor(() => senderChannel.sent.some(data => typeof data === "string" && JSON.parse(data).type === "file_finish"));
  sender.close();
  receiver.close();
});

test("bulk transfer wakes on bufferedamountlow instead of waiting for the polling interval", async () => {
  const senderChannel = new FakeDataChannel();
  const bulk = new FakeDataChannel(MANUAL_FILE_BUFFER_LIMIT_BYTES);
  const receiverChannel = new FakeDataChannel();
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", {}, bulk.asChannel());
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", { onReceived: () => true });
  const requestId = sender.sendFile(fakeFile("event-driven.bin", 5));
  assert.equal(requestId, 1);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderChannel, "file_offer"))), true);
  assert.equal(receiver.accept(requestId), true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_accept"))), true);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(bulk.sent.length, 0);
  bulk.bufferedAmount = 0;
  bulk.emit("bufferedamountlow");
  await waitFor(() => bulk.sent.some(data => data instanceof ArrayBuffer));
  assert.equal((bulk.sent.find(data => data instanceof ArrayBuffer) as ArrayBuffer).byteLength, 5);
  sender.close();
  receiver.close();
});

test("closing a suspended transfer wakes the sender without sending another chunk", async () => {
  const senderChannel = new FakeDataChannel();
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host");
  const requestId = sender.sendFile(fakeFile("closed-while-paused.bin", MANUAL_FILE_CHUNK_BYTES + 1));
  assert.equal(requestId, 1);
  sender.suspend();
  assert.equal(sender.handleMessage(protocolMessage("file_accept", "host", requestId)), true);
  await new Promise(resolve => setTimeout(resolve, 5));
  sender.close();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(senderChannel.sent.some(data => data instanceof ArrayBuffer), false);
});

test("closing a session reports active file transfers as cancelled exactly once", () => {
  const outgoingProgress: ManualFileProgress[] = [];
  const sender = new ManualFileTransfer(new FakeDataChannel().asChannel(), "file-session", "host", {
    onProgress: progress => outgoingProgress.push(progress),
  });
  assert.equal(sender.sendFile(fakeFile("closing.txt", 5)), 1);
  sender.close();
  sender.close();
  assert.deepEqual(outgoingProgress.map(progress => progress.status), ["offered", "cancelled"]);

  const incomingProgress: ManualFileProgress[] = [];
  const receiver = new ManualFileTransfer(new FakeDataChannel().asChannel(), "file-session", "controller", {
    onProgress: progress => incomingProgress.push(progress),
  });
  assert.equal(receiver.handleMessage(offerMessage(1)), true);
  receiver.close();
  receiver.close();
  assert.deepEqual(incomingProgress.map(progress => progress.status), ["offered", "cancelled"]);
});

test("the completion timeout preserves its remaining budget across suspensions and ignores stale callbacks", async (context) => {
  let now = 100;
  context.mock.method(performance, "now", () => now);
  const originalSetTimeout = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const originalClearTimeout = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  let nextTimerId = 0;
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  const callbacks = new Map<number, () => void>();
  Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: ((callback: () => void, delayMs: number) => {
    const id = ++nextTimerId;
    timers.set(id, { callback, delayMs });
    callbacks.set(id, callback);
    return id;
  }) as typeof setTimeout });
  Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: ((id: number) => { timers.delete(id); }) as typeof clearTimeout });
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  const sender = new ManualFileTransfer(channel.asChannel(), "file-session", "host", { onProgress: value => progress.push(value) });
  try {
    const requestId = sender.sendFile(fakeFile("resume-ack.txt", 1));
    assert.equal(requestId, 1);
    assert.equal(sender.handleMessage(protocolMessage("file_accept", "host", requestId)), true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(messageOfType(channel, "file_finish"));
    const firstTimer = [...timers.entries()].find(([, value]) => value.delayMs === MANUAL_FILE_COMPLETION_TIMEOUT_MS)?.[0];
    assert.ok(firstTimer);

    now += 4_000;
    sender.suspend();
    assert.equal(timers.has(firstTimer), false, "suspension pauses the completion timeout");
    callbacks.get(firstTimer)?.();
    assert.equal(progress.at(-1)?.status, "accepted", "a queued pre-suspension callback cannot fail the transfer");

    now += 60_000;
    sender.resume();
    const resumedTimer = [...timers.entries()].find(([, value]) => value.delayMs === MANUAL_FILE_COMPLETION_TIMEOUT_MS - 4_000)?.[0];
    assert.ok(resumedTimer);
    callbacks.get(firstTimer)?.();
    assert.equal(progress.at(-1)?.status, "accepted", "the stale timer cannot fail a resumed transfer");

    now += 3_000;
    sender.suspend();
    now += 60_000;
    sender.resume();
    const finalTimer = [...timers.entries()].find(([, value]) => value.delayMs === MANUAL_FILE_COMPLETION_TIMEOUT_MS - 7_000)?.[0];
    assert.ok(finalTimer);
    callbacks.get(resumedTimer)?.();
    assert.equal(sender.handleMessage(protocolMessage("file_complete", "host", requestId)), true);
    assert.equal(progress.at(-1)?.status, "completed");
    assert.equal(timers.has(finalTimer), false, "completion clears the current timeout");
    callbacks.get(finalTimer)?.();
    assert.equal(progress.at(-1)?.status, "completed", "no timer may overwrite a completed transfer");
  } finally {
    sender.close();
    if (originalSetTimeout) Object.defineProperty(globalThis, "setTimeout", originalSetTimeout);
    else Reflect.deleteProperty(globalThis, "setTimeout");
    if (originalClearTimeout) Object.defineProperty(globalThis, "clearTimeout", originalClearTimeout);
    else Reflect.deleteProperty(globalThis, "clearTimeout");
  }
});

test("an unanswered outgoing offer expires and releases the single-transfer slot", () => {
  const oldTimer = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const oldClearTimer = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: ((callback: () => void) => {
    const id = ++nextTimer;
    timers.set(id, callback);
    return id;
  }) as typeof setTimeout });
  Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: ((id: number) => { timers.delete(id); }) as typeof clearTimeout });
  try {
    const channel = new FakeDataChannel();
    const progress: ManualFileProgress[] = [];
    const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "host", { onProgress: value => progress.push(value) });
    assert.equal(transfer.sendFile(fakeFile("expires.txt", 1)), 1);
    assert.equal(timers.size, 1);
    timers.get(1)?.();
    assert.deepEqual(progress.map(value => value.status), ["offered", "expired"]);
    assert.equal(transfer.sendFile(fakeFile("retry.txt", 1)), 2, "expiry releases the sender slot for a later manual request");
  } finally {
    if (oldTimer) Object.defineProperty(globalThis, "setTimeout", oldTimer);
    else delete (globalThis as unknown as Record<string, unknown>).setTimeout;
    if (oldClearTimer) Object.defineProperty(globalThis, "clearTimeout", oldClearTimer);
    else delete (globalThis as unknown as Record<string, unknown>).clearTimeout;
  }
});

test("pending file offers preserve their remaining response time across suspension", () => {
  const oldTimer = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const oldClearTimer = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  const oldNow = Date.now;
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  const callbacks = new Map<number, () => void>();
  let nextTimer = 0;
  let now = 1_000;
  Date.now = () => now;
  Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: ((callback: () => void, delayMs: number) => {
    const id = ++nextTimer;
    timers.set(id, { callback, delayMs });
    callbacks.set(id, callback);
    return id;
  }) as typeof setTimeout });
  Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: ((id: number) => { timers.delete(id); }) as typeof clearTimeout });
  try {
    const outgoingProgress: ManualFileProgress[] = [];
    const sender = new ManualFileTransfer(new FakeDataChannel().asChannel(), "file-session", "host", { onProgress: value => outgoingProgress.push(value) });
    assert.equal(sender.sendFile(fakeFile("paused-outgoing.txt", 1)), 1);
    const firstOutgoingTimer = nextTimer;
    now += 10_000;
    sender.suspend();
    callbacks.get(firstOutgoingTimer)?.();
    assert.equal(outgoingProgress.at(-1)?.status, "offered");
    sender.resume();
    const resumedOutgoingTimer = nextTimer;
    assert.equal(timers.get(resumedOutgoingTimer)?.delayMs, MANUAL_FILE_OFFER_TIMEOUT_MS - 10_000);
    callbacks.get(firstOutgoingTimer)?.();
    assert.equal(outgoingProgress.at(-1)?.status, "offered", "a stale timer cannot expire the resumed outgoing offer");
    callbacks.get(resumedOutgoingTimer)?.();
    assert.equal(outgoingProgress.at(-1)?.status, "expired");
    sender.close();

    const incomingProgress: ManualFileProgress[] = [];
    const receiver = new ManualFileTransfer(new FakeDataChannel().asChannel(), "file-session", "controller", { onProgress: value => incomingProgress.push(value) });
    assert.equal(receiver.handleMessage(offerMessage(12)), true);
    const firstIncomingTimer = nextTimer;
    now += 7_500;
    receiver.suspend();
    callbacks.get(firstIncomingTimer)?.();
    assert.equal(incomingProgress.at(-1)?.status, "offered");
    receiver.resume();
    const resumedIncomingTimer = nextTimer;
    assert.equal(timers.get(resumedIncomingTimer)?.delayMs, MANUAL_FILE_OFFER_TIMEOUT_MS - 7_500);
    callbacks.get(firstIncomingTimer)?.();
    assert.equal(incomingProgress.at(-1)?.status, "offered", "a stale timer cannot expire the resumed incoming offer");
    callbacks.get(resumedIncomingTimer)?.();
    assert.equal(incomingProgress.at(-1)?.status, "expired");
    receiver.close();

    const deadlineProgress: ManualFileProgress[] = [];
    const deadlineSender = new ManualFileTransfer(new FakeDataChannel().asChannel(), "file-session", "host", { onProgress: value => deadlineProgress.push(value) });
    assert.equal(deadlineSender.sendFile(fakeFile("deadline.txt", 1)), 1);
    const deadlineTimer = nextTimer;
    now += MANUAL_FILE_OFFER_TIMEOUT_MS;
    deadlineSender.suspend();
    callbacks.get(deadlineTimer)?.();
    deadlineSender.resume();
    assert.equal(deadlineProgress.at(-1)?.status, "expired", "an offer already at its deadline expires on resume instead of getting stuck");
    deadlineSender.close();
  } finally {
    Date.now = oldNow;
    if (oldTimer) Object.defineProperty(globalThis, "setTimeout", oldTimer);
    else Reflect.deleteProperty(globalThis, "setTimeout");
    if (oldClearTimer) Object.defineProperty(globalThis, "clearTimeout", oldClearTimer);
    else Reflect.deleteProperty(globalThis, "clearTimeout");
  }
});

test("file metadata enforces UTF-8 basename, MIME, size, and request bounds", () => {
  const channel = new FakeDataChannel();
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "host");
  const invalidFiles = [
    fakeFile("", 1),
    fakeFile("../secret.txt", 1),
    fakeFile("C:\\secret.txt", 1),
    fakeFile("CON.txt", 1),
    fakeFile("name.", 1),
    fakeFile("a".repeat(MAX_MANUAL_FILE_NAME_BYTES + 1), 1),
    fakeFile("💡".repeat(64), 1),
    fakeFile("\ud800", 1),
    fakeFile("mime.txt", 1, "x".repeat(MAX_MANUAL_FILE_MIME_TYPE_CHARS + 1)),
    fakeFile("empty.txt", 0),
    fakeFile("oversized.txt", MAX_MANUAL_FILE_BYTES + 1),
  ];
  for (const file of invalidFiles) assert.equal(transfer.sendFile(file), undefined);
  assert.equal(transfer.sendFile(fakeFile("é".repeat(127) + "a", MAX_MANUAL_FILE_BYTES, "x".repeat(MAX_MANUAL_FILE_MIME_TYPE_CHARS))), 1);
  const offer = messageOfType(channel, "file_offer");
  assert.equal(offer?.size, MAX_MANUAL_FILE_BYTES);
  assert.equal(offer?.mimeType, "x".repeat(MAX_MANUAL_FILE_MIME_TYPE_CHARS));

  const receiver = new ManualFileTransfer(new FakeDataChannel().asChannel(), "file-session", "controller");
  const invalidOffers = [
    offerMessage(0),
    offerMessage(2_147_483_648),
    offerMessage(1, { name: ".." }),
    offerMessage(1, { name: "💡".repeat(64) }),
    offerMessage(1, { mimeType: "x".repeat(MAX_MANUAL_FILE_MIME_TYPE_CHARS + 1) }),
    offerMessage(1, { size: 0 }),
    offerMessage(1, { size: MAX_MANUAL_FILE_BYTES + 1 }),
  ];
  for (const offer of invalidOffers) assert.equal(receiver.handleMessage(offer), false);
  assert.equal(receiver.handleMessage(offerMessage(1, { name: "n".repeat(MAX_MANUAL_FILE_NAME_BYTES), mimeType: "x".repeat(MAX_MANUAL_FILE_MIME_TYPE_CHARS), size: MAX_MANUAL_FILE_BYTES })), true);
  receiver.close();
  transfer.close();
});

test("decline and both-side cancellation are explicit and stale IDs are ignored", () => {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  const senderStatuses: string[] = [];
  const receiverStatuses: string[] = [];
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", { onProgress: progress => senderStatuses.push(progress.status) });
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", { onProgress: progress => receiverStatuses.push(progress.status) });

  const declinedId = sender.sendFile(fakeFile("decline.txt", 1));
  assert.equal(receiver.handleMessage(JSON.stringify(jsonMessages(senderChannel)[0])), true);
  assert.equal(receiver.decline(declinedId as number), true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_decline"))), true);
  assert.equal(senderStatuses.at(-1), "declined");

  const incomingCancelId = sender.sendFile(fakeFile("incoming-cancel.txt", 1));
  const secondOffer = jsonMessages(senderChannel).find(message => message.requestId === incomingCancelId && message.type === "file_offer");
  assert.equal(receiver.handleMessage(JSON.stringify(secondOffer)), true);
  assert.equal(receiver.accept(incomingCancelId as number), true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_accept"))), true);
  assert.equal(receiver.cancel(incomingCancelId as number), true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_cancel"))), true);
  assert.equal(receiverStatuses.at(-1), "cancelled");
  assert.equal(senderStatuses.at(-1), "cancelled");
  assert.equal(sender.handleMessage(protocolMessage("file_cancel", "host", 999)), false);

  const senderCancelId = sender.sendFile(fakeFile("sender-cancel.txt", 1));
  const thirdOffer = jsonMessages(senderChannel).find(message => message.requestId === senderCancelId && message.type === "file_offer");
  assert.equal(receiver.handleMessage(JSON.stringify(thirdOffer)), true);
  assert.equal(sender.cancel(senderCancelId as number), true);
  assert.equal(receiver.handleMessage(JSON.stringify(messageOfType(senderChannel, "file_cancel"))), true);
  assert.equal(receiverStatuses.at(-1), "cancelled");
  assert.equal(sender.cancel(senderCancelId as number), false);
  sender.close();
  receiver.close();
});

test("a receiver can request a fresh resend without exposing file content or reusing the old transfer", () => {
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  const resendRequests: ManualFileOffer[] = [];
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", {
    onResendRequest: offer => resendRequests.push(offer),
  });
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller");

  const requestId = sender.sendFile(fakeFile("retry.txt", 5, "text/plain"));
  assert.equal(requestId, 1);
  const offer = messageOfType(senderChannel, "file_offer");
  assert.equal(receiver.handleMessage(JSON.stringify(offer)), true);
  assert.equal(receiver.cancel(requestId as number), true);
  assert.equal(sender.handleMessage(JSON.stringify(messageOfType(receiverChannel, "file_cancel"))), true);

  const retryOffer: ManualFileOffer = { requestId: requestId as number, requester: "host", name: "retry.txt", mimeType: "text/plain", size: 5 };
  assert.equal(receiver.requestResend(retryOffer), true);
  const resendMessage = messageOfType(receiverChannel, "file_resend_request");
  assert.deepEqual(resendMessage, { type: "file_resend_request", sessionToken: "file-session", requester: "host", requestId: 1, name: "retry.txt", mimeType: "text/plain", size: 5 });
  assert.equal(senderChannel.sent.some(data => data instanceof ArrayBuffer), false, "a resend request never contains file bytes");
  assert.equal(sender.handleMessage(JSON.stringify(resendMessage)), true);
  assert.deepEqual(resendRequests, [retryOffer]);

  assert.equal(sender.sendFile(fakeFile("replacement.txt", 3, "text/plain")), 2, "the sender must explicitly select and submit a replacement file");
  sender.close();
  receiver.close();
});

test("requester role separates colliding IDs in simultaneous opposite-direction transfers", async () => {
  const hostChannel = new FakeDataChannel();
  const controllerChannel = new FakeDataChannel();
  const hostReceived: ManualReceivedFile[] = [];
  const controllerReceived: ManualReceivedFile[] = [];
  const host = new ManualFileTransfer(hostChannel.asChannel(), "file-session", "host", { onReceived: file => { hostReceived.push(file); } });
  const controller = new ManualFileTransfer(controllerChannel.asChannel(), "file-session", "controller", { onReceived: file => { controllerReceived.push(file); } });

  const hostRequestId = host.sendFile(fakeFile("host.txt", 1, "text/plain", 0x48));
  const controllerRequestId = controller.sendFile(fakeFile("controller.txt", 1, "text/plain", 0x43));
  assert.equal(hostRequestId, 1);
  assert.equal(controllerRequestId, 1);
  assert.equal(host.handleMessage(JSON.stringify(messageOfType(controllerChannel, "file_offer"))), true);
  assert.equal(controller.handleMessage(JSON.stringify(messageOfType(hostChannel, "file_offer"))), true);
  assert.equal(host.accept(controllerRequestId as number), true);
  assert.equal(controller.accept(hostRequestId as number), true);
  const hostAcceptsControllerOffer = jsonMessages(hostChannel).find(message => message.type === "file_accept");
  const controllerAcceptsHostOffer = jsonMessages(controllerChannel).find(message => message.type === "file_accept");
  assert.equal(hostAcceptsControllerOffer?.requester, "controller");
  assert.equal(controllerAcceptsHostOffer?.requester, "host");
  assert.equal(host.handleMessage(JSON.stringify(controllerAcceptsHostOffer)), true);
  assert.equal(controller.handleMessage(JSON.stringify(hostAcceptsControllerOffer)), true);

  await waitFor(() => messageOfType(hostChannel, "file_finish") !== undefined && messageOfType(controllerChannel, "file_finish") !== undefined);
  const hostChunk = hostChannel.sent.find((data): data is ArrayBuffer => data instanceof ArrayBuffer);
  const controllerChunk = controllerChannel.sent.find((data): data is ArrayBuffer => data instanceof ArrayBuffer);
  assert.ok(hostChunk);
  assert.ok(controllerChunk);
  assert.equal(controller.handleMessage(hostChunk), true);
  assert.equal(controller.handleMessage(JSON.stringify(messageOfType(hostChannel, "file_finish"))), true);
  assert.equal(host.handleMessage(controllerChunk), true);
  assert.equal(host.handleMessage(JSON.stringify(messageOfType(controllerChannel, "file_finish"))), true);
  await waitFor(() => messageOfType(hostChannel, "file_complete") !== undefined && messageOfType(controllerChannel, "file_complete") !== undefined);
  assert.equal(await hostReceived[0].blob.text(), "C");
  assert.equal(await controllerReceived[0].blob.text(), "H");
  assert.equal(host.handleMessage(JSON.stringify(messageOfType(controllerChannel, "file_complete"))), true);
  assert.equal(controller.handleMessage(JSON.stringify(messageOfType(hostChannel, "file_complete"))), true);
  host.close();
  controller.close();
});

test("direction-scoped cancel does not cancel a local outgoing transfer with the same request id", () => {
  const hostChannel = new FakeDataChannel();
  const controllerChannel = new FakeDataChannel();
  const host = new ManualFileTransfer(hostChannel.asChannel(), "file-session", "host");
  const controller = new ManualFileTransfer(controllerChannel.asChannel(), "file-session", "controller");
  const hostRequestId = host.sendFile(fakeFile("host.txt", 1));
  controller.sendFile(fakeFile("controller.txt", 1));
  assert.equal(hostRequestId, 1);
  assert.equal(host.handleMessage(JSON.stringify(messageOfType(controllerChannel, "file_offer"))), true);
  assert.equal(controller.handleMessage(JSON.stringify(messageOfType(hostChannel, "file_offer"))), true);
  assert.equal(host.cancel(hostRequestId as number, "controller"), true);
  assert.equal(messageOfType(hostChannel, "file_cancel")?.requester, "controller");
  assert.equal(controller.accept(hostRequestId as number), true);
  assert.equal(host.handleMessage(JSON.stringify(messageOfType(controllerChannel, "file_accept"))), true);
  host.close();
  controller.close();
});

test("application refusal fails the receive instead of acknowledging an unretained Blob", () => {
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  let receivedCount = 0;
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "controller", {
    onProgress: item => progress.push(item),
    onReceived: () => { receivedCount++; return false; },
  });
  assert.equal(transfer.handleMessage(offerMessage(1, { size: 1 })), true);
  assert.equal(transfer.accept(1), true);
  assert.equal(transfer.handleMessage(new ArrayBuffer(1)), true);
  assert.equal(transfer.handleMessage(protocolMessage("file_finish", "host", 1)), false);
  assert.equal(receivedCount, 1);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.ok(messageOfType(channel, "file_cancel"));
  assert.equal(messageOfType(channel, "file_cancel")?.reason, "receiver_not_retained");
  assert.equal(messageOfType(channel, "file_complete"), undefined);
  assert.equal(transfer.handleMessage(offerMessage(2, { size: 1 })), true, "the rejected receive releases its active slot");
  transfer.close();
});

test("application receive-handler exceptions fail and release the incoming transfer", () => {
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "controller", {
    onProgress: item => progress.push(item),
    onReceived: () => { throw new Error("retention failed"); },
  });
  assert.equal(transfer.handleMessage(offerMessage(1, { size: 1 })), true);
  assert.equal(transfer.accept(1), true);
  assert.equal(transfer.handleMessage(new ArrayBuffer(1)), true);
  assert.equal(transfer.handleMessage(protocolMessage("file_finish", "host", 1)), false);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.ok(messageOfType(channel, "file_cancel"));
  assert.equal(messageOfType(channel, "file_complete"), undefined);
  assert.equal(transfer.handleMessage(offerMessage(2, { size: 1 })), true);
  transfer.close();
});

test("missing receive handler does not acknowledge an unretained file", () => {
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "controller", {
    onProgress: item => progress.push(item),
  });
  assert.equal(transfer.handleMessage(offerMessage(1, { size: 1 })), true);
  assert.equal(transfer.accept(1), true);
  assert.equal(transfer.handleMessage(new ArrayBuffer(1)), true);
  assert.equal(transfer.handleMessage(protocolMessage("file_finish", "host", 1)), false);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.ok(messageOfType(channel, "file_cancel"));
  assert.equal(messageOfType(channel, "file_complete"), undefined);
  transfer.close();
});

test("sender reports a receiver retention rejection as a failed manual retry", () => {
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  const sender = new ManualFileTransfer(channel.asChannel(), "file-session", "host", {
    onProgress: item => progress.push(item),
  });
  const requestId = sender.sendFile(fakeFile("outgoing.txt", 1));

  assert.equal(requestId, 1);
  assert.equal(sender.handleMessage(protocolMessage("file_cancel", "host", requestId as number, { reason: "receiver_not_retained" })), true);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.equal(progress.at(-1)?.failureReason, "receiver_not_retained");
  sender.close();
});

test("sending polls backpressure and never queues more than 64 KiB", async () => {
  const channel = new FakeDataChannel(MANUAL_FILE_BUFFER_LIMIT_BYTES - 4_096);
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "host");
  const requestId = transfer.sendFile(fakeFile("buffered.bin", MANUAL_FILE_CHUNK_BYTES));
  assert.equal(requestId, 1);
  assert.equal(transfer.handleMessage(protocolMessage("file_accept", "host", requestId as number)), true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(channel.sent.some(data => data instanceof ArrayBuffer), false);
  channel.bufferedAmount = 0;
  await waitFor(() => messageOfType(channel, "file_finish") !== undefined);
  const chunks = channel.sent.filter((data): data is ArrayBuffer => data instanceof ArrayBuffer);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].byteLength, MANUAL_FILE_CHUNK_BYTES);
  assert.ok(channel.maxBufferedAmount <= MANUAL_FILE_BUFFER_LIMIT_BYTES);
  transfer.close();
});

test("coalesces intermediate sending progress and preserves exact terminal bytes", async () => {
  const fileSize = 512 * 1024 + 1;
  const senderChannel = new FakeDataChannel();
  const receiverChannel = new FakeDataChannel();
  const senderProgress: ManualFileProgress[] = [];
  const receiverProgress: ManualFileProgress[] = [];
  const sender = new ManualFileTransfer(senderChannel.asChannel(), "file-session", "host", { onProgress: progress => senderProgress.push(progress) });
  const receiver = new ManualFileTransfer(receiverChannel.asChannel(), "file-session", "controller", {
    onProgress: progress => receiverProgress.push(progress),
    onReceived: () => {},
  });

  const requestId = sender.sendFile(fakeFile("large.bin", fileSize));
  assert.equal(requestId, 1);
  const offer = messageOfType(senderChannel, "file_offer");
  assert.ok(offer);
  assert.equal(receiver.handleMessage(JSON.stringify(offer)), true);
  assert.equal(receiver.accept(requestId), true);
  const accept = messageOfType(receiverChannel, "file_accept");
  assert.ok(accept);
  assert.equal(sender.handleMessage(JSON.stringify(accept)), true);

  const drainBuffer = setInterval(() => { senderChannel.bufferedAmount = 0; }, 1);
  try {
    await waitFor(() => messageOfType(senderChannel, "file_finish") !== undefined);
  } finally {
    clearInterval(drainBuffer);
  }

  const chunks = senderChannel.sent.filter((data): data is ArrayBuffer => data instanceof ArrayBuffer);
  assert.equal(chunks.length, Math.ceil(fileSize / MANUAL_FILE_CHUNK_BYTES));
  for (const chunk of chunks) assert.equal(receiver.handleMessage(chunk), true);
  const finish = messageOfType(senderChannel, "file_finish");
  assert.ok(finish);
  assert.equal(receiver.handleMessage(JSON.stringify(finish)), true);
  await waitFor(() => messageOfType(receiverChannel, "file_complete") !== undefined);
  const complete = messageOfType(receiverChannel, "file_complete");
  assert.ok(complete);
  assert.equal(sender.handleMessage(JSON.stringify(complete)), true);

  const outgoingSending = senderProgress.filter(progress => progress.status === "sending");
  const incomingSending = receiverProgress.filter(progress => progress.status === "sending");
  const expectedProgressBytes = [MANUAL_FILE_CHUNK_BYTES, 256 * 1024, 512 * 1024, fileSize];
  assert.ok(outgoingSending.length < chunks.length);
  assert.deepEqual(outgoingSending.map(progress => progress.transferredBytes), expectedProgressBytes);
  assert.deepEqual(incomingSending.map(progress => progress.transferredBytes), expectedProgressBytes);
  assert.equal(senderProgress.at(-1)?.status, "completed");
  assert.equal(senderProgress.at(-1)?.transferredBytes, fileSize);
  assert.equal(receiverProgress.at(-1)?.status, "completed");
  assert.equal(receiverProgress.at(-1)?.transferredBytes, fileSize);

  sender.close();
  receiver.close();
});

test("deferred control responses are deduplicated and bounded under backpressure", async () => {
  const channel = new FakeDataChannel(MANUAL_FILE_BUFFER_LIMIT_BYTES);
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "controller");
  assert.equal(transfer.handleMessage(offerMessage(1)), true);
  for (let requestId = 2; requestId < 102; requestId++) {
    assert.equal(transfer.handleMessage(offerMessage(requestId)), true);
    assert.equal(transfer.handleMessage(offerMessage(requestId)), true);
  }
  channel.bufferedAmount = 0;
  await waitFor(() => jsonMessages(channel).some(message => message.type === "file_decline"));
  await new Promise(resolve => setTimeout(resolve, 40));
  const declines = jsonMessages(channel).filter(message => message.type === "file_decline");
  assert.ok(declines.length > 0);
  assert.ok(declines.length <= 32);
  assert.equal(new Set(declines.map(message => message.requestId)).size, declines.length);
  transfer.close();
});

test("rejects malformed chunks and short finish without delivering a partial Blob", () => {
  const channel = new FakeDataChannel();
  const progress: ManualFileProgress[] = [];
  const received: ManualReceivedFile[] = [];
  const transfer = new ManualFileTransfer(channel.asChannel(), "file-session", "controller", {
    onProgress: item => progress.push(item),
    onReceived: file => { received.push(file); },
  });

  assert.equal(transfer.handleMessage(offerMessage(1, { size: MANUAL_FILE_CHUNK_BYTES + 1 })), true);
  assert.equal(transfer.accept(1), true);
  const fullChunk = new ArrayBuffer(MANUAL_FILE_CHUNK_BYTES);
  assert.equal(transfer.handleMessage(fullChunk), true);
  assert.equal(transfer.handleMessage(new ArrayBuffer(2)), false);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.equal(received.length, 0);

  assert.equal(transfer.handleMessage(offerMessage(2, { size: MANUAL_FILE_CHUNK_BYTES + 1 })), true);
  assert.equal(transfer.accept(2), true);
  assert.equal(transfer.handleMessage(new ArrayBuffer(MANUAL_FILE_CHUNK_BYTES)), true);
  assert.equal(transfer.handleMessage(protocolMessage("file_finish", "host", 2)), false);
  assert.equal(progress.at(-1)?.status, "failed");
  assert.equal(received.length, 0);
  transfer.close();
});
