import assert from "node:assert/strict";
import test from "node:test";
import { ClipboardSyncPoller } from "./clipboardSync.ts";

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
