import assert from "node:assert/strict";
import test from "node:test";
import { dispatchCodeAssistHostMessage } from "./codeAssistHostSignals.ts";
import type { HostPeer, SignalMessage } from "./webrtc.ts";

function createPeer(received: SignalMessage[]): Pick<HostPeer, "handleSignal"> {
  return {
    handleSignal: async message => { received.push(message); },
  };
}

function message(type: string, sessionId = "active-session"): SignalMessage {
  return { type: type as SignalMessage["type"], sessionId, ts: 1, payload: { marker: type } };
}

for (const type of ["offer", "answer", "ice"] as const) {
  test(`dispatches ${type} signaling to the active one-time-code peer`, () => {
    const received: SignalMessage[] = [];
    const ended: string[] = [];
    const activate = { count: 0 };

    dispatchCodeAssistHostMessage(message(type), "active-session", createPeer(received), () => activate.count++, reason => ended.push(reason));

    assert.deepEqual(received.map(item => item.type), [type]);
    assert.deepEqual(ended, []);
    assert.equal(activate.count, 0);
  });
}

test("ignores signaling for a different session", () => {
  const received: SignalMessage[] = [];
  const ended: string[] = [];
  const activate = { count: 0 };

  dispatchCodeAssistHostMessage(message("answer", "other-session"), "active-session", createPeer(received), () => activate.count++, reason => ended.push(reason));

  assert.deepEqual(received, []);
  assert.deepEqual(ended, []);
  assert.equal(activate.count, 0);
});

test("activates on ping only before a peer exists", () => {
  const ended: string[] = [];
  const activate = { count: 0 };

  dispatchCodeAssistHostMessage(message("ping"), "active-session", undefined, () => activate.count++, reason => ended.push(reason));
  dispatchCodeAssistHostMessage(message("ping"), "active-session", createPeer([]), () => activate.count++, reason => ended.push(reason));

  assert.equal(activate.count, 1);
  assert.deepEqual(ended, []);
});

for (const type of ["disconnect", "expired", "rejected"] as const) {
  test(`${type} ends the active one-time-code session`, () => {
    const ended: string[] = [];

    dispatchCodeAssistHostMessage(message(type), "active-session", undefined, () => {}, reason => ended.push(reason));

    assert.deepEqual(ended, ["ended"]);
  });
}

test("peer_suspended ends the one-time-code session fail-closed", () => {
  const ended: string[] = [];

  dispatchCodeAssistHostMessage(message("peer_suspended"), "active-session", createPeer([]), () => {}, reason => ended.push(reason));

  assert.deepEqual(ended, ["suspended"]);
});

for (const [label, data] of [
  ["invalid JSON", "{"],
  ["null", null],
  ["array", []],
  ["missing message type", { sessionId: "active-session" }],
] as const) {
  test(`fails closed on ${label}`, () => {
    const ended: string[] = [];

    dispatchCodeAssistHostMessage(data, "active-session", undefined, () => {}, reason => ended.push(reason));

    assert.deepEqual(ended, ["invalid"]);
  });
}
