import assert from "node:assert/strict";
import test from "node:test";
import { switchHostDisplay, type HostDisplayCapture, type HostDisplaySwitchPeer, type SelectedHostDisplay } from "./hostDisplaySwitch.ts";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function immediatePeer(): HostDisplaySwitchPeer {
  return {
    async switchDisplay<Result>(prepare: () => Promise<{ stream: MediaStream; displayEpoch: number; result: Result }>): Promise<Result> {
      return (await prepare()).result;
    },
  };
}

function syntheticCapture(events: string[], name: string): HostDisplayCapture {
  return {
    stream: {} as MediaStream,
    stop: () => { events.push(`${name}.stop`); },
    setFrameRate: fps => { events.push(`${name}.rate:${fps}`); },
  };
}

test("peer suspends input before preparation stops old capture", async () => {
  const events: string[] = [];
  const peerSuspended = deferred<void>();
  const allowPreparation = deferred<void>();
  const peer: HostDisplaySwitchPeer = {
    async switchDisplay<Result>(prepare: () => Promise<{ stream: MediaStream; displayEpoch: number; result: Result }>): Promise<Result> {
      events.push("peer.suspended");
      peerSuspended.resolve();
      await allowPreparation.promise;
      return (await prepare()).result;
    },
  };
  const pending = switchHostDisplay({
    peer,
    isLive: () => true,
    stopCapture: () => { events.push("old.stop"); },
    selectDisplay: async () => { events.push("display.select"); return { inputEpoch: 3 }; },
    startCapture: async () => { events.push("new.start"); return syntheticCapture(events, "new"); },
    adoptCapture: () => { events.push("new.adopt"); },
  });

  await peerSuspended.promise;
  assert.deepEqual(events, ["peer.suspended"], "old capture remains running until the peer invokes preparation");
  allowPreparation.resolve();
  await pending;
  assert.deepEqual(events, ["peer.suspended", "old.stop", "display.select", "new.start", "new.rate:5", "new.adopt"]);
});

test("old capture stops before native selection and replacement capture starts afterward", async () => {
  const events: string[] = [];
  await switchHostDisplay({
    peer: immediatePeer(),
    isLive: () => true,
    stopCapture: () => { events.push("old.stop"); },
    selectDisplay: async () => { events.push("display.select"); return { inputEpoch: 4 }; },
    startCapture: async () => { events.push("new.start"); return syntheticCapture(events, "new"); },
    adoptCapture: () => { events.push("new.adopt"); },
  });
  assert.deepEqual(events.slice(0, 3), ["old.stop", "display.select", "new.start"]);
});

test("capture_busy retries wait explicitly before accepting the selected display", async () => {
  const events: string[] = [];
  const waitDurations: number[] = [];
  let selectionAttempts = 0;
  await switchHostDisplay({
    peer: immediatePeer(),
    isLive: () => true,
    stopCapture: () => undefined,
    selectDisplay: async () => {
      selectionAttempts += 1;
      if (selectionAttempts === 1) throw "capture_busy";
      if (selectionAttempts === 2) throw new Error("capture_busy");
      return { inputEpoch: 5 };
    },
    startCapture: async () => syntheticCapture(events, "new"),
    adoptCapture: () => undefined,
    wait: async milliseconds => { waitDurations.push(milliseconds); },
  });
  assert.equal(selectionAttempts, 3);
  assert.deepEqual(waitDurations, [100, 100]);
});

test("capture_busy retries stop at the configured attempt bound", async () => {
  let selectionAttempts = 0;
  let waits = 0;
  let captureStarts = 0;
  await assert.rejects(switchHostDisplay({
    peer: immediatePeer(),
    isLive: () => true,
    stopCapture: () => undefined,
    selectDisplay: async () => {
      selectionAttempts += 1;
      throw new Error("capture_busy");
    },
    startCapture: async () => { captureStarts += 1; return syntheticCapture([], "new"); },
    adoptCapture: () => undefined,
    wait: async () => { waits += 1; },
  }), error => error instanceof Error && error.message === "capture_busy");
  assert.equal(selectionAttempts, 21);
  assert.equal(waits, 20);
  assert.equal(captureStarts, 0);
});

