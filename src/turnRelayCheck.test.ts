import assert from "node:assert/strict";
import test from "node:test";
import type { IceServer } from "./signaling.ts";
import { testTurnRelay } from "./turnRelayCheck.ts";

type PairMode = "relay" | "direct" | "no-relay-candidate";
type FailureMode = "none" | "create-offer" | "hang-local-description";

class FakeDataChannel {
  readyState: RTCDataChannelState = "connecting";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;
  peer: FakeDataChannel | null = null;

  open() {
    if (this.closed) return;
    this.readyState = "open";
    this.onopen?.({} as Event);
  }

  send(value: string) {
    if (this.readyState !== "open") throw new Error("channel_not_open");
    this.sent.push(value);
    this.peer?.onmessage?.({ data: value } as MessageEvent);
  }

  close() {
    this.closed = true;
    this.readyState = "closed";
  }
}

class FakePeerConnection {
  readonly configuration: RTCConfiguration;
  readonly role: "sender" | "receiver";
  readonly pairMode: PairMode;
  readonly failureMode: FailureMode;
  readonly channels: FakeDataChannel[] = [];
  readonly eventListeners = new Map<string, Set<EventListener>>();
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  iceGatheringState: RTCIceGatheringState = "complete";
  closed = false;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  partner: FakePeerConnection | null = null;

  constructor(configuration: RTCConfiguration, role: "sender" | "receiver", pairMode: PairMode, failureMode: FailureMode) {
    this.configuration = configuration;
    this.role = role;
    this.pairMode = pairMode;
    this.failureMode = failureMode;
  }

  addEventListener(type: string, listener: EventListener) {
    const listeners = this.eventListeners.get(type) ?? new Set<EventListener>();
    listeners.add(listener);
    this.eventListeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.eventListeners.get(type)?.delete(listener);
  }

  createDataChannel() {
    const channel = new FakeDataChannel();
    this.channels.push(channel);
    return channel as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (this.failureMode === "create-offer") {
      throw new Error("synthetic TURN credential should never be returned");
    }
    return { type: "offer", sdp: "synthetic-sdp-with-203.0.113.10" };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "synthetic-answer-sdp-with-relay-candidate" };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit) {
    if (this.failureMode === "hang-local-description") {
      await new Promise<void>(() => undefined);
      return;
    }
    this.localDescription = description;
    this.iceGatheringState = "complete";
    for (const listener of this.eventListeners.get("icegatheringstatechange") ?? []) listener({} as Event);
    this.maybeConnectDataChannel();
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description;
    this.maybeConnectDataChannel();
  }

  async getStats(): Promise<RTCStatsReport> {
    const relayCandidate = {
      type: "local-candidate",
      candidateType: "relay",
      protocol: "udp",
      relayProtocol: "udp",
    };
    const remoteCandidate = this.pairMode === "direct"
      ? { type: "remote-candidate", candidateType: "host", protocol: "udp" }
      : { type: "remote-candidate", candidateType: "relay", protocol: "udp" };
    const selectedPair = this.pairMode === "direct"
      ? { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "local-host", remoteCandidateId: "remote-host" }
      : { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "local-relay", remoteCandidateId: "remote-relay" };
    const reports = new Map<string, Record<string, unknown>>();
    if (this.failureMode !== "create-offer" && this.pairMode !== "no-relay-candidate") {
      reports.set("local-relay", relayCandidate);
    }
    if (this.pairMode === "direct") {
      reports.set("local-host", { type: "local-candidate", candidateType: "host", protocol: "udp" });
      reports.set("remote-host", remoteCandidate);
    } else {
      reports.set("remote-relay", remoteCandidate);
    }
    reports.set("pair", selectedPair);
    reports.set("transport", { type: "transport", selectedCandidatePairId: "pair" });
    return reports as unknown as RTCStatsReport;
  }

  getDataChannels() {
    return this.channels;
  }

  close() {
    this.closed = true;
    for (const channel of this.channels) channel.close();
  }

  private connectDataChannel() {
    const senderChannel = this.partner?.channels[0];
    if (!senderChannel || senderChannel.peer) return;
    const receiverChannel = new FakeDataChannel();
    senderChannel.peer = receiverChannel;
    receiverChannel.peer = senderChannel;
    this.channels.push(receiverChannel);
    this.ondatachannel?.({ channel: receiverChannel } as unknown as RTCDataChannelEvent);
    receiverChannel.open();
    senderChannel.open();
  }

  private maybeConnectDataChannel() {
    if (!this.partner || !this.localDescription || !this.remoteDescription ||
        !this.partner.localDescription || !this.partner.remoteDescription) return;
    const receiver = this.role === "receiver" ? this : this.partner;
    receiver.connectDataChannel();
  }
}

