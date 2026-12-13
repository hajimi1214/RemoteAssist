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
  return {
    type: type as SignalMessage["type"],
    sessionId,
    ts: 1,
    peerConnected: type === "peer_suspended" ? false : type === "peer_ready" || type === "peer_resumed" ? true : undefined,
    payload: { marker: type },
  };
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
  test(`terminal host event ${type} preserves its reason without forwarding payload`, () => {
    const ended: string[] = [];
    const received: SignalMessage[] = [];
    let activate = 0;

    dispatchCodeAssistHostMessage(message(type), "active-session", createPeer(received), () => activate++, reason => ended.push(reason));

    assert.deepEqual(ended, [type]);
    assert.deepEqual(received, []);
    assert.equal(activate, 0);
  });
}

test("terminal host events for a different session leave the active session untouched", () => {
  const ended: string[] = [];
  const received: SignalMessage[] = [];
  let activate = 0;
  for (const type of ["disconnect", "expired", "rejected"]) {
    dispatchCodeAssistHostMessage(message(type, "other-session"), "active-session", createPeer(received), () => activate++, reason => ended.push(reason));
  }
  assert.deepEqual(ended, []);
  assert.deepEqual(received, []);
  assert.equal(activate, 0);
});

for (const type of ["peer_suspended", "peer_resumed"] as const) {
  test(`dispatches ${type} to the active one-time-code peer`, () => {
    const received: SignalMessage[] = [];
    const ended: string[] = [];

    dispatchCodeAssistHostMessage(message(type), "active-session", createPeer(received), () => {}, reason => ended.push(reason));

    assert.deepEqual(received.map(item => item.type), [type]);
    assert.equal(received[0]?.peerConnected, type === "peer_suspended" ? false : true,
      `${type} keeps the server's peerConnected state on the routed notification`);
    assert.deepEqual(ended, []);
  });
}

test("ignores peer_ready that arrives before the one-time-code Peer exists", () => {
  const ended: string[] = [];
  const activate = { count: 0 };

  dispatchCodeAssistHostMessage(message("peer_ready"), "active-session", undefined, () => activate.count++, reason => ended.push(reason));

  assert.deepEqual(ended, [], "peer_ready may precede HostPeer creation and is not an invalid recovery event");
  assert.equal(activate.count, 0, "readiness notification does not activate the one-time-code session");
});

for (const type of ["peer_suspended", "peer_resumed"] as const) {
  test(`ends without a peer when ${type} arrives`, () => {
    const ended: string[] = [];
    const activate = { count: 0 };

    dispatchCodeAssistHostMessage(message(type), "active-session", undefined, () => activate.count++, reason => ended.push(reason));

    assert.deepEqual(ended, ["suspended"]);
    assert.equal(activate.count, 0);
  });
}

test("ignores recovery notifications for a different session", () => {
  const received: SignalMessage[] = [];
  const ended: string[] = [];

  dispatchCodeAssistHostMessage(message("peer_suspended", "other-session"), "active-session", createPeer(received), () => {}, reason => ended.push(reason));
  dispatchCodeAssistHostMessage(message("peer_resumed", "other-session"), "active-session", createPeer(received), () => {}, reason => ended.push(reason));

  assert.deepEqual(received, []);
  assert.deepEqual(ended, []);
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