test("native selection errors other than capture_busy do not retry", async () => {
  const failure = new Error("display_denied");
  let selectionAttempts = 0;
  let waits = 0;
  await assert.rejects(switchHostDisplay({
    peer: immediatePeer(),
    isLive: () => true,
    stopCapture: () => undefined,
    selectDisplay: async () => { selectionAttempts += 1; throw failure; },
    startCapture: async () => syntheticCapture([], "new"),
    adoptCapture: () => undefined,
    wait: async () => { waits += 1; },
  }), error => error === failure);
  assert.equal(selectionAttempts, 1);
  assert.equal(waits, 0);
});

test("cancelled sessions stop a late capture and never adopt it", async () => {
  const events: string[] = [];
  const lateCapture = deferred<HostDisplayCapture>();
  let live = true;
  let adopted = false;
  const captureStarting = deferred<void>();
  const switching = switchHostDisplay({
    peer: immediatePeer(),
    isLive: () => live,
    stopCapture: () => { events.push("old.stop"); },
    selectDisplay: async () => ({ inputEpoch: 6 }),
    startCapture: () => { captureStarting.resolve(); return lateCapture.promise; },
    adoptCapture: () => { adopted = true; },
  });
  await captureStarting.promise;
  live = false;
  lateCapture.resolve(syntheticCapture(events, "late"));
  await assert.rejects(switching, { message: "display_session_unavailable" });
  assert.deepEqual(events, ["old.stop", "late.stop"]);
  assert.equal(adopted, false);
});

const invalidDisplayEpochs: Array<{ label: string; value: unknown }> = [
  { label: "missing", value: undefined },
  { label: "zero", value: 0 },
  { label: "negative", value: -1 },
  { label: "fractional", value: 1.5 },
  { label: "beyond the native 32-bit epoch", value: 0x1_0000_0000 },
  { label: "unsafe integer", value: Number.MAX_SAFE_INTEGER + 1 },
  { label: "not a number", value: Number.NaN },
];

for (const { label, value } of invalidDisplayEpochs) {
  test(`invalid ${label} inputEpoch is rejected before starting replacement capture`, async () => {
    let captureStarts = 0;
    const display = { inputEpoch: value } as SelectedHostDisplay;
    await assert.rejects(switchHostDisplay({
      peer: immediatePeer(),
      isLive: () => true,
      stopCapture: () => undefined,
      selectDisplay: async () => display,
      startCapture: async () => { captureStarts += 1; return syntheticCapture([], "new"); },
      adoptCapture: () => undefined,
    }), { message: "invalid_display_epoch" });
    assert.equal(captureStarts, 0);
  });
}

test("valid uint32 inputEpoch is accepted with a throttled and adopted replacement", async () => {
  const events: string[] = [];
  const selectedDisplay = { id: "native-id-not-forwarded", name: "Office", width: 2560, height: 1440, isPrimary: false, inputEpoch: 0xffff_ffff };
  const capture = syntheticCapture(events, "new");
  let preparedStream: MediaStream | undefined;
  let preparedEpoch: number | undefined;
  let preparedSharedDisplay: unknown;
  const peer: HostDisplaySwitchPeer = {
    async switchDisplay<Result>(prepare: () => Promise<{ stream: MediaStream; displayEpoch: number; result: Result }>): Promise<Result> {
      const prepared = await prepare();
      preparedStream = prepared.stream;
      preparedEpoch = prepared.displayEpoch;
      preparedSharedDisplay = (prepared as { sharedDisplay?: unknown }).sharedDisplay;
      return prepared.result;
    },
  };
  const result = await switchHostDisplay({
    peer,
    isLive: () => true,
    stopCapture: () => { events.push("old.stop"); },
    selectDisplay: async () => selectedDisplay,
    startCapture: async () => capture,
    adoptCapture: adoptedCapture => {
      assert.equal(adoptedCapture, capture);
      assert.deepEqual(events, ["old.stop", "new.rate:5"], "apply the renegotiation frame-rate cap before adopting capture");
      events.push("new.adopt");
    },
  });
  assert.equal(result, selectedDisplay);
  assert.equal(preparedStream, capture.stream);
  assert.equal(preparedEpoch, 0xffff_ffff);
  assert.deepEqual(preparedSharedDisplay,{name:"Office",width:2560,height:1440,isPrimary:false});
  assert.deepEqual(events, ["old.stop", "new.rate:5", "new.adopt"]);
});