function turnServers(): IceServer[] {
  return [
    { urls: ["stun:stun.example.test"], username: "stun-user", credential: "stun-secret" },
    { urls: ["turn:relay.example.test:3478?transport=udp"], username: "relay-user", credential: "relay-secret" },
  ];
}

test("normalizes whitespace around runtime TURN URL strings", async () => {
  const factory = factoryFor("relay");
  const result = await testTurnRelay([{ urls: ["  stun:ignored.example.test  ", " turn:relay.example.test:3478?transport=udp "] }], { createPeerConnection: factory.createPeerConnection });
  assert.equal(result.status, "passed");
  assert.deepEqual(factory.peers[0]?.configuration.iceServers, [{ urls: ["turn:relay.example.test:3478?transport=udp"] }]);
  assertResourcesClosed(factory.peers);
});

test("deduplicates repeated TURN URLs before allocation", async () => {
  const factory = factoryFor("relay");
  const result = await testTurnRelay([{ urls: ["turn:relay.example.test:3478", "turn:relay.example.test:3478", "turns:relay.example.test:5349"] }], { createPeerConnection: factory.createPeerConnection });
  assert.equal(result.status, "passed");
  assert.deepEqual(factory.peers[0]?.configuration.iceServers, [{ urls: ["turn:relay.example.test:3478", "turns:relay.example.test:5349"] }]);
  assertResourcesClosed(factory.peers);
});

function factoryFor(pairMode: PairMode = "relay", failureMode: FailureMode = "none") {
  const peers: FakePeerConnection[] = [];
  const createPeerConnection = (configuration: RTCConfiguration) => {
    const peer = new FakePeerConnection(configuration, peers.length === 0 ? "sender" : "receiver", pairMode, failureMode);
    peers.push(peer);
    if (peers.length === 2) {
      peers[0].partner = peers[1];
      peers[1].partner = peers[0];
    }
    return peer as unknown as RTCPeerConnection;
  };
  return { peers, createPeerConnection };
}

function assertResourcesClosed(peers: FakePeerConnection[]) {
  assert.equal(peers.length, 2, "a configured test must create exactly two local peers");
  for (const peer of peers) {
    assert.equal(peer.closed, true, "every temporary PeerConnection must be closed");
    for (const channel of peer.channels) assert.equal(channel.closed, true, "every temporary DataChannel must be closed");
  }
}

function assertDoesNotExposeSecrets(result: unknown) {
  const text = JSON.stringify(result);
  for (const secret of ["relay.example.test", "relay-user", "relay-secret", "SYNTHETIC_CREDENTIAL_DO_NOT_LEAK_01", "203.0.113.10", "synthetic-sdp", "candidate:"]) {
    assert.ok(!text.includes(secret), `result leaked ${secret}`);
  }
}

test("does not create a peer when the authenticated ICE configuration has no TURN server", async () => {
  const factory = factoryFor();
  const result = await testTurnRelay([{ urls: ["stun:stun.example.test"], username: "secret-user", credential: "secret-pass" }], {
    createPeerConnection: factory.createPeerConnection,
  });

  assert.deepEqual(result, { status: "turn_not_configured" });
  assert.equal(factory.peers.length, 0);
  assertDoesNotExposeSecrets(result);
});

test("invalid relay timeout uses the default instead of an immediate timer", async () => {
  const factory = factoryFor("relay");
  const result = await testTurnRelay(turnServers(), { timeoutMs: Number.NaN, createPeerConnection: factory.createPeerConnection });
  assert.equal(result.status, "passed");
  assertResourcesClosed(factory.peers);
});

