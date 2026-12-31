import assert from "node:assert/strict";
import test from "node:test";
import { ClipboardSyncPoller, clipboardTextSupportAfterConnection, shouldResetClipboardConsent, shouldRunClipboardSync } from "./clipboardSync.ts";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test("clipboard capability remains available across recoverable connection states and clears on terminal loss", () => {
  assert.equal(clipboardTextSupportAfterConnection(true, "recovering"), true);
  assert.equal(clipboardTextSupportAfterConnection(true, "connected"), true);
  assert.equal(clipboardTextSupportAfterConnection(false, "connected"), false, "connection readiness does not invent a capability before it is advertised");
  assert.equal(clipboardTextSupportAfterConnection(true, "failed"), false);
});

test("clipboard auto-sync consent is scoped to one session identity",()=>{
  assert.equal(shouldResetClipboardConsent("session-a","session-a"),false);
  assert.equal(shouldResetClipboardConsent("session-a","session-b"),true);
  assert.equal(shouldResetClipboardConsent("session-a",undefined),true);
  assert.equal(shouldResetClipboardConsent(undefined,"session-b"),true);
});

test("clipboard synchronization requires explicit enablement, support, visibility, and window focus", () => {
  assert.equal(shouldRunClipboardSync(true, true, true, true), true);
  assert.equal(shouldRunClipboardSync(false, true, true, true), false);
  assert.equal(shouldRunClipboardSync(true, false, true, true), false);
  assert.equal(shouldRunClipboardSync(true, true, false, true), false);
  assert.equal(shouldRunClipboardSync(true, true, true, false), false);
});

test("sync poller sends a changed non-empty clipboard only once", async () => {
  let clipboard = "first";
  const sent: string[] = [];
  const statuses: string[] = [];
  const poller = new ClipboardSyncPoller({
    read: async () => clipboard,
    send: text => { sent.push(text); return sent.length; },
    onStatus: status => statuses.push(status),
  });
  poller.start();
  await poller.pollNow();
  clipboard = "second";
  await poller.pollNow();
  await poller.pollNow();
  poller.stop();
  assert.deepEqual(sent, ["first", "second"]);
  assert.deepEqual(statuses.filter(status => status === "synced"), ["synced", "synced"]);
});

test("sync poller leaves an unsent change eligible after transport backpressure", async () => {
  let attempts = 0;
  const statuses: string[] = [];
  const poller = new ClipboardSyncPoller({
    read: async () => "retry me",
    send: () => ++attempts < 2 ? undefined : 7,
    onStatus: status => statuses.push(status),
  });
  poller.start();
  await poller.pollNow();
  await poller.pollNow();
  poller.stop();
  assert.equal(attempts, 2);
  assert.deepEqual(statuses.filter(status => status === "waiting" || status === "synced"), ["waiting", "synced"]);
});

test("sync poller does not send empty or over-limit text", async () => {
  let clipboard = "";
  const sent: string[] = [];
  const statuses: string[] = [];
  const poller = new ClipboardSyncPoller({
    read: async () => clipboard,
    send: text => { sent.push(text); return 1; },
    onStatus: status => statuses.push(status),
  });
  poller.start();
  await poller.pollNow();
  clipboard = "x".repeat(4_097);
  await poller.pollNow();
  poller.stop();
  assert.deepEqual(sent, []);
  assert.deepEqual(statuses.filter(status => status === "empty" || status === "too_large"), ["empty", "too_large"]);
});

test("ignored remote text is not echoed back", async () => {
  let clipboard = "local";
  const sent: string[] = [];
  const poller = new ClipboardSyncPoller({
    read: async () => clipboard,
    send: text => { sent.push(text); return 1; },
  });
  poller.start();
  await poller.pollNow();
  clipboard = "from remote";
  poller.ignoreText(clipboard);
  await poller.pollNow();
  poller.stop();
  assert.deepEqual(sent, ["local"]);
});

test("a clipboard read from before background pause cannot send after resume", async () => {
  const staleRead = deferred<string>();
  const resumedRead = deferred<string>();
  const reads = [staleRead.promise, resumedRead.promise];
  const sent: string[] = [];
  const statuses: string[] = [];
  const poller = new ClipboardSyncPoller({
    read: () => reads.shift() ?? Promise.resolve("unexpected"),
    send: text => { sent.push(text); return sent.length; },
    onStatus: status => statuses.push(status),
  });

  poller.start();
  const stalePoll = poller.pollNow();
  poller.stop();
  poller.start();
  const resumedPoll = poller.pollNow();
  resumedRead.resolve("current clipboard");
  await resumedPoll;
  staleRead.resolve("clipboard from before pause");
  await stalePoll;

  assert.deepEqual(sent, ["current clipboard"]);
  assert.deepEqual(statuses.filter(status => status === "synced"), ["synced"]);
  poller.stop();
});

test("a replacement poller skips unchanged text after a temporary transport pause but sends later changes", async () => {
  let clipboard = "already sent";
  const sent: string[] = [];
  const first = new ClipboardSyncPoller({
    read: async () => clipboard,
    send: text => { sent.push(text); return sent.length; },
  });
  first.start();
  await first.pollNow();
  const observedText = first.getLastObservedText();
  first.stop();

  const resumed = new ClipboardSyncPoller({
    read: async () => clipboard,
    send: text => { sent.push(text); return sent.length; },
  });
  if (observedText !== undefined) resumed.ignoreText(observedText);
  resumed.start();
  await resumed.pollNow();
  assert.deepEqual(sent, ["already sent"], "the same clipboard content is not repeated after resuming a transiently interrupted sync");

  clipboard = "new after resume";
  await resumed.pollNow();
  assert.deepEqual(sent, ["already sent", "new after resume"], "a real clipboard change remains eligible");
  resumed.stop();
});

test("a stale clipboard read error does not replace resumed sync status", async () => {
  const staleRead = deferred<string>();
  const resumedRead = deferred<string>();
  const reads = [staleRead.promise, resumedRead.promise];
  const statuses: string[] = [];
  const poller = new ClipboardSyncPoller({
    read: () => reads.shift() ?? Promise.resolve("unexpected"),
    send: () => 1,
    onStatus: status => statuses.push(status),
  });

  poller.start();
  const stalePoll = poller.pollNow();
  poller.stop();
  poller.start();
  const resumedPoll = poller.pollNow();
  resumedRead.resolve("current clipboard");
  await resumedPoll;
  staleRead.reject(new Error("stale read failure"));
  await stalePoll;

  assert.deepEqual(statuses.filter(status => status === "unavailable"), []);
  assert.deepEqual(statuses.filter(status => status === "synced"), ["synced"]);
  poller.stop();
});