test("uses only TURN servers with relay-only peers and completes a fixed probe round trip", async () => {
  const factory = factoryFor("relay");
  const result = await testTurnRelay(turnServers(), { createPeerConnection: factory.createPeerConnection });

  assert.deepEqual(result, { status: "passed", relayProtocol: "udp" });
  for (const peer of factory.peers) {
    assert.equal(peer.configuration.iceTransportPolicy, "relay");
    assert.deepEqual(peer.configuration.iceServers, [turnServers()[1]]);
  }
  const [sender, receiver] = factory.peers;
  assert.deepEqual(sender.channels[0].sent, ["REMOTEASSIST_TURN_PROBE_V1"]);
  assert.deepEqual(receiver.channels[0].sent, ["REMOTEASSIST_TURN_ACK_V1"]);
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});

test("accepts a single runtime TURN URL string without treating TURN as unconfigured", async () => {
  const factory = factoryFor("relay");
  const result = await testTurnRelay([{ urls: "turn:relay.example.test:3478?transport=udp" } as never], {
    createPeerConnection: factory.createPeerConnection,
  });

  assert.deepEqual(result, { status: "passed", relayProtocol: "udp" });
  assert.deepEqual(factory.peers[0]?.configuration.iceServers, [{ urls: ["turn:relay.example.test:3478?transport=udp"] }]);
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});

test("rejects a selected non-relay candidate pair without exposing ICE details", async () => {
  const factory = factoryFor("direct");
  const result = await testTurnRelay(turnServers(), { timeoutMs: 10, createPeerConnection: factory.createPeerConnection });

  assert.notEqual(result.status, "passed", "a selected host/relay pair is not a verified relay/relay pair");
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});

test("classifies allocation errors with fixed output and closes created resources", async () => {
  const factory = factoryFor("no-relay-candidate");
  const result = await testTurnRelay(turnServers(), { createPeerConnection: factory.createPeerConnection });

  assert.deepEqual(result, { status: "allocation_failed" });
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});

test("classifies a connection exception without returning its raw error", async () => {
  const factory = factoryFor("relay", "create-offer");
  const result = await testTurnRelay(turnServers(), { createPeerConnection: factory.createPeerConnection });

  assert.deepEqual(result, { status: "allocation_failed" });
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});

test("closes the first peer if creating the second peer throws a credential-bearing error", async () => {
  const peers: FakePeerConnection[] = [];
  const createPeerConnection = (configuration: RTCConfiguration) => {
    if (peers.length === 1) throw new Error("SYNTHETIC_CREDENTIAL_DO_NOT_LEAK_01");
    const peer = new FakePeerConnection(configuration, "sender", "relay", "none");
    peers.push(peer);
    return peer as unknown as RTCPeerConnection;
  };
  const result = await testTurnRelay(turnServers(), { createPeerConnection });

  assert.deepEqual(result, { status: "allocation_failed" });
  assert.equal(peers.length, 1);
  assert.equal(peers[0].closed, true, "the first peer must be closed after partial factory failure");
  assertDoesNotExposeSecrets(result);
});

test("bounds a hanging peer operation and closes both peers and channels", async () => {
  const factory = factoryFor("relay", "hang-local-description");
  const result = await testTurnRelay(turnServers(), { timeoutMs: 10, createPeerConnection: factory.createPeerConnection });

  assert.deepEqual(result, { status: "timeout" });
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});

test("cancels an in-flight test and closes both peers and channels", async () => {
  const factory = factoryFor("relay", "hang-local-description");
  const controller = new AbortController();
  const pending = testTurnRelay(turnServers(), {
    signal: controller.signal,
    timeoutMs: 200,
    createPeerConnection: factory.createPeerConnection,
  });
  setTimeout(() => controller.abort(), 0);
  const result = await pending;

  assert.deepEqual(result, { status: "cancelled" });
  assert.equal(factory.peers.length, 2, "cancelling must not start a replacement peer check");
  assertResourcesClosed(factory.peers);
  assertDoesNotExposeSecrets(result);
});
