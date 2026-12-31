import assert from "node:assert/strict";
import test from "node:test";
import { InputEventGate } from "./inputEvents.ts";
import { PEER_RECOVERY_WINDOW_MS } from "./peerRecovery.ts";
import { ControllerPeer, HostPeer } from "./webrtc.ts";
import { INTERACTIVE_INPUT_POINTER_RESERVE_MS, POINTER_IDLE_RECONCILIATION_MS, POINTER_INTERVAL_MS, RATE_LIMITED_POINTER_INTERVAL_MS } from "./transportTiming.ts";
import type { VideoTelemetry } from "./videoTelemetry.ts";
import { watchVideoPlaybackProgress } from "./videoPresentation.ts";
import type { VideoPlaybackProgressVideo } from "./videoPresentation.ts";
import { RemotePresentationRatePolicy } from "./remotePresentationRate.ts";

type Description = RTCSessionDescriptionInit;

class FakeChannel {
  readonly label: string;
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;
  onSend?: (value:string | ArrayBuffer) => void;
  throwOnSend = false;
  readonly sent: Record<string, unknown>[] = [];
  readonly sentBinary: ArrayBuffer[] = [];
  constructor(label: string) { this.label = label; }
  send(value: string | ArrayBuffer) {
    if(this.throwOnSend)throw new Error("synthetic data channel send failure");
    if (typeof value === "string") this.sent.push(JSON.parse(value));
    else this.sentBinary.push(value.slice(0));
    this.onSend?.(value);
  }
  close() { this.readyState = "closed"; }
}

class FakePeerConnection {
  connectionState: RTCPeerConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: Description | null = null;
  remoteDescription: Description | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: ((event: Event) => void) | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  readonly channels: FakeChannel[] = [];
  readonly channelOptions: RTCDataChannelInit[] = [];
  readonly offerOptions: (RTCOfferOptions | undefined)[] = [];
  readonly codecPreferenceCalls: RTCRtpCodec[][] = [];
  readonly negotiationSteps: string[] = [];
  readonly remoteDescriptions: Description[] = [];
  readonly iceCandidates: RTCIceCandidateInit[] = [];
  readonly attemptedIceCandidates: RTCIceCandidateInit[] = [];
  rejectedIceCandidate: string | undefined;
  transientRejectedIceCandidate: string | undefined;
  transientIceRejectionCount = 0;
  readonly stats = new Map<string, Record<string, unknown>>();
  readonly transceivers: Array<{ kind: string; direction?: RTCRtpTransceiverDirection }> = [];
  readonly voiceEvents: string[] = [];
  readonly appliedVideoBitrates: number[] = [];
  readonly appliedVideoFramerates: number[] = [];
  readonly keyFrameOptionCalls: boolean[][] = [];
  readonly configuration: RTCConfiguration;
  answerCount = 0;
  stoppedTransceivers = 0;
  closed = false;
  failStats = false;
  rejectRestartOffer = false;
  deferredRestartOffer?: { promise: Promise<Description>; resolve: (value: Description) => void };
  deferredRestartLocalDescription?: { promise: Promise<void>; resolve: () => void; entered: boolean };
  rejectVideoParameters = false;
  rejectKeyFrameOptions = false;
  deferVideoParameterWrites = false;
  activeVideoParameterWrites = 0;
  maxConcurrentVideoParameterWrites = 0;
  readonly deferredVideoParameterWrites: Array<() => void> = [];
  rejectNextVoiceTrack = false;
  voiceReplaceGate?: Promise<void>;
  activeVoiceTrack: MediaStreamTrack | null = null;
  private deliveredChannels = false;
  private restartOffers = 0;
  private readonly sender = {
    replaceTrack: async (track: MediaStreamTrack | null) => {
      this.voiceEvents.push(track ? `replace:${track.kind}` : "replace:null");
      if (track && this.voiceReplaceGate) await this.voiceReplaceGate;
      if (this.rejectNextVoiceTrack && track) {
        this.rejectNextVoiceTrack = false;
        throw new DOMException("synthetic sender envelope rejection", "InvalidModificationError");
      }
      this.activeVoiceTrack = track;
    },
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async (parameters: RTCRtpSendParameters, options?: { encodingOptions?: Array<{ keyFrame?: boolean }> }) => {
      this.activeVideoParameterWrites++;
      this.maxConcurrentVideoParameterWrites=Math.max(this.maxConcurrentVideoParameterWrites,this.activeVideoParameterWrites);
      try{
      if(this.deferVideoParameterWrites)await new Promise<void>(resolve=>this.deferredVideoParameterWrites.push(resolve));
      if(options?.encodingOptions){
        const requested=options.encodingOptions.map(option=>option.keyFrame===true);
        this.keyFrameOptionCalls.push(requested);
        if(this.rejectKeyFrameOptions)throw new Error("synthetic keyframe option rejection");
      }
      if (this.rejectVideoParameters) throw new Error("synthetic sender parameter rejection");
      const bitrate = parameters.encodings?.[0]?.maxBitrate;
      const framerate = parameters.encodings?.[0]?.maxFramerate;
      this.negotiationSteps.push(`parameters:${bitrate ?? "none"}`);
      if (bitrate != null) this.appliedVideoBitrates.push(bitrate);
      if (typeof framerate === "number") this.appliedVideoFramerates.push(framerate);
      }finally{this.activeVideoParameterWrites--;}
    },
  };

  constructor(configuration: RTCConfiguration) { this.configuration = configuration; }
  getConfiguration() { return this.configuration; }
  setConfiguration(configuration: RTCConfiguration) { Object.assign(this.configuration, configuration); }
  addTransceiver(trackOrKind: string | MediaStreamTrack, init?: RTCRtpTransceiverInit) {
    this.transceivers.push({ kind: typeof trackOrKind === "string" ? trackOrKind : trackOrKind.kind, direction: init?.direction });
    this.negotiationSteps.push(`transceiver:${typeof trackOrKind === "string" ? trackOrKind : trackOrKind.kind}:${init?.direction ?? "sendrecv"}`);
    return { sender: this.sender as unknown as RTCRtpSender, stop: () => { this.stoppedTransceivers++; }, setCodecPreferences: (codecs: RTCRtpCodec[]) => { this.codecPreferenceCalls.push(codecs); this.negotiationSteps.push("codec-preferences"); } };
  }
  addTrack() { return {} as RTCRtpSender; }
  createDataChannel(label: string, options?: RTCDataChannelInit) {
    const channel = new FakeChannel(label);
    this.channels.push(channel);
    this.channelOptions.push(options ?? {});
    return channel as unknown as RTCDataChannel;
  }
  async createOffer(options?: RTCOfferOptions): Promise<Description> {
    this.negotiationSteps.push("create-offer");
    this.offerOptions.push(options);
    if (options?.iceRestart) {
      this.restartOffers++;
      if (this.rejectRestartOffer) throw new Error("synthetic restart failure");
      if (this.deferredRestartOffer) return this.deferredRestartOffer.promise;
      return this.description("offer", "host-restart");
    }
    return this.description("offer", "host-initial");
  }
  async createAnswer(): Promise<Description> {
    this.answerCount++;
    const ufrag = this.remoteDescription?.sdp?.includes("host-restart") ? "controller-restart" : `controller-${this.answerCount}`;
    return this.description("answer", ufrag);
  }
  async setLocalDescription(description: Description) {
    this.localDescription = description;
    this.signalingState = description.type === "offer" ? "have-local-offer" : "stable";
    const ufrag = description.sdp?.match(/^a=ice-ufrag:([^\r\n]+)/m)?.[1];
    if (ufrag) {
      if (description.type === "offer" && ufrag === "host-restart") this.emitCandidate("host-initial");
      this.emitCandidate(ufrag);
    }
    if (ufrag === "host-restart" && this.deferredRestartLocalDescription) {
      this.deferredRestartLocalDescription.entered = true;
      await this.deferredRestartLocalDescription.promise;
    }
  }
  async setRemoteDescription(description: Description) {
    this.remoteDescription = description;
    this.remoteDescriptions.push(description);
    this.signalingState = description.type === "offer" ? "have-remote-offer" : "stable";
    if (description.type === "offer" && !this.deliveredChannels && this.ondatachannel) {
      this.deliveredChannels = true;
      for (const label of ["input", "pointer", "file-transfer"]) {
        const channel = this.createDataChannel(label);
        this.ondatachannel({ channel } as unknown as RTCDataChannelEvent);
      }
    }
  }
  async addIceCandidate(candidate: RTCIceCandidateInit) {
    this.attemptedIceCandidates.push(candidate);
    if(candidate.candidate===this.rejectedIceCandidate)throw new Error("synthetic ICE candidate rejection");
    if(candidate.candidate===this.transientRejectedIceCandidate&&this.transientIceRejectionCount++<1){
      const error=new Error("synthetic transient ICE candidate rejection");
      Object.defineProperty(error,"name",{value:"InvalidStateError"});
      throw error;
    }
    this.iceCandidates.push(candidate);
  }
  async getStats() { if (this.failStats) throw new Error("synthetic stats failure"); return this.stats as unknown as RTCStatsReport; }
  close() { this.closed = true; this.connectionState = "closed"; }
  emitState(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.({} as Event);
  }
  emitCandidate(ufrag: string) {
    const candidate: RTCIceCandidateInit = {
      candidate: `candidate:1 1 udp 1 192.0.2.1 5000 typ host ufrag ${ufrag}`,
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: ufrag,
    };
    this.onicecandidate?.({ candidate: { toJSON: () => candidate } } as unknown as RTCPeerConnectionIceEvent);
  }
  private description(type: "offer" | "answer", ufrag: string): Description {
    return { type, sdp: `v=0\r\na=ice-ufrag:${ufrag}\r\n` };
  }
}

function fakeVideoReceiver(stats = new Map<string, Record<string, unknown>>(), jitterBufferTarget?: number) {
  const receiver: Record<string, unknown> = { getStats: async () => stats as unknown as RTCStatsReport };
  if(jitterBufferTarget!=null)receiver.jitterBufferTarget=jitterBufferTarget;
  return receiver as unknown as RTCRtpReceiver;
}

function emitLiveVideoTrack(pc: FakePeerConnection): MediaStreamTrack {
  const track = { kind: "video" as const, readyState: "live" as MediaStreamTrackState, muted: false } as unknown as MediaStreamTrack;
  pc.ontrack?.({ track, receiver: fakeVideoReceiver(pc.stats), streams: [] } as unknown as RTCTrackEvent);
  return track;
}

class FakeSocket {
  static OPEN = 1;
  readyState = FakeSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
}

async function withBrowserGlobals(run: (fireTimeouts: (elapsedMs: number) => void) => Promise<void>) {
  const globals = globalThis as unknown as Record<string, unknown>;
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const oldWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const oldSetTimeout = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const oldClearTimeout = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  const oldSender = Object.getOwnPropertyDescriptor(globalThis, "RTCRtpSender");
  const oldReceiver = Object.getOwnPropertyDescriptor(globalThis, "RTCRtpReceiver");
  const oldMediaStream = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
  class FakeMediaStream {
    constructor(readonly tracks: MediaStreamTrack[]) {}
  }
  const scheduled = new Map<number, { callback: () => void; delay: number }>();
  let timer = 0;
  const fireTimeouts = (elapsedMs: number) => {
    for (const [id, item] of [...scheduled]) {
      if (item.delay <= elapsedMs) { scheduled.delete(id); item.callback(); }
    }
  };
  Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: ((callback: () => void, delay = 0) => {
    const id = ++timer;
    scheduled.set(id, { callback, delay });
    return id;
  }) as typeof setTimeout });
  Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: ((id: number) => { scheduled.delete(id); }) as typeof clearTimeout });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: () => ++timer,
      clearTimeout: () => undefined,
      setInterval: () => ++timer,
      clearInterval: () => undefined,
    },
  });
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FakeSocket });
  Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMediaStream });
  try { await run(fireTimeouts); }
  finally {
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow);
    else delete globals.window;
    if (oldWebSocket) Object.defineProperty(globalThis, "WebSocket", oldWebSocket);
    else delete globals.WebSocket;
    if (oldSetTimeout) Object.defineProperty(globalThis, "setTimeout", oldSetTimeout);
    else delete globals.setTimeout;
    if (oldClearTimeout) Object.defineProperty(globalThis, "clearTimeout", oldClearTimeout);
    else delete globals.clearTimeout;
    if (oldSender) Object.defineProperty(globalThis, "RTCRtpSender", oldSender);
    else delete globals.RTCRtpSender;
    if (oldReceiver) Object.defineProperty(globalThis, "RTCRtpReceiver", oldReceiver);
    else delete globals.RTCRtpReceiver;
    if (oldMediaStream) Object.defineProperty(globalThis, "MediaStream", oldMediaStream);
    else delete globals.MediaStream;
  }
}

async function settle() {
  for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 40 && !predicate(); i++) await settle();
  assert.ok(predicate(), "expected asynchronous peer operation to reach its checkpoint");
}

function hostStreamWithTrack() {
  const track = {
    kind: "video",
    readyState: "live",
    contentHint: "",
    getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }),
  } as unknown as MediaStreamTrack;
  return { stream: { id: "primary-stream", getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream, track };
}

function hostStream(): MediaStream {
  return hostStreamWithTrack().stream;
}

function hostAudioTrack(pc: FakePeerConnection) {
  return { kind: "audio", readyState: "live", enabled: true, stop: () => pc.voiceEvents.push("track:stop") } as unknown as MediaStreamTrack;
}

function offer(sessionId: string, ufrag: string): Parameters<ControllerPeer["handleSignal"]>[0] {
  return { type: "offer", sessionId, ts: Date.now(), payload: { type: "offer", sdp: `v=0\r\na=ice-ufrag:${ufrag}\r\n` } };
}

test("primary browser peer ignores offers addressed to another transport",async()=>{
  await withBrowserGlobals(async()=>{
    let created=0;
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{},
      {createPeerConnection:()=>{created++;return new FakePeerConnection({iceServers:[]}) as unknown as RTCPeerConnection;}});
    try{
      await controller.handleSignal({...offer("session","native-video"),transportId:"native-video"});
      assert.equal(created,0,"foreign transport SDP never reaches the primary peer");
      await controller.handleSignal({...offer("session","invalid-id"),transportId:"Native"});
      assert.equal(created,0,"malformed transport IDs fail closed");
      await controller.handleSignal(offer("session","primary"));
      assert.equal(created,1,"legacy signalling without a transport id remains primary");
    }finally{controller.close();}
  });
});

test("secondary transport never treats a missing legacy id as native-video",async()=>{
  await withBrowserGlobals(async()=>{
    let created=0;
    const socket=new FakeSocket();
    const controller=new ControllerPeer("session","controller-token",socket as unknown as WebSocket,[],{},
      {createPeerConnection:()=>{created++;return new FakePeerConnection({iceServers:[]}) as unknown as RTCPeerConnection;}},"native-video");
    try{
      await controller.handleSignal(offer("session","primary"));
      assert.equal(created,0,"legacy SDP defaults to primary even for a secondary peer");
      await controller.handleSignal({...offer("session","native-video"),transportId:"native-video"});
      assert.equal(created,1,"the secondary peer accepts only its own transport ID");
      assert.equal(socket.sent.find(message=>message.type==="answer")?.transportId,"native-video","responses retain the transport identity");
    }finally{controller.close();}
  });
});

test("host pre-negotiates sendonly audio and replaces the microphone track without a new offer",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const socket=new FakeSocket();
    const {host,input}=await startedHost(pc,socket);
    try{
      const audioTransceiver=pc.transceivers.find(transceiver=>transceiver.kind==="audio");
      assert.deepEqual(audioTransceiver,{kind:"audio",direction:"sendonly"});
      assert.ok(pc.negotiationSteps.indexOf("transceiver:audio:sendonly")<pc.negotiationSteps.indexOf("create-offer"));
      assert.deepEqual(pc.voiceEvents,[],"the initial audio transceiver has no microphone track");
      const microphone=hostAudioTrack(pc);
      await host.replaceVoiceTrack(microphone);
      assert.deepEqual(pc.voiceEvents,["replace:audio"]);
      assert.equal(host.setVoiceSource("microphone"),true);
      assert.ok(input.sent.some(message=>message.type==="voice_source"&&message.source==="microphone"));
      assert.equal(host.setVoiceMuted(true),true);
      assert.ok(input.sent.some(message=>message.type==="voice_source"&&message.source==="microphone"&&message.muted===true),"manual host mute is shared as authenticated source metadata");
      assert.equal(host.setVoiceMuted(false),true);
      assert.ok(input.sent.some(message=>message.type==="voice_source"&&message.source==="microphone"&&message.muted===false),"manual host unmute updates the same source metadata");
      await host.stopVoiceShare();
      assert.deepEqual(pc.voiceEvents,["replace:audio","replace:null","track:stop"]);
      assert.ok(input.sent.some(message=>message.type==="voice_source"&&message.source==="none"));
      assert.equal(socket.sent.filter(message=>message.type==="offer").length,1,"track replacement does not renegotiate");
    }finally{await host.stopVoiceShare();host.close();}
  });
});

test("a replacement track ending during WebRTC swap restores the previous live microphone",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    try{
      const previous=hostAudioTrack(pc);
      await host.replaceVoiceTrack(previous);
      let replacementState:MediaStreamTrackState="live";
      const replacement={kind:"audio",get readyState(){return replacementState;},enabled:true,stop:()=>pc.voiceEvents.push("track:stop")} as unknown as MediaStreamTrack;
      let finishReplace!:()=>void;
      pc.voiceReplaceGate=new Promise<void>(resolve=>{finishReplace=resolve;});
      const replacing=host.replaceVoiceTrack(replacement);
      await until(()=>pc.voiceEvents.length===2);
      replacementState="ended";
      finishReplace();
      await assert.rejects(replacing,/voice_track_unavailable/);
      assert.equal(pc.activeVoiceTrack,previous);
      assert.deepEqual(pc.voiceEvents,["replace:audio","replace:audio","replace:audio","track:stop"]);
      assert.equal(previous.readyState,"live");
    }finally{await host.stopVoiceShare();host.close();}
  });
});

test("controller accepts authenticated voice source metadata without starting playback",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const sources:Array<"microphone"|"display"|"system"|null>=[];
    const muteStates:boolean[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{
      onRemoteAudioSource:source=>sources.push(source),
      onRemoteAudioMuted:muted=>muteStates.push(muted),
    },{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-voice-source"));
      const input=pc.channels.find(channel=>channel.label==="input");
      assert.ok(input);
      const validToken = "controller" + "-token";
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:validToken,source:"display"})} as MessageEvent);
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:"invalid-token",source:"system"})} as MessageEvent);
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:validToken,source:"system"})} as MessageEvent);
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:"invalid-token",source:"display"})} as MessageEvent);
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:validToken,source:"display",muted:true})} as MessageEvent);
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:validToken,source:"display",muted:"yes"})} as MessageEvent);
      (controller as unknown as { onTransportSuspended: () => void }).onTransportSuspended();
      assert.equal(sources.at(-1),null,"transport suspension hides the prior remote source and forces its playback component to clean up");
      assert.equal(muteStates.at(-1),false,"suspension clears stale remote mute metadata");
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:validToken,source:"display"})} as MessageEvent);
      input!.onmessage?.({data:JSON.stringify({type:"voice_source",sessionToken:validToken,source:"none"})} as MessageEvent);
      assert.deepEqual(sources,["display","system","display",null,"display",null]);
      assert.deepEqual(muteStates,[true,false],"only authenticated boolean mute state changes are observed");
    }finally{controller.close();}
  });
});

test("closing a host clears the negotiated audio sender before stopping its microphone track",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    const microphone=hostAudioTrack(pc);
    await host.replaceVoiceTrack(microphone);
    host.close();
    await until(()=>pc.closed);
    assert.deepEqual(pc.voiceEvents,["replace:audio","replace:null","track:stop"]);
  });
});

test("closing during pending microphone replacement waits, clears, then stops the track",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    let finishReplace!:()=>void;
    pc.voiceReplaceGate=new Promise<void>(resolve=>{finishReplace=resolve;});
    const microphone=hostAudioTrack(pc);
    const replacing=host.replaceVoiceTrack(microphone);
    await until(()=>pc.voiceEvents.length===1);
    host.close();
    assert.equal(pc.closed,false,"peer close waits for the in-flight replace operation");
    finishReplace();
    await replacing;
    await until(()=>pc.closed);
    assert.deepEqual(pc.voiceEvents,["replace:audio","replace:null","track:stop"]);
  });
});

test("a microphone replacement failure stops the rejected track and permits a manual retry",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    try{
      pc.rejectNextVoiceTrack=true;
      const rejectedTrack=hostAudioTrack(pc);
      await assert.rejects(host.replaceVoiceTrack(rejectedTrack),/InvalidModificationError/);
      assert.deepEqual(pc.voiceEvents,["replace:audio","track:stop"]);
      await host.replaceVoiceTrack(hostAudioTrack(pc));
      assert.deepEqual(pc.voiceEvents,["replace:audio","track:stop","replace:audio"]);
    }finally{await host.stopVoiceShare();host.close();}
  });
});

test("host mute toggles the active microphone without renegotiating or releasing it",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    try{
      const microphone=hostAudioTrack(pc);
      await host.replaceVoiceTrack(microphone);
      assert.equal(microphone.enabled,true);
      assert.equal(host.setVoiceMuted(true),true);
      assert.equal(microphone.enabled,false);
      assert.equal(host.setVoiceMuted(false),true);
      assert.equal(microphone.enabled,true);
      assert.deepEqual(pc.voiceEvents,["replace:audio"]);
      await host.stopVoiceShare();
      assert.equal(host.setVoiceMuted(true),false);
    }finally{await host.stopVoiceShare();host.close();}
  });
});

test("controller exposes a negotiated remote audio track without starting playback",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const received:MediaStreamTrack[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{
      onRemoteAudioTrack:track=>received.push(track),
    },{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-audio-offer"));
      const remoteTrack={kind:"audio",readyState:"live"} as MediaStreamTrack;
      pc.ontrack?.({track:remoteTrack,receiver:fakeVideoReceiver(),streams:[]} as unknown as RTCTrackEvent);
      assert.deepEqual(received,[remoteTrack]);
      assert.equal(pc.answerCount,1,"the reserved audio m-line is answered without a second negotiation");
    }finally{controller.close();}
  });
});

test("duplicate remote ICE candidates are added to the peer connection only once",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-duplicate-candidate"));
      const candidate:RTCIceCandidateInit={candidate:"candidate:1 1 udp 1 192.0.2.1 5000 typ host ufrag host-duplicate-candidate",sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-duplicate-candidate"};
      const signal={type:"ice" as const,sessionId:"session",ts:Date.now(),payload:candidate};
      await controller.handleSignal(signal);
      await controller.handleSignal({...signal,payload:{...candidate}});
      assert.equal(pc.iceCandidates.length,1);
      await controller.handleSignal({...signal,payload:{...candidate,usernameFragment:undefined}});
      assert.equal(pc.iceCandidates.length,1,"the candidate string ufrag normalizes an omitted usernameFragment");
    }finally{controller.close();}
  });
});

test("concurrent duplicate remote ICE candidates share one in-flight add",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    let resolveAdd!:()=>void;
    pc.addIceCandidate=async candidate=>{
      pc.attemptedIceCandidates.push(candidate);
      await new Promise<void>(resolve=>{resolveAdd=resolve;});
      pc.iceCandidates.push(candidate);
    };
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-concurrent-candidate"));
      const candidate:RTCIceCandidateInit={candidate:"candidate:1 1 udp 1 192.0.2.1 5002 typ host ufrag host-concurrent-candidate",sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-concurrent-candidate"};
      const signal={type:"ice" as const,sessionId:"session",ts:Date.now(),payload:candidate};
      const first=controller.handleSignal(signal);
      await settle();
      const second=controller.handleSignal({...signal,payload:{...candidate}});
      await settle();
      assert.equal(pc.attemptedIceCandidates.length,1,"the duplicate waits for the existing add instead of entering the browser twice");
      resolveAdd();
      await Promise.all([first,second]);
      assert.equal(pc.iceCandidates.length,1);
      await controller.handleSignal({...signal,payload:{...candidate}});
      assert.equal(pc.attemptedIceCandidates.length,1,"the completed candidate remains deduplicated");
    }finally{controller.close();}
  });
});

test("one rejected queued ICE candidate does not prevent later candidates from being applied",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const rejected="candidate:1 1 udp 1 192.0.2.1 5001 typ host ufrag host-queued-candidates";
    pc.rejectedIceCandidate=rejected;
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      const candidate=(port:number):RTCIceCandidateInit=>({candidate:`candidate:1 1 udp 1 192.0.2.1 ${port} typ host ufrag host-queued-candidates`,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-queued-candidates"});
      await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:candidate(5001)});
      await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:candidate(5002)});
      await controller.handleSignal(offer("session","host-queued-candidates"));
      assert.deepEqual(pc.attemptedIceCandidates.map(item=>item.candidate),[rejected,candidate(5002).candidate]);
      assert.deepEqual(pc.iceCandidates.map(item=>item.candidate),[candidate(5002).candidate]);
      assert.equal(pc.answerCount,1,"the offer still completes after one invalid candidate");
    }finally{controller.close();}
  });
});

test("a transient queued ICE candidate rejection is retried without dropping the candidate",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const candidate:RTCIceCandidateInit={candidate:"candidate:1 1 udp 1 192.0.2.1 5005 typ host ufrag host-transient-candidate",sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-transient-candidate"};
    pc.transientRejectedIceCandidate=candidate.candidate;
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:candidate});
      const offerHandling=controller.handleSignal(offer("session","host-transient-candidate"));
      await settle();
      fireTimeouts(10);
      await offerHandling;
      assert.deepEqual(pc.attemptedIceCandidates.map(item=>item.candidate),[candidate.candidate,candidate.candidate]);
      assert.deepEqual(pc.iceCandidates.map(item=>item.candidate),[candidate.candidate]);
      assert.equal(pc.answerCount,1);
    }finally{controller.close();}
  });
});

test("a transient live ICE candidate rejection is retried without failing signaling",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const candidate:RTCIceCandidateInit={candidate:"candidate:1 1 udp 1 192.0.2.1 5006 typ host ufrag host-live-transient",sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-live-transient"};
    pc.transientRejectedIceCandidate=candidate.candidate;
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-live-transient"));
      const candidateHandling=controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:candidate});
      await settle();
      fireTimeouts(10);
      await candidateHandling;
      assert.deepEqual(pc.attemptedIceCandidates.map(item=>item.candidate),[candidate.candidate,candidate.candidate]);
      assert.deepEqual(pc.iceCandidates.map(item=>item.candidate),[candidate.candidate]);
      assert.deepEqual(failures,[]);
    }finally{controller.close();}
  });
});

test("one rejected live ICE candidate does not fail the signaling session",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const rejected="candidate:1 1 udp 1 192.0.2.1 5003 typ host ufrag host-live-candidate";
    pc.rejectedIceCandidate=rejected;
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-live-candidate"));
      await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:{candidate:rejected,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-live-candidate"}});
      assert.deepEqual(failures,[]);
      assert.equal(pc.iceCandidates.length,0);
      const valid="candidate:1 1 udp 1 192.0.2.1 5004 typ host ufrag host-live-candidate";
      await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:{candidate:valid,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-live-candidate"}});
      assert.deepEqual(pc.iceCandidates.map(item=>item.candidate),[valid]);
      assert.deepEqual(failures,[]);
    }finally{controller.close();}
  });
});

test("malformed remote ICE payloads are ignored without failing the session",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-invalid-candidate"));
      for(const payload of [null,{candidate:42},{sdpMLineIndex:-1},{sdpMid:7},{}])
        await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload});
      assert.equal(pc.iceCandidates.length,0);
      assert.deepEqual(failures,[]);
    }finally{controller.close();}
  });
});

test("pre-description ICE bursts stay bounded and keep the newest candidates",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      const candidate=(port:number):RTCIceCandidateInit=>({candidate:`candidate:1 1 udp 1 192.0.2.1 ${port} typ host ufrag host-burst`,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-burst"});
      for(let index=0;index<200;index++) await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:candidate(5000+index)});
      await controller.handleSignal(offer("session","host-burst"));
      assert.equal(pc.iceCandidates.length,128);
      assert.equal(pc.iceCandidates[0]?.candidate,candidate(5072).candidate);
      assert.equal(pc.iceCandidates.at(-1)?.candidate,candidate(5199).candidate);
      assert.equal(pc.answerCount,1);
    }finally{controller.close();}
  });
});

test("remote ICE deduplication history remains bounded",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-bounded-candidates"));
      for(let index=0;index<300;index++){
        const candidate:RTCIceCandidateInit={candidate:`candidate:1 1 udp 1 192.0.2.${index%255} ${5000+index} typ host ufrag host-bounded-candidates`,sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-bounded-candidates"};
        await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:candidate});
      }
      assert.equal(pc.iceCandidates.length,300);
      await controller.handleSignal({type:"ice",sessionId:"session",ts:Date.now(),payload:{candidate:"candidate:1 1 udp 1 192.0.2.0 5000 typ host ufrag host-bounded-candidates",sdpMid:"0",sdpMLineIndex:0,usernameFragment:"host-bounded-candidates"}});
      assert.equal(pc.iceCandidates.length,301,"evicted history may accept a later replay without unbounded memory growth");
    }finally{controller.close();}
  });
});

async function startedHost(pc: FakePeerConnection, socket: FakeSocket, failures: string[] = [], onTelemetry?: (sample: VideoTelemetry) => void, onCaptureFrameRate?: (fps: number) => void, gameInput = false, onClipboardText?: (text:string,requestId:number) => void, onDisplayPresented?: (display:{cutoverId:number;epoch:number;streamId:string}) => Promise<void> | void, onSharedDisplayCaptureFrameRate?: (slotId:string,fps:number) => void) {
  const token = "host-session-token";
  const host = new HostPeer("session", token, socket as unknown as WebSocket, [], {
    onFailure: reason => failures.push(reason),
    onTelemetry,
    onCaptureFrameRate,
    onClipboardText,
    onDisplayPresented,
    onSharedDisplayCaptureFrameRate,
  }, {
    inputSessionToken: token,
    gameInput,
    loadIceServers: async () => [],
    createPeerConnection: configuration => { Object.assign(pc.configuration, configuration); return pc as unknown as RTCPeerConnection; },
  });
  const delivered: string[] = [];
  const gate = new InputEventGate(token, () => true, 120, async command => { delivered.push(command); });
  const source = hostStreamWithTrack();
  await host.start(source.stream, gate);
  await host.handleSignal({ type: "answer", sessionId: "session", ts: Date.now(), payload: { type: "answer", sdp: "v=0\r\na=ice-ufrag:controller-initial\r\n" } });
  pc.emitState("connected");
  return { host, delivered, input: pc.channels.find(channel => channel.label === "input")!, token, track: source.track };
}

test("controller sends an explicitly requested clipboard proposal and receives the scoped host acknowledgement",async()=>{
  await withBrowserGlobals(async()=>{
    const hostToken="host-role-token";
    const controllerToken="controller-role-token";
    const received:Array<{text:string;requestId:number}>=[];
    const controllerReceived:Array<{text:string;requestId:number}>=[];
    const controllerFileOffers:unknown[]=[];
    const hostFileOffers:unknown[]=[];
    const controllerReceivedFiles:Blob[]=[];
    const hostReceivedFiles:Blob[]=[];
    const fileSupportHost:boolean[]=[];
    const fileSupportController:boolean[]=[];
    const nativeCommands:string[]=[];
    const support:boolean[]=[];
    const statuses:Array<{requestId:number;requester:string;delivered:boolean;decision?:string}> = [];
    const hostSupport:boolean[]=[];
    const hostStatuses:Array<{requestId:number;requester:string;delivered:boolean;decision?:string}> = [];
    const hostPc=new FakePeerConnection({iceServers:[]});
    const controllerPc=new FakePeerConnection({iceServers:[]});
    const hostSocket=new FakeSocket();
    const controllerSocket=new FakeSocket();
    const host=new HostPeer("session",hostToken,hostSocket as unknown as WebSocket,[],{
      onClipboardText:(text,requestId)=>received.push({text,requestId}),
      onClipboardTextSupport:value=>hostSupport.push(value),
      onClipboardTextStatus:status=>hostStatuses.push(status),
      onFileTransferSupport:value=>fileSupportHost.push(value),
      onFileOffer:offer=>hostFileOffers.push(offer),
      onFileReceived:file=>hostReceivedFiles.push(file.blob),
    },{
      inputSessionToken:controllerToken,
      loadIceServers:async()=>[],
      createPeerConnection:configuration=>{Object.assign(hostPc.configuration,configuration);return hostPc as unknown as RTCPeerConnection;},
    });
    const controller=new ControllerPeer("session",controllerToken,controllerSocket as unknown as WebSocket,[],{
      onClipboardText:(text,requestId)=>controllerReceived.push({text,requestId}),
      onClipboardTextSupport:value=>support.push(value),
      onClipboardTextStatus:status=>statuses.push(status),
      onFileTransferSupport:value=>fileSupportController.push(value),
      onFileOffer:offer=>controllerFileOffers.push(offer),
      onFileReceived:file=>controllerReceivedFiles.push(file.blob),
    },{
      createPeerConnection:()=>controllerPc as unknown as RTCPeerConnection,
    });

    try{
      let gateNow=1_000;
      const gate=new InputEventGate(controllerToken,()=>true,120,async command=>{nativeCommands.push(command);},()=>gateNow);
      await host.start(hostStream(),gate);
      const hostOffer=hostSocket.sent.find(message=>message.type==="offer");
      assert.ok(hostOffer);
      await controller.handleSignal({type:"offer",sessionId:"session",ts:Date.now(),payload:hostOffer.payload as RTCSessionDescriptionInit});
      const controllerAnswer=controllerSocket.sent.find(message=>message.type==="answer");
      assert.ok(controllerAnswer);
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:controllerAnswer.payload as RTCSessionDescriptionInit});

      const hostInput=hostPc.channels.find(channel=>channel.label==="input")!;
      const controllerInput=controllerPc.channels.find(channel=>channel.label==="input")!;
      const hostFileChannel=hostPc.channels.find(channel=>channel.label==="file-transfer")!;
      const controllerFileChannel=controllerPc.channels.find(channel=>channel.label==="file-transfer")!;
      hostInput.onSend=value=>controllerInput.onmessage?.({data:value} as MessageEvent);
      controllerInput.onSend=value=>hostInput.onmessage?.({data:value} as MessageEvent);
      hostFileChannel.onSend=value=>controllerFileChannel.onmessage?.({data:value} as MessageEvent);
      controllerFileChannel.onSend=value=>hostFileChannel.onmessage?.({data:value} as MessageEvent);
      hostPc.emitState("connected");
      controllerPc.emitState("connected");
      await until(()=>support.includes(true));
      await until(()=>hostSupport.includes(true));
      await until(()=>fileSupportHost.includes(true)&&fileSupportController.includes(true));
      assert.ok(hostInput.sent.some(message=>message.type==="pong"&&message.clipboardTextVersion===2));

      controllerInput.bufferedAmount=65*1024;
      assert.equal(controller.sendClipboardText("manual proposal"),undefined,"congestion rejects a proposal without failing the session");
      controllerInput.bufferedAmount=0;
      const requestId=controller.sendClipboardText("manual proposal");
      assert.ok(Number.isSafeInteger(requestId));
      await until(()=>statuses.length===1);

      assert.deepEqual(received,[{text:"manual proposal",requestId}]);
      assert.deepEqual(statuses,[{requestId,requester:"controller",delivered:true,decision:undefined}]);
      assert.deepEqual(nativeCommands,["renew_input_lease","renew_input_lease"],"clipboard text renews authorization without invoking SendInput");
      assert.ok(controllerInput.sent.some(message=>message.type==="clipboard_text"&&
        (message.payload as Record<string,unknown>).text==="manual proposal"));
      assert.equal(host.respondToClipboardText(requestId as number,"copied"),true);
      await until(()=>statuses.length===2);
      assert.deepEqual(statuses[1],{requestId,requester:"controller",delivered:true,decision:"copied"},"the controller learns the user's explicit copy decision");
      const reverseRequestId=host.sendClipboardText("manual reply");
      assert.ok(Number.isSafeInteger(reverseRequestId),"host can send after authenticated controller capability negotiation");
      await until(()=>controllerReceived.length===1&&hostStatuses.length===1);
      assert.deepEqual(controllerReceived,[{text:"manual reply",requestId:reverseRequestId}]);
      assert.deepEqual(hostStatuses[0],{requestId:reverseRequestId,requester:"host",delivered:true,decision:undefined});
      assert.equal(controller.respondToClipboardText(reverseRequestId as number,"copied"),true);
      await until(()=>hostStatuses.length===2);
      assert.deepEqual(hostStatuses[1],{requestId:reverseRequestId,requester:"host",delivered:true,decision:"copied"},"host receives the controller's explicit clipboard decision");
      gateNow+=1_000;
      hostInput.onmessage?.({data:JSON.stringify({type:"clipboard_text",sessionToken:controllerToken,ts:Date.now(),payload:{requestId:(requestId as number)+1,requester:"controller",text:"manual proposal"}})} as MessageEvent);
      await until(()=>received.length===2);
      assert.deepEqual(received[1],{text:"manual proposal",requestId:(requestId as number)+1},"a new identical proposal keeps a distinct request identity");
      assert.equal(host.respondToClipboardText(requestId as number,"declined"),false,"a replaced proposal cannot resolve the newer one");
      hostInput.onmessage?.({data:JSON.stringify({type:"clipboard_text_status",sessionToken:controllerToken,requestId:(requestId as number)+1,requester:"controller",delivered:false,decision:"expired"})} as MessageEvent);
      assert.ok(hostStatuses.some(message=>message.requestId===(requestId as number)+1&&message.requester==="controller"&&message.decision==="expired"),"sender timeout reaches the host and expires its proposal");
      assert.equal(host.respondToClipboardText((requestId as number)+1,"declined"),false,"an expired proposal cannot still write to the clipboard");
      hostInput.onmessage?.({data:JSON.stringify({type:"clipboard_text",sessionToken:controllerToken,ts:Date.now(),payload:{requestId:99,requester:"controller",text:"invalid"+String.fromCharCode(0)+"text"}})} as MessageEvent);
      await until(()=>hostInput.sent.some(message=>message.type==="clipboard_text_status"&&message.requestId===99));
      assert.equal(received.length,2,"invalid proposals are never delivered to the host callback");
      assert.equal(hostInput.sent.find(message=>message.type==="clipboard_text_status"&&message.requestId===99)?.delivered,false);
      assert.deepEqual(nativeCommands,["renew_input_lease","renew_input_lease","renew_input_lease"],"invalid proposals do not reach the native adapter");
      assert.equal(controller.sendClipboardText("too soon"),undefined,"clipboard proposals are rate limited to one per second");
      const fileBytes=Uint8Array.from({length:40_123},(_,index)=>index%251);
      const makeFile=(name:string,bytes:Uint8Array)=>({name,type:"application/octet-stream",size:bytes.byteLength,
        slice:(start:number,end:number)=>new Blob([bytes.slice(start,end)])}) as File;
      const hostFileId=host.sendFile(makeFile("manual-host.bin",fileBytes));
      assert.ok(Number.isSafeInteger(hostFileId),"host must manually submit a file after controller capability negotiation");
      await until(()=>controllerFileOffers.length===1);
      assert.ok(hostInput.sent.some(message=>message.type==="file_offer"),"file consent stays on the reliable control channel");
      assert.equal(controller.acceptFileTransfer(hostFileId as number),true,"recipient explicitly accepts incoming file");
      await until(()=>controllerReceivedFiles.length===1);
      assert.ok(hostFileChannel.sentBinary.length>0,"file bytes use the separate lower-priority channel");
      assert.equal(hostInput.sentBinary.length,0,"file chunks do not queue behind keyboard/control events");
      assert.deepEqual(new Uint8Array(await controllerReceivedFiles[0].arrayBuffer()),fileBytes);
      const controllerBytes=Uint8Array.from({length:29_017},(_,index)=>(index*7)%253);
      const controllerFileId=controller.sendFile(makeFile("manual-controller.bin",controllerBytes));
      assert.ok(Number.isSafeInteger(controllerFileId),"controller can manually send a file in the reverse direction");
      await until(()=>hostFileOffers.length===1);
      hostPc.emitState("disconnected");
      assert.equal(host.acceptFileTransfer(controllerFileId as number),true);
      hostPc.emitState("connected");
      await until(()=>hostReceivedFiles.length===1);
      assert.ok(controllerFileChannel.sentBinary.length>0,"the same isolated stream supports reverse file direction");
      assert.equal(controllerInput.sentBinary.length,0);
      assert.deepEqual(new Uint8Array(await hostReceivedFiles[0].arrayBuffer()),controllerBytes,"recovery-state delivery retains every ordered file chunk");
      assert.equal(hostPc.closed,false);
    }finally{
      controller.close();
      host.close();
    }
  });
});

test("controller keeps file chunks on input until bulk capability is authenticated", async () => {
  await withBrowserGlobals(async () => {
    const token = "controller-file-session";
    const pc = new FakePeerConnection({ iceServers: [] });
    const controller = new ControllerPeer("session", token, new FakeSocket() as unknown as WebSocket, [], {
      onFileReceived: () => true,
    }, { createPeerConnection: () => pc as unknown as RTCPeerConnection });
    try {
      await controller.handleSignal(offer("session", "legacy-file-channel"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      const input = pc.channels.find(channel => channel.label === "input")!;
      const bulk = pc.channels.find(channel => channel.label === "file-transfer")!;
      input.onmessage?.({ data: JSON.stringify({ type: "pong", sessionToken: token, probeId: 1, fileTransferVersion: 1, qualityControlVersion: 1, qualityMode: "auto", qualityProfileApplied: true }) } as MessageEvent);
      const file = { name: "legacy.bin", type: "application/octet-stream", size: 5, slice: () => new Blob([new Uint8Array([1, 2, 3, 4, 5])]) } as unknown as File;
      const requestId = controller.sendFile(file);
      assert.ok(Number.isSafeInteger(requestId));
      input.onmessage?.({ data: JSON.stringify({ type: "file_accept", sessionToken: token, requester: "controller", requestId }) } as MessageEvent);
      await until(() => input.sentBinary.length > 0);
      assert.equal(bulk.sentBinary.length, 0, "an unadvertised bulk channel is not used");
      assert.ok(input.sentBinary.length > 0, "legacy peers receive chunks on the reliable input channel");
    } finally {
      controller.close();
    }
  });
});

test("host orders supported H.264 ahead of fallback codecs before creating its first offer", async () => {
  await withBrowserGlobals(async () => {
    const codec = (mimeType: string, sdpFmtpLine?: string) => ({ mimeType, clockRate: 90_000, sdpFmtpLine });
    const senderCodecs = [codec("video/VP8"), codec("video/rtx", "apt=96"), codec("video/H264", "profile-level-id=42e01f")];
    const receiverCodecs = [codec("video/AV1"), codec("video/H264", "profile-level-id=42e01f"), codec("video/red"), codec("video/rtx", "apt=96")];
    Object.defineProperty(globalThis, "RTCRtpSender", { configurable: true, value: { getCapabilities: () => ({ codecs: senderCodecs }) } });
    Object.defineProperty(globalThis, "RTCRtpReceiver", { configurable: true, value: { getCapabilities: () => ({ codecs: receiverCodecs }) } });
    const pc = new FakePeerConnection({ iceServers: [] });
    const { host } = await startedHost(pc, new FakeSocket());

    assert.deepEqual(pc.codecPreferenceCalls[0]?.map(item => item.mimeType), ["video/H264", "video/AV1", "video/red", "video/rtx"]);
    assert.deepEqual(pc.channelOptions.map(options => options.priority), ["high", "high", "low"]);
    assert.equal(pc.configuration.iceCandidatePoolSize, 1);
    assert.ok(pc.negotiationSteps.indexOf("codec-preferences") < pc.negotiationSteps.indexOf("create-offer"));
    host.close();
  });
});

test("host keeps encoder content hints aligned with quality mode and user preference", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const started = await startedHost(pc, new FakeSocket());
    try {
      assert.equal((started.track as MediaStreamTrack & { contentHint?: string }).contentHint, "detail");
      started.host.setPreference("text");
      assert.equal((started.track as MediaStreamTrack & { contentHint?: string }).contentHint, "text");
      started.input.onmessage?.({ data: JSON.stringify({ type: "quality_mode", sessionToken: started.token, ts: Date.now(), payload: { mode: "smooth", automatic: false } }) } as MessageEvent);
      await settle();
      assert.equal((started.track as MediaStreamTrack & { contentHint?: string }).contentHint, "motion");
      started.host.setPreference("text");
      assert.equal((started.track as MediaStreamTrack & { contentHint?: string }).contentHint, "motion");
      started.input.onmessage?.({ data: JSON.stringify({ type: "quality_mode", sessionToken: started.token, ts: Date.now(), payload: { mode: "auto", automatic: false } }) } as MessageEvent);
      await settle();
      assert.equal((started.track as MediaStreamTrack & { contentHint?: string }).contentHint, "text");
    } finally {
      started.host.close();
    }
  });
});

test("explicit game mode drives native capture to 90 fps and economy pressure can lower it",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps),true);
    try{
      assert.equal(captureFrameRates.at(-1),60,"startup remains at the default 60 fps ceiling");
      started.input.onmessage?.({data:JSON.stringify({type:"quality_mode",sessionToken:started.token,ts:Date.now(),payload:{mode:"game",automatic:false}})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),90,"only the explicit game profile raises native capture pacing");
      assert.equal(pc.appliedVideoFramerates.at(-1),90);

      started.input.onmessage?.({data:JSON.stringify({type:"quality_mode",sessionToken:started.token,ts:Date.now(),payload:{mode:"economy",automatic:true}})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),30,"quality pressure can lower the native capture request rate");
      assert.equal(pc.appliedVideoFramerates.at(-1),30);
    }finally{started.host.close();}
  });
});

test("host follows fresh controller presentation feedback when setting sender and native capture FPS",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps),true);
    try{
      started.input.onmessage?.({data:JSON.stringify({type:"quality_mode",sessionToken:started.token,ts:Date.now(),payload:{mode:"game",automatic:false}})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),90);

      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,presentationFps:60,presentationTargetFps:60})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),90,"feedback from the pre-game sender target cannot cap the newly selected profile");

      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:2,presentationFps:60,presentationTargetFps:90})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),62,"a stable 60 fps receiver caps game capture with two frames of headroom");
      assert.equal(pc.appliedVideoFramerates.at(-1),62,"sender and native capture use the same receiver-aware target");

      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:3,presentationFps:37.6,presentationTargetFps:62})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),39,"fractional receiver cadence does not get rounded into excess sender FPS");
      assert.equal(pc.appliedVideoFramerates.at(-1),39,"WebRTC and native capture preserve the two-FPS feedback headroom");

      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:4,presentationFps:30,presentationTargetFps:39})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),32);
      assert.equal(pc.appliedVideoFramerates.at(-1),32);
    }finally{started.host.close();}
  });
});

test("host lowers sender pacing from authenticated receiver freeze feedback",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps));
    try{
      assert.equal(captureFrameRates.at(-1),60);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,receiveJitterBufferMs:60_001})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),60,"out-of-range receiver feedback is ignored");
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:2,receiveFreezeDelta:2})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),15,"a fresh receiver freeze lowers sender pacing without a manual quality click");
      assert.equal(pc.appliedVideoFramerates.at(-1),15);
    }finally{started.host.close();}
  });
});

test("host lowers capture pacing when authenticated presentation tails stay long",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps),true);
    try{
      started.input.onmessage?.({data:JSON.stringify({type:"quality_mode",sessionToken:started.token,ts:Date.now(),payload:{mode:"game",automatic:false}})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),90);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,presentationFps:60,presentationTargetFps:90,presentationIntervalP95Ms:120})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),32,"a long authenticated presentation tail halves the sender pacing before average FPS drops");
      assert.equal(pc.appliedVideoFramerates.at(-1),32);
    }finally{started.host.close();}
  });
});

test("host honors a low presentation hint attached to a recovery keyframe without a target",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps));
    try{
      assert.equal(captureFrameRates.at(-1),60);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,requestKeyFrame:true,presentationVisible:true,presentationFps:1})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),5,"a recovery stall hint lowers native capture without requiring a prior sender target");
    }finally{started.host.close();}
  });
});

test("host accepts an authenticated mute stall hint without requesting a keyframe",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps));
    try{
      assert.equal(captureFrameRates.at(-1),60);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,presentationVisible:true,presentationFps:1,presentationTargetFps:60,presentationStall:true})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),5,"a mute stall hint lowers native capture without forcing a keyframe");
      assert.equal(pc.keyFrameOptionCalls.length,0);
      for(const presentationFps of [60,60,60]){
        started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:2,presentationVisible:true,presentationFps})} as MessageEvent);
        await settle();
      }
      assert.equal(captureFrameRates.at(-1),60,"fresh untargeted presentation feedback recovers capture after the authenticated stall");
    }finally{started.host.close();}
  });
});

test("host discards an untargeted recovery window across presentation visibility changes",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps));
    try{
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,presentationVisible:true,presentationFps:1,presentationStall:true})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),5);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:2,presentationVisible:false})} as MessageEvent);
      await settle();
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:3,presentationVisible:true,presentationFps:60})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),30,"foreground visibility uses its bounded probe instead of an old stall recovery window");
    }finally{started.host.close();}
  });
});

test("browser sender rejection keeps native capture at its 60 fps default",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const pc=new FakePeerConnection({iceServers:[]});
    pc.rejectVideoParameters=true;
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps),true);
    try{
      assert.equal(pc.appliedVideoFramerates.length,0,"the fake browser rejects the requested game sender parameters");
      assert.ok(captureFrameRates.length>0);
      assert.equal(captureFrameRates.at(-1),60,"native capture returns to the baseline until a sender profile is accepted");
      assert.equal(captureFrameRates.includes(90),false,"an unsupported sender target must not keep native capture at 90 fps");
      fireTimeouts(1_500);
      await settle();
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1})} as MessageEvent);
      await settle();
      const pong=started.input.sent.find(message=>message.type==="pong");
      assert.equal("targetFps" in ((pong?.senderEncoding??{}) as Record<string,unknown>),false,"unapplied browser targets are not advertised as active settings");
    }finally{started.host.close();}
  });
});

test("host still caps native capture frame rate when the browser rejects sender parameters", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.rejectVideoParameters = true;
    const captureFrameRates: number[] = [];
    const { host } = await startedHost(pc, new FakeSocket(), [], undefined, fps => captureFrameRates.push(fps));

    assert.ok(captureFrameRates.includes(60), "the capture source receives the selected profile's frame-rate ceiling");
    assert.equal(pc.appliedVideoFramerates.length, 0, "the browser sender profile remains unapplied");
    host.close();
  });
});

test("host requests a keyframe on profile changes and falls back when keyframe options are unsupported",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    try{
      await settle();
      assert.equal(pc.keyFrameOptionCalls.length,0,"the initial offer does not request a premature keyframe");
      host.setPreference("text");
      await settle();
      assert.deepEqual(pc.keyFrameOptionCalls.at(-1),[true],"connected profile changes request a synchronization frame");
    }finally{host.close();}
  });

  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    pc.rejectKeyFrameOptions=true;
    const {host}=await startedHost(pc,new FakeSocket());
    try{
      await settle();
      host.setPreference("text");
      await settle();
      assert.deepEqual(pc.keyFrameOptionCalls.at(-1),[true]);
      assert.equal(pc.appliedVideoFramerates.at(-1),15,"unsupported keyframe options fall back to the ordinary sender profile");
    }finally{host.close();}
  });
});

test("host honors bounded receiver keyframe recovery requests",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const started=await startedHost(pc,new FakeSocket());
    try{
      assert.equal(pc.keyFrameOptionCalls.length,0,"the initial sender profile does not force a keyframe");
      sendHostPing(started.input,true);
      await settle();
      assert.deepEqual(pc.keyFrameOptionCalls.at(-1),[true],"an authenticated freeze-recovery ping requests a synchronization frame");
      const requests=pc.keyFrameOptionCalls.length;
      sendHostPing(started.input,true);
      await settle();
      assert.equal(pc.keyFrameOptionCalls.length,requests,"repeated keyframe requests inside the cooldown are ignored");
    }finally{started.host.close();}
  });
});

test("host lowers native capture while the controller view is hidden and probes again when visible",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureFrameRates:number[]=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,fps=>captureFrameRates.push(fps));
    try{
      assert.equal(captureFrameRates.at(-1),60);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1,presentationVisible:false})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),5,"background keepalive lowers sender and native capture pacing");
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:2,presentationVisible:true})} as MessageEvent);
      await settle();
      assert.equal(captureFrameRates.at(-1),30,"foreground restore uses a bounded probe while collecting fresh presentation feedback");
      for(let probeId=3;probeId<=5;probeId++){
        started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId,presentationVisible:true,presentationFps:60,presentationTargetFps:30})} as MessageEvent);
        await settle();
      }
      assert.equal(captureFrameRates.at(-1),60,"three fresh foreground feedback windows restore sender capture pacing");
    }finally{started.host.close();}
  });
});

test("host adapts bitrate downward immediately, smooths recovery and clears stale limits after stats failure", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let now = 1_000;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.stats.set("transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" });
    const pair = { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 600_000 };
    pc.stats.set("pair", pair);
    let host: HostPeer | undefined;
    const sample = async (bandwidth?: number, failStats = false, elapsed = 1_500) => {
      now += elapsed;
      if (bandwidth !== undefined) pair.availableOutgoingBitrate = bandwidth;
      pc.failStats = failStats;
      fireTimeouts(1_500);
      await settle();
    };
    try {
      host = (await startedHost(pc, new FakeSocket())).host;
      await sample();
      await sample();
      await sample();
      await sample();
      assert.equal(pc.appliedVideoBitrates.at(-1), 480_000);
      await sample(400_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), 320_000, "a lower bandwidth cap applies without the recovery hysteresis");
      const updateCount = pc.appliedVideoBitrates.length;
      await sample(500_000);
      assert.equal(pc.appliedVideoBitrates.length, updateCount, `small upward changes do not churn sender parameters: ${pc.appliedVideoBitrates.join(",")}`);
      await sample(0);
      assert.equal(pc.appliedVideoBitrates.at(-1), 64_000, "a zero estimate reduces video load while preserving a small nonzero recovery stream");
      await sample(undefined, true, 6_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), 500_000, "an expired bandwidth cap is cleared when stats resume failing");
    } finally {
      host?.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("host lowers sender bitrate immediately but requires three good BWE samples to restore its ceiling", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let now = 1_000;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.stats.set("transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" });
    const pair = { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 8_000_000 };
    pc.stats.set("pair", pair);
    const telemetry: VideoTelemetry[] = [];
    let host: HostPeer | undefined;
    const sample = async (bandwidth: number, elapsed = 1_500) => {
      now += elapsed;
      pair.availableOutgoingBitrate = bandwidth;
      fireTimeouts(1_500);
      await settle();
    };
    try {
      host = (await startedHost(pc, new FakeSocket(), [], value => telemetry.push(value))).host;
      await settle();
      const initialCeiling = pc.appliedVideoBitrates.at(-1);
      assert.ok(typeof initialCeiling === "number", "host applies its initial sender bitrate ceiling");
      await sample(2_400_000);
      const reducedCeiling = pc.appliedVideoBitrates.at(-1);
      assert.ok(typeof reducedCeiling === "number" && reducedCeiling < initialCeiling, "one low BWE sample lowers the sender ceiling immediately");
      await sample(2_500_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), reducedCeiling, "one good BWE sample does not raise the sender ceiling");
      await sample(2_500_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), reducedCeiling, "two consecutive good BWE samples do not raise the sender ceiling");
      await sample(2_500_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), reducedCeiling, "small ceiling recovery stays below parameter-write hysteresis");
      assert.equal(telemetry.at(-1)?.targetBitrateKbps, Math.round(reducedCeiling! / 1_000), "telemetry reports the sender's applied ceiling during recovery hysteresis");
      await sample(8_000_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), reducedCeiling, "one large BWE sample does not jump past the filtered ceiling");
      await sample(8_000_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), reducedCeiling, "two large BWE samples do not jump past the filtered ceiling");
      await sample(8_000_000);
      const restoredCeiling = pc.appliedVideoBitrates.at(-1);
      assert.equal(restoredCeiling, 2_920_000, "the third consecutive higher BWE sample raises the sender ceiling in a bounded recovery step");
      await sample(2_400_000);
      const reducedAgain = pc.appliedVideoBitrates.at(-1);
      assert.ok(typeof reducedAgain === "number" && reducedAgain < restoredCeiling, "a fresh low sample lowers the restored ceiling immediately");
      await sample(8_000_000, 6_000);
      assert.ok((pc.appliedVideoBitrates.at(-1) ?? 0) > (reducedAgain ?? 0), "the first valid BWE sample after stale telemetry reinitializes its ceiling");
    } finally {
      host?.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("host applies a zero outgoing-bandwidth estimate without disabling recovery traffic", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.stats.set("transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" });
    const pair = { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 8_000_000 };
    pc.stats.set("pair", pair);
    let host: HostPeer | undefined;
    try {
      host = (await startedHost(pc, new FakeSocket())).host;
      await settle();
      const initialCeiling = pc.appliedVideoBitrates.at(-1);
      assert.ok(typeof initialCeiling === "number" && initialCeiling > 0);
      pair.availableOutgoingBitrate = 0;
      fireTimeouts(1_500);
      await settle();
      assert.equal(pc.appliedVideoBitrates.at(-1), 64_000, "a valid zero estimate applies a small recovery floor instead of disabling video");
    } finally {
      host?.close();
    }
  });
});

test("host keeps the sender recovery floor after a zero-bandwidth outage", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let now = 1_000;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.stats.set("transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" });
    const pair = { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 8_000_000 };
    pc.stats.set("pair", pair);
    let host: HostPeer | undefined;
    const sample = async (bandwidth: number) => {
      now += 1_500;
      pair.availableOutgoingBitrate = bandwidth;
      fireTimeouts(1_500);
      await settle();
    };
    try {
      host = (await startedHost(pc, new FakeSocket())).host;
      await settle();
      await sample(0);
      assert.equal(pc.appliedVideoBitrates.at(-1), 64_000);
      await sample(8_000_000);
      await sample(8_000_000);
      assert.equal(pc.appliedVideoBitrates.at(-1), 64_000, "two healthy estimates retain the recovery floor during recovery hysteresis");
      await sample(8_000_000);
      assert.ok((pc.appliedVideoBitrates.at(-1) ?? 0) > 64_000, "the first confirmed recovery window raises the small recovery floor in a bounded step");
    } finally {
      host?.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("host restarts bitrate recovery after a failed WebRTC stats sample",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    pc.stats.set("transport",{id:"transport",type:"transport",selectedCandidatePairId:"pair"});
    const pair={id:"pair",type:"candidate-pair",availableOutgoingBitrate:8_000_000};
    pc.stats.set("pair",pair);
    let host:HostPeer|undefined;
    const sample=async(bandwidth:number,failStats=false)=>{
      now+=1_500;pair.availableOutgoingBitrate=bandwidth;pc.failStats=failStats;
      fireTimeouts(1_500);await settle();
    };
    try{
      host=(await startedHost(pc,new FakeSocket())).host;
      await settle();
      await sample(2_400_000);
      const reduced=pc.appliedVideoBitrates.at(-1);
      assert.ok(typeof reduced==="number");
      await sample(8_000_000);
      await sample(8_000_000);
      assert.equal(pc.appliedVideoBitrates.at(-1),reduced,"two fresh high estimates do not restore the bitrate ceiling");
      await sample(8_000_000,true);
      await sample(8_000_000);
      assert.equal(pc.appliedVideoBitrates.at(-1),reduced,"a failed stats window breaks the consecutive-high-estimate recovery streak");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host telemetry reports browser encoder target relative to the active bandwidth ceiling", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let now = 1_000;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.stats.set("transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" });
    pc.stats.set("pair", { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 400_000 });
    pc.stats.set("outbound", { id: "outbound", type: "outbound-rtp", kind: "video", timestamp: 1_000, bytesSent: 10_000, targetBitrate: 200_000, totalPacketSendDelay: 0, packetsSent: 10 });
    const telemetry: VideoTelemetry[] = [];
    let host: HostPeer | undefined;
    try {
      const started = await startedHost(pc, new FakeSocket(), [], value => telemetry.push(value));
      host = started.host;
      fireTimeouts(1_500);
      await settle();
      pc.stats.set("outbound", { id: "outbound", type: "outbound-rtp", kind: "video", timestamp: 2_500, bytesSent: 20_000, targetBitrate: 200_000, totalPacketSendDelay: 0.01, packetsSent: 20 });
      fireTimeouts(1_500);
      await settle();
      assert.equal(telemetry.at(-1)?.targetBitrateKbps, 320);
      assert.equal(telemetry.at(-1)?.adaptiveBitratePressure,"bandwidth","the 80-percent capacity ceiling is below the requested video profile");
      assert.equal(telemetry.at(-1)?.targetFps, 60,"host telemetry retains the requested frame-rate ceiling separately from the applied capture rate in the pong summary");
      assert.equal(telemetry.at(-1)?.encoderTargetKbps, 200);
      assert.equal(telemetry.at(-1)?.encoderTargetRatioPercent, 62.5);
      assert.equal(telemetry.at(-1)?.sendQueueMs, 1);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:1})} as MessageEvent);
      await settle();
      const pong=started.input.sent.find(message=>message.type==="pong");
      assert.equal((pong?.senderEncoding as Record<string,unknown>|undefined)?.sendQueueMs,1);
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:2,receiveJitterBufferMs:160,receiveFreezeDelta:1,receiveDroppedFramePercent:12})} as MessageEvent);
      await settle();
      fireTimeouts(1_500);
      await settle();
      started.input.sent.length=0;
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:3})} as MessageEvent);
      await settle();
      const feedbackPong=started.input.sent.at(-1);
      const senderEncoding=feedbackPong?.senderEncoding as Record<string,unknown>|undefined;
      assert.equal(senderEncoding?.receiveJitterBufferMs,160,"host pong exposes fresh receiver buffer pressure for diagnostics");
      assert.equal(senderEncoding?.receiveFreezeDelta,1);
      assert.equal(senderEncoding?.receiveDroppedFramePercent,12);
      assert.equal(senderEncoding?.adaptiveBitratePressure,"bandwidth","the authenticated heartbeat carries the current host bitrate-pressure summary");
    } finally {
      host?.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("controller surfaces fresh host encoder targets from authenticated heartbeat pong",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    const telemetry:VideoTelemetry[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>{if(sample)telemetry.push(sample);}},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-encoding-summary"));
      emitLiveVideoTrack(pc);
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:999,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:90,targetBitrateKbps:9_000,encoderTargetKbps:9_000,encoderTargetRatioPercent:100,sendQueueMs:500}})} as MessageEvent);
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.equal(telemetry.at(-1)?.remoteTargetBitrateKbps,undefined,"uncorrelated pong cannot update remote encoding telemetry");
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:90,targetBitrateKbps:320,appliedBitrateKbps:240,encoderTargetKbps:200,encoderTargetRatioPercent:83.3,sendQueueMs:60_000}})} as MessageEvent);
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.equal(telemetry.at(-1)?.remoteTargetBitrateKbps,320);
      assert.equal(telemetry.at(-1)?.remoteAppliedBitrateKbps,240);
      assert.equal(telemetry.at(-1)?.remoteTargetFps,90);
      assert.equal(telemetry.at(-1)?.remoteEncoderTargetKbps,200);
      assert.equal(telemetry.at(-1)?.remoteEncoderTargetRatioPercent,83.3);
      assert.equal(telemetry.at(-1)?.remoteSendQueueMs,60_000,"the maximum accepted remote queue delay is inclusive");
      now=7_000;
      fireTimeouts(2_000);
      await settle();
      assert.equal(telemetry.at(-1)?.remoteTargetBitrateKbps,undefined,"stale host target telemetry expires locally");
      assert.equal(telemetry.at(-1)?.remoteAppliedBitrateKbps,undefined,"applied host cap expires with the authenticated sender summary");
      assert.equal(telemetry.at(-1)?.remoteTargetFps,undefined,"the remote frame-rate target expires with the same authenticated freshness window");
      assert.equal(telemetry.at(-1)?.remoteSendQueueMs,undefined,"remote queue telemetry expires with the same authenticated freshness window");
    }finally{controller.close();if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");}
  });
});

test("controller accepts legacy host encoder heartbeat without sender queue telemetry",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const pc=new FakePeerConnection({iceServers:[]});
    const telemetry:VideoTelemetry[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>{if(sample)telemetry.push(sample);}},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-encoding-summary-legacy"));
      emitLiveVideoTrack(pc);
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:60,targetBitrateKbps:320}})} as MessageEvent);
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.equal(telemetry.at(-1)?.remoteTargetBitrateKbps,320,"legacy sender summaries remain usable");
      assert.equal(telemetry.at(-1)?.remoteSendQueueMs,undefined,"older peers may omit queue telemetry");
    }finally{controller.close();}
  });
});

test("controller rejects out-of-range host encoder telemetry",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const pc=new FakePeerConnection({iceServers:[]});
    const telemetry:VideoTelemetry[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>{if(sample)telemetry.push(sample);}},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-encoding-summary-invalid"));
      emitLiveVideoTrack(pc);
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:60,targetBitrateKbps:320,sendQueueMs:60_001,appliedBitrateKbps:1_000_000,encoderTargetKbps:-2,encoderTargetRatioPercent:10_000}})} as MessageEvent);
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.equal(telemetry.at(-1)?.remoteTargetBitrateKbps,320,"valid summary fields survive independently invalid queue telemetry");
      assert.equal(telemetry.at(-1)?.remoteAppliedBitrateKbps,undefined,"out-of-range applied sender caps are ignored");
      assert.equal(telemetry.at(-1)?.remoteTargetFps,60);
      assert.equal(telemetry.at(-1)?.remoteEncoderTargetKbps,undefined);
      assert.equal(telemetry.at(-1)?.remoteEncoderTargetRatioPercent,undefined);
      assert.equal(telemetry.at(-1)?.remoteSendQueueMs,undefined,"out-of-range remote queue values are ignored");
    }finally{controller.close();}
  });
});

test("host lowers frame rate when encoding misses its target budget without a limitation reason", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let now = 1_000;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    const pc = new FakePeerConnection({ iceServers: [] });
    const telemetry: VideoTelemetry[] = [];
    const captureFrameRates: number[] = [];
    let timestamp = 1_000;
    let framesEncoded = 0;
    let totalEncodeTime = 0;
    let host: HostPeer | undefined;
    const sample = async () => {
      now += 1_500;
      timestamp += 1_500;
      framesEncoded += 1;
      totalEncodeTime += 0.014;
      pc.stats.set("outbound-video", {
        id: "outbound-video",
        type: "outbound-rtp",
        kind: "video",
        timestamp,
        bytesSent: framesEncoded * 1_000,
        framesEncoded,
        totalEncodeTime,
      });
      fireTimeouts(1_500);
      await settle();
    };
    try {
      host = (await startedHost(pc, new FakeSocket(), [], sample => telemetry.push(sample), fps => captureFrameRates.push(fps))).host;
      assert.equal(pc.appliedVideoFramerates.at(-1), 60, "Balanced applies the 60 fps sender profile");

      await sample();
      assert.equal(telemetry.at(-1)?.encodeMs, undefined, "the initial RTP counters establish a baseline");
      await sample();
      assert.ok((telemetry.at(-1)?.encodeMs ?? 0) > 13.3, "the first encode-time delta exceeds 80% of the 60 fps frame budget");
      assert.equal(telemetry.at(-1)?.qualityLimitation, undefined, "the browser provides no limitation reason");
      assert.equal(pc.appliedVideoFramerates.at(-1), 60, "one pressure sample does not lower the applied profile");

      await sample();
      assert.ok((telemetry.at(-1)?.encodeMs ?? 0) > 13.3, "the second encode-time delta remains above the frame-budget threshold");
      assert.equal(telemetry.at(-1)?.qualityLimitation, undefined, "the browser still provides no limitation reason");
      assert.equal(pc.appliedVideoFramerates.at(-1), 30, "sustained pressure applies the Constrained 30 fps sender profile");
      assert.deepEqual([captureFrameRates[0], captureFrameRates.at(-1)], [60, 30], "capture receives the applied Balanced-to-Constrained frame-rate transition");
    } finally {
      host?.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("host caps automatic sharp quality after sustained non-power-efficient encoder reports", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    Object.defineProperty(window, "setTimeout", { configurable: true, value: globalThis.setTimeout });
    Object.defineProperty(window, "clearTimeout", { configurable: true, value: globalThis.clearTimeout });
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let now = 1_000;
    let timestamp = 1_000;
    let framesEncoded = 1;
    let bytesSent = 1_000;
    let powerEfficientEncoder = true;
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.stats.set("transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" });
    pc.stats.set("pair", { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 20_000_000, currentRoundTripTime: .03 });
    const outbound = { id: "outbound-video", type: "outbound-rtp", kind: "video", timestamp, bytesSent, framesEncoded, powerEfficientEncoder };
    pc.stats.set(outbound.id, outbound);
    let host: HostPeer | undefined;
    const sample = async () => {
      now += 1_500;
      timestamp += 1_500;
      framesEncoded += 30;
      bytesSent += 10_000;
      Object.assign(outbound, { timestamp, bytesSent, framesEncoded, powerEfficientEncoder });
      fireTimeouts(1_500);
      await settle();
    };
    try {
      host = (await startedHost(pc, new FakeSocket())).host;
      await settle();
      assert.equal(pc.appliedVideoBitrates.at(-1), 8_000_000, "the initial automatic profile is Balanced for a 1080p source");
      await sample();
      await sample();
      await sample();
      assert.equal(pc.appliedVideoBitrates.at(-1), 12_000_000, "automatic quality begins a bounded bitrate ramp toward Sharp");
      powerEfficientEncoder = false;
      await sample();
      assert.equal(pc.appliedVideoBitrates.at(-1), 16_000_000, "one non-power-efficient report does not cap a transient observation");
      await sample();
      assert.equal(pc.appliedVideoBitrates.at(-1), 8_000_000, "sustained non-power-efficient reports cap the automatic profile at Balanced");
    } finally {
      host?.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("host lowers frame rate when successive WebRTC windows report dropped frames",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000,timestamp=1_000,framesEncoded=30,framesDropped=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    const telemetry:VideoTelemetry[]=[];
    let host:HostPeer|undefined;
    const sample=async()=>{
      now+=1_500;timestamp+=1_500;framesEncoded+=18;framesDropped+=12;
      pc.stats.set("outbound-video",{id:"outbound-video",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded,framesDropped,qualityLimitationReason:"none"});
      fireTimeouts(1_500);await settle();
    };
    try{
      host=(await startedHost(pc,new FakeSocket(),[],value=>telemetry.push(value))).host;
      await settle();
      assert.equal(pc.appliedVideoFramerates.at(-1),60);
      fireTimeouts(1_500);
      await settle();
      await sample();
      assert.equal(telemetry.at(-1)?.droppedFramePercent,undefined,"the first statistics record establishes a baseline");
      await sample();
      assert.equal(telemetry.at(-1)?.droppedFramePercent,40);
      assert.equal(pc.appliedVideoFramerates.at(-1),60,"one dropped-frame window does not change quality");
      await sample();
      assert.equal(telemetry.at(-1)?.droppedFramePercent,40);
      assert.equal(pc.appliedVideoFramerates.at(-1),30,"sustained dropped frames apply the constrained sender profile");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host lowers sender frame rate after repeated remote-inbound packet loss reports",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000,timestamp=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    const outbound={id:"outbound-video",type:"outbound-rtp",kind:"video",timestamp,bytesSent:1_000,framesEncoded:30};
    const remoteInbound={id:"remote-video",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:100,packetsLost:0};
    pc.stats.set(outbound.id,outbound);pc.stats.set(remoteInbound.id,remoteInbound);
    const telemetry:VideoTelemetry[]=[];
    let host:HostPeer|undefined;
    const sample=async()=>{
      const previousSampleCount=telemetry.length;
      now+=1_500;timestamp+=1_500;outbound.timestamp=timestamp;outbound.bytesSent+=10_000;outbound.framesEncoded+=30;
      remoteInbound.timestamp=timestamp;remoteInbound.packetsReceived+=90;remoteInbound.packetsLost+=10;
      for(let attempt=0;attempt<4&&telemetry.length===previousSampleCount;attempt++){fireTimeouts(1_500);await settle();}
      assert.ok(telemetry.length>previousSampleCount,"the fake stats timer must publish each requested sample window");
    };
    try{
      host=(await startedHost(pc,new FakeSocket(),[],value=>telemetry.push(value))).host;
      await settle();
      assert.equal(pc.appliedVideoFramerates.at(-1),60);
      fireTimeouts(1_500);
      await settle();
      await sample();
      assert.equal(telemetry.at(-1)?.remotePacketLossPercent,10);
      assert.equal(pc.appliedVideoFramerates.at(-1),60,"one remote loss report cannot change sender quality");
      await sample();
      assert.equal(telemetry.at(-1)?.remotePacketLossPercent,10);
      assert.equal(pc.appliedVideoFramerates.at(-1),30,"sustained remote loss lowers the sender profile");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host lowers sender bitrate after sustained remote-inbound video jitter",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000,timestamp=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    const outbound={id:"outbound-video",type:"outbound-rtp",kind:"video",timestamp,bytesSent:1_000,framesEncoded:30};
    const remoteInbound={id:"remote-video",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:100,packetsLost:0,jitter:0};
    pc.stats.set(outbound.id,outbound);pc.stats.set(remoteInbound.id,remoteInbound);
    const telemetry:VideoTelemetry[]=[];
    let host:HostPeer|undefined;
    const sample=async(jitter:number)=>{
      now+=1_500;timestamp+=1_500;outbound.timestamp=timestamp;outbound.bytesSent+=10_000;outbound.framesEncoded+=30;
      remoteInbound.timestamp=timestamp;remoteInbound.packetsReceived+=100;remoteInbound.jitter=jitter;
      fireTimeouts(1_500);await settle();
    };
    try{
      host=(await startedHost(pc,new FakeSocket(),[],value=>telemetry.push(value))).host;
      await settle();
      assert.equal(pc.appliedVideoBitrates.at(-1),8_000_000);
      await sample(0);
      await sample(.05);
      assert.equal(telemetry.at(-1)?.remoteJitterMs,50);
      assert.equal(pc.appliedVideoBitrates.at(-1),8_000_000,"one pressured jitter window does not lower the configured ceiling");
      await sample(.05);
      const moderateBitrate=pc.appliedVideoBitrates.at(-1)??0;
      assert.ok(moderateBitrate>0&&moderateBitrate<=6_000_000,"sustained jitter applies a bounded moderate ceiling, including the simultaneous profile downshift");
      await sample(.12);
      assert.equal(pc.appliedVideoBitrates.at(-1),moderateBitrate,"one severe jitter window does not escalate the ceiling");
      await sample(.12);
      assert.ok((pc.appliedVideoBitrates.at(-1)??Infinity)<moderateBitrate,"sustained severe jitter applies a stronger bitrate ceiling");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host lowers native capture frame rate after sustained RTP send queue pressure",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000,timestamp=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    const outbound={id:"outbound-queue-frame",type:"outbound-rtp",kind:"video",timestamp,bytesSent:1_000,framesEncoded:30,packetsSent:100,totalPacketSendDelay:1};
    pc.stats.set(outbound.id,outbound);
    let host:HostPeer|undefined;
    const sample=async()=>{
      now+=1_500;timestamp+=1_500;outbound.timestamp=timestamp;outbound.bytesSent+=10_000;outbound.framesEncoded+=30;outbound.packetsSent+=20;outbound.totalPacketSendDelay+=.6;
      fireTimeouts(1_500);await settle();
    };
    try{
      host=(await startedHost(pc,new FakeSocket())).host;
      await settle();
      assert.equal(pc.appliedVideoFramerates.at(-1),60);
      await sample();
      await sample();
      assert.equal(pc.appliedVideoFramerates.at(-1),60,"one fresh queue interval does not alter the capture rate");
      await sample();
      assert.equal(pc.appliedVideoFramerates.at(-1),48,"sustained 30 ms packet queueing caps capture to 80 percent");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host lowers sender bitrate after sustained remote packet loss",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000,timestamp=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    pc.stats.set("transport",{id:"transport",type:"transport",selectedCandidatePairId:"pair-loss"});
    const pair={id:"pair-loss",type:"candidate-pair",availableOutgoingBitrate:8_000_000};
    pc.stats.set(pair.id,pair);
    const outbound={id:"outbound-loss",type:"outbound-rtp",kind:"video",timestamp,bytesSent:1_000,framesEncoded:30};
    const remoteInbound={id:"remote-loss",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:100,packetsLost:0,jitter:0};
    pc.stats.set(outbound.id,outbound);pc.stats.set(remoteInbound.id,remoteInbound);
    const telemetry:VideoTelemetry[]=[];
    let host:HostPeer|undefined;
    const sample=async(lost:number,bandwidth?:number)=>{
      now+=1_500;timestamp+=1_500;outbound.timestamp=timestamp;outbound.bytesSent+=10_000;outbound.framesEncoded+=30;
      if(bandwidth!=null)pair.availableOutgoingBitrate=bandwidth;
      remoteInbound.timestamp=timestamp;remoteInbound.packetsReceived+=100-lost;remoteInbound.packetsLost+=lost;
      fireTimeouts(1_500);await settle();
    };
    try{
      host=(await startedHost(pc,new FakeSocket(),[],value=>telemetry.push(value))).host;
      await settle();
      assert.equal(pc.appliedVideoBitrates.at(-1),8_000_000);
      await sample(0);
      await sample(5);
      assert.equal(telemetry.at(-1)?.remotePacketLossPercent,5);
      await sample(5,2_000_000);
      const ordinaryLossBitrate=pc.appliedVideoBitrates.at(-1)!;
      assert.ok(ordinaryLossBitrate<8_000_000,"sustained ordinary loss lowers the active auto-quality bitrate");
      await sample(5,2_000_000);
      const stableAppliedBitrate=pc.appliedVideoBitrates.at(-1)!;
      assert.equal(telemetry.at(-1)?.targetBitrateKbps,Math.round(stableAppliedBitrate/1000),"after the automatic quality tier settles, telemetry and the applied sender cap use identical bandwidth/loss limits");
      assert.equal(telemetry.at(-1)?.appliedBitrateKbps,Math.round(stableAppliedBitrate/1000),"applied sender telemetry reports the cap actually written to RTCRtpSender");
      await sample(12);
      await sample(12);
      assert.ok(pc.appliedVideoBitrates.at(-1)!<ordinaryLossBitrate,"sustained severe loss applies a stronger bitrate ceiling");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host echoes authenticated automatic quality origin separately from manual preference",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    let host:HostPeer|undefined;
    try{
      const started=await startedHost(pc,new FakeSocket());host=started.host;
      const sendMode=async(mode:string,automatic:boolean)=>{
        started.input.onmessage?.({data:JSON.stringify({type:"quality_mode",sessionToken:started.token,ts:Date.now(),payload:{mode,automatic}})} as MessageEvent);
        await settle();
        return started.input.sent.filter(message=>message.type==="quality_mode_status").at(-1);
      };
      const adapted=await sendMode("economy",true);
      assert.equal(adapted?.mode,"economy");assert.equal(adapted?.automatic,true);
      const manual=await sendMode("sharp",false);
      assert.equal(manual?.mode,"sharp");assert.equal(manual?.automatic,false);
      const statusesBeforeInvalidAutomaticMode=started.input.sent.filter(message=>message.type==="quality_mode_status").length;
      await sendMode("sharp",true);
      assert.equal(started.input.sent.filter(message=>message.type==="quality_mode_status").length,statusesBeforeInvalidAutomaticMode,"automatic source marker cannot claim an unsupported automatic mode");
    }finally{host?.close();}
  });
});

test("controller ignores delayed quality acknowledgements superseded by a newer manual choice",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const observed:Array<{mode:string;automatic:boolean}>=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{
      onQualityControl:sample=>observed.push({mode:sample.mode,automatic:sample.automatic}),
    },{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-quality-ack-order"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      observed.length=0;

      assert.equal(controller.setQualityMode("economy"),true);
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:2,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityModeAutomatic:false,qualityProfileApplied:true})} as MessageEvent);
      assert.deepEqual(observed,[],"a delayed heartbeat snapshot cannot overwrite the latest manual preference");
      input.onmessage?.({data:JSON.stringify({type:"quality_mode_status",sessionId:"session",mode:"economy",applied:true,automatic:true})} as MessageEvent);
      assert.deepEqual(observed,[],"an automatic economy acknowledgement cannot confirm a manual economy request");

      assert.equal(controller.setQualityMode("sharp"),true);
      input.onmessage?.({data:JSON.stringify({type:"quality_mode_status",sessionId:"session",mode:"economy",applied:true,automatic:false})} as MessageEvent);
      assert.deepEqual(observed,[],"a delayed acknowledgement for the superseded manual mode is ignored");
      input.onmessage?.({data:JSON.stringify({type:"quality_mode_status",sessionId:"session",mode:"sharp",applied:true,automatic:false})} as MessageEvent);
      assert.deepEqual(observed,[{mode:"sharp",automatic:false}]);
    }finally{controller.close();}
  });
});

test("host wires fresh native GPU timing into sender frame-rate adaptation",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    let host:HostPeer|undefined;
    const sample=async(p95Ms:number)=>{
      host!.setCaptureTiming({samples:20,gpuImageTiming:{samples:20,p50Ms:p95Ms/2,p95Ms}});
      now+=1_500;fireTimeouts(1_500);await settle();
    };
    try{
      host=(await startedHost(pc,new FakeSocket())).host;
      await settle();
      assert.equal(pc.appliedVideoFramerates.at(-1),60);
      await sample(9);
      assert.equal(pc.appliedVideoFramerates.at(-1),60,"one fresh native GPU timing report is not enough to downgrade");
      await sample(9);
      assert.equal(pc.appliedVideoFramerates.at(-1),30,"repeated native GPU pressure lowers the host capture and sender rate");
      await sample(33);
      assert.equal(pc.appliedVideoFramerates.at(-1),15,"severe fresh GPU timing applies the existing emergency reduction");
    }finally{
      host?.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

function sendHostPing(input: FakeChannel, requestKeyFrame = false) {
  input.onmessage?.({ data: JSON.stringify({ type: "ping", sessionToken: "host-session-token", ts: Date.now(), probeId: 1, ...(requestKeyFrame ? { requestKeyFrame: true } : {}) }) } as MessageEvent);
}

function setInboundVideoJitter(pc: FakePeerConnection, jitterSeconds: number) {
  pc.stats.set("inbound-video", {
    id: "inbound-video",
    type: "inbound-rtp",
    kind: "video",
    timestamp: 0,
    bytesReceived: 0,
    jitter: jitterSeconds,
  });
}

function sendGameModeStatus(input: FakeChannel) {
  input.onmessage?.({
    data: JSON.stringify({ type: "quality_mode_status", sessionId: "session", mode: "game", applied: true }),
  } as MessageEvent);
}

test("host starts one ICE-restart offer, sends its SDP before matching candidates, and waits for a connected transition", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const socket = new FakeSocket();
    const captureFrameRates:number[]=[];
    const { host, delivered, input } = await startedHost(pc, socket, [], undefined, fps => captureFrameRates.push(fps));
    assert.equal(captureFrameRates.at(-1),60,"the connected host starts at its selected video profile rate");
    assert.equal(pc.keyFrameOptionCalls.length,0,"initial transport setup does not force an unnecessary keyframe");
    sendHostPing(input);
    await settle();
    assert.equal(delivered.filter(command => command === "renew_input_lease").length, 1);

    pc.emitState("disconnected");
    pc.emitState("disconnected");
    await until(() => pc.offerOptions.some(options => options?.iceRestart === true));
    await settle();
    assert.equal(captureFrameRates.at(-1),5,"transport suspension reduces native capture work during ICE recovery");

    assert.equal(pc.offerOptions.filter(options => options?.iceRestart === true).length, 1);
    const restartIndex = socket.sent.findIndex(message => message.type === "offer" && (message.payload as Description).sdp?.includes("host-restart"));
    assert.ok(restartIndex >= 0, "host must signal the restart offer");
    const restartCandidates = socket.sent.map((message, index) => ({ message, index }))
      .filter(({ message }) => message.type === "ice" && (message.payload as RTCIceCandidateInit).usernameFragment === "host-restart");
    assert.equal(restartCandidates.length, 1, "stale ICE credentials must not be sent");
    assert.ok(restartIndex < restartCandidates[0].index, "restart SDP must precede its candidates");

    pc.connectionState = "connected"; // State value alone is not a post-restart transition.
    await host.handleSignal({ type: "answer", sessionId: "session", ts: Date.now(), payload: { type: "answer", sdp: "v=0\r\na=ice-ufrag:controller-restart\r\n" } });
    sendHostPing(input);
    await settle();
    assert.equal(captureFrameRates.at(-1),5,"pre-connected sender negotiation cannot resume high-rate native capture");
    assert.equal(delivered.filter(command => command === "renew_input_lease").length, 1);

    pc.emitState("connected");
    sendHostPing(input);
    await settle();
    assert.equal(captureFrameRates.at(-1),60,"native capture returns to the selected profile after transport recovery");
    assert.deepEqual(pc.keyFrameOptionCalls.at(-1),[true],
      "transport recovery requests a keyframe after sender parameters were restored during negotiation");
    assert.equal(delivered.filter(command => command === "renew_input_lease").length, 2);
    host.close();
  });
});

test("host re-announces the current voice source after ICE recovery", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const socket = new FakeSocket();
    const { host, input } = await startedHost(pc, socket);
    try {
      await host.replaceVoiceTrack(hostAudioTrack(pc));
      assert.equal(host.setVoiceSource("microphone"), true);
      input.sent.length = 0;

      pc.emitState("disconnected");
      await until(() => pc.offerOptions.some(options => options?.iceRestart === true));
      pc.connectionState = "connected";
      await host.handleSignal({ type: "answer", sessionId: "session", ts: Date.now(), payload: { type: "answer", sdp: "v=0\r\na=ice-ufrag:controller-voice-restart\r\n" } });
      pc.emitState("connected");
      await settle();

      assert.ok(input.sent.some(message => message.type === "voice_source" && message.source === "microphone"),
        "recovery re-synchronizes the active voice source without requiring a new user action");
    } finally {
      await host.stopVoiceShare();
      host.close();
    }
  });
});

test("an established host retries one ICE restart after WebRTC enters failed state", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const socket = new FakeSocket();
    const failures: string[] = [];
    const { host } = await startedHost(pc, socket, failures);
    try {
      pc.emitState("failed");
      await until(() => pc.offerOptions.some(options => options?.iceRestart === true));
      assert.equal(pc.offerOptions.filter(options => options?.iceRestart === true).length, 1,
        "failed transport starts one bounded ICE restart instead of ending the established session immediately");
      assert.equal(failures.length, 0);
      pc.connectionState = "connected";
      await host.handleSignal({ type: "answer", sessionId: "session", ts: Date.now(), payload: { type: "answer", sdp: "v=0\r\na=ice-ufrag:controller-failed-restart\r\n" } });
      pc.emitState("connected");
      await settle();
      assert.equal(pc.closed, false);
      assert.deepEqual(failures, []);
    } finally {
      host.close();
    }
  });
});

test("controller answers a second ICE-restart offer on its existing peer and resumes only after connection transition", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const socket = new FakeSocket();
    let factoryCalls = 0;
    const controller = new ControllerPeer("session", "controller-token", socket as unknown as WebSocket, [], {}, {
      loadIceServers: async () => [],
      createPeerConnection: () => { factoryCalls++; return pc as unknown as RTCPeerConnection; },
    });

    await controller.handleSignal(offer("session", "host-initial"));
    pc.emitState("connected");
    const input = pc.channels.find(channel => channel.label === "input")!;
    input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:999,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
    await settle();
    input.sent.length=0;
    const before = input.sent.length;
    assert.equal(controller.setQualityMode("sharp"),true,"a live manual profile is accepted before transport suspension");
    input.sent.length=0;
    pc.emitState("disconnected");
    assert.equal(controller.setQualityMode("economy"),true,"the latest explicit mode is queued while ICE recovery suspends transport input");
    assert.equal(input.sent.filter(message=>message.type==="quality_mode").length,0,"the queued preference waits for transport recovery");
    pc.connectionState = "connected"; // No connected event has arrived for this recovery yet.
    await controller.handleSignal(offer("session", "host-restart"));

    assert.equal(factoryCalls, 1, "restart must reuse the existing PeerConnection");
    assert.equal(pc.remoteDescriptions.length, 2);
    assert.equal(pc.answerCount, 2);
    assert.equal(socket.sent.filter(message => message.type === "answer").length, 2);
    assert.equal(input.sent.slice(before).filter(message => message.type === "release_all").length, 1,
      "disconnect releases held input before completing ICE restart");
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), false);

    pc.emitState("connected");
    assert.equal(input.sent.slice(before).filter(message => message.type === "release_all").length, 2,
      "reconnection re-establishes a clean input state");
    const restoredMode=input.sent.filter(message=>message.type==="quality_mode");
    assert.equal(restoredMode.length,1,"reconnection sends one authoritative quality selection");
    assert.deepEqual(restoredMode[0]?.payload,{mode:"economy",automatic:false},
      "reconnection preserves the latest explicit user mode rather than replacing it with an automatic default");
    controller.close();
  });
});

test("restart offer failure closes the peer", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const socket = new FakeSocket();
    const failures: string[] = [];
    const { host } = await startedHost(pc, socket, failures);
    pc.rejectRestartOffer = true;
    pc.emitState("disconnected");
    await until(() => pc.closed);
    assert.deepEqual(failures, ["negotiation_failed"]);
    assert.equal(socket.sent.filter(message => message.type === "offer" && (message.payload as Description).sdp?.includes("host-restart")).length, 0);
    host.close();
  });
});

test("closing during asynchronous ICE restart prevents the late offer from being signaled", async () => {
  await withBrowserGlobals(async () => {
    let resolveOffer!: (value: Description) => void;
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.deferredRestartOffer = { promise: new Promise(resolve => { resolveOffer = resolve; }), resolve: value => resolveOffer(value) };
    const socket = new FakeSocket();
    const { host } = await startedHost(pc, socket);
    const initialOfferCount = socket.sent.filter(message => message.type === "offer").length;
    pc.emitState("disconnected");
    await until(() => pc.offerOptions.some(options => options?.iceRestart === true));
    host.close();
    pc.deferredRestartOffer.resolve({ type: "offer", sdp: "v=0\r\na=ice-ufrag:host-restart\r\n" });
    await settle();
    assert.equal(socket.sent.filter(message => message.type === "offer").length, initialOfferCount);
    assert.equal(pc.closed, true);
  });
});

test("controller close releases held input before closing the data channel", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const failures: string[] = [];
    const controller = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {
      onFailure: reason => failures.push(reason),
    }, { createPeerConnection: () => pc as unknown as RTCPeerConnection });

    await controller.handleSignal(offer("session", "host-close-release"));
    pc.emitState("connected");
    const input = pc.channels.find(channel => channel.label === "input")!;
    const before = input.sent.length;

    controller.close();
    controller.close();

    assert.deepEqual(failures, []);
    assert.equal(input.sent.slice(before).filter(message => message.type === "release_all").length, 1);
    assert.equal(input.readyState, "closed");
  });
});

test("signaling recovery is limited to an established peer and its original deadline", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    const failures: string[] = [];
    const initial = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {
      onFailure: reason => failures.push(reason),
    }, { createPeerConnection: configuration => new FakePeerConnection(configuration) as unknown as RTCPeerConnection });
    assert.equal(initial.suspendSignaling(), false, "an unestablished connection cannot resume as an active session");
    assert.deepEqual(failures, ["signaling_unavailable"]);

    const pc = new FakePeerConnection({ iceServers: [] });
    const statuses: string[] = [];
    const controller = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {
      onFailure: reason => failures.push(reason),
      onConnectionStatus: status => statuses.push(status),
    }, { createPeerConnection: () => pc as unknown as RTCPeerConnection });
    await controller.handleSignal(offer("session", "host-initial"));
    pc.emitState("connected");
    const input = pc.channels.find(channel => channel.label === "input")!;
    const before = input.sent.length;
    const failureCount = failures.length;
    input.bufferedAmount = 64 * 1024 + 1;

    assert.equal(controller.suspendSignaling(), true);
    assert.equal(input.sent.slice(before).filter(message => message.type === "release_all").length, 1,
      "held remote input is released even if the channel is above its ordinary input limit");
    assert.equal(failures.length, failureCount, "the release reserve does not tear down the recovering session");
    assert.equal(pc.closed, false);
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), false);
    fireTimeouts(PEER_RECOVERY_WINDOW_MS);
    await settle();
    assert.ok(failures.includes("connection_lost"), "recovery expires on its original bounded deadline");
    assert.equal(pc.closed, true);
    assert.deepEqual(statuses.filter(status => status === "recovering"), ["recovering"]);
  });
});

test("host applies a disconnected readiness snapshot before local resume and waits for both roles", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const socket = new FakeSocket();
    const { host, delivered, input } = await startedHost(pc, socket);
    sendHostPing(input);
    await settle();
    const initialRenewals = delivered.filter(command => command === "renew_input_lease").length;

    // This models ready.peerConnected=false being applied before resumeSignaling().
    host.setPeerSignalingAvailable(false);
    pc.emitState("disconnected");
    assert.equal(host.suspendSignaling(), true);
    host.resumeSignaling();
    await settle();
    assert.equal(pc.offerOptions.filter(options => options?.iceRestart).length, 0,
      "the local resume cannot start negotiation while the ready snapshot says the remote role is offline");

    pc.emitState("connected");
    sendHostPing(input);
    await settle();
    assert.equal(delivered.filter(command => command === "renew_input_lease").length, initialRenewals,
      "a connected media event cannot reopen transport or input while the peer is offline");

    pc.connectionState = "disconnected";
    host.setPeerSignalingAvailable(true);
    await until(() => pc.offerOptions.some(options => options?.iceRestart));
    assert.equal(pc.offerOptions.filter(options => options?.iceRestart).length, 1);
    host.close();
  });
});

test("controller keeps input gated when media reports connected before peer signaling resumes", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const controller = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {}, {
      createPeerConnection: () => pc as unknown as RTCPeerConnection,
    });
    // A disconnected peer snapshot must not block the initial offer/answer exchange.
    controller.setPeerSignalingAvailable(false);
    await controller.handleSignal(offer("session", "host-initial"));
    assert.equal(pc.answerCount, 1);
    emitLiveVideoTrack(pc);
    pc.emitState("connected");
    controller.setPresentationStreamRevision(1);
    controller.observePresentedVideoFrame(10,1);
    const input = pc.channels.find(channel => channel.label === "input")!;
    const before = input.sent.length;

    pc.emitState("disconnected");
    assert.equal(controller.suspendSignaling(), true);
    controller.resumeSignaling();
    pc.emitState("connected");
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), false,
      "a local resume and a connected media event cannot open input while the peer remains offline");
    assert.equal(input.sent.slice(before).filter(message => message.type === "release_all").length, 1,
      "disconnect release barrier remains in place while the peer is offline");

    await controller.handleSignal({ type: "peer_resumed", sessionId: "session", ts: Date.now() });
    await settle();
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), false,
      "signaling recovery alone cannot reopen input before the current video produces a fresh frame");
    controller.observePresentedVideoFrame(10,1);
    controller.observeFirstFramePresented();
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), false,
      "replaying the old frame count and generic ready callback cannot reopen recovered input");
    controller.observePresentedVideoFrame(11,1);
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), true,
      "a strictly newer presented frame reopens input after both signaling roles are available");
    assert.equal(input.sent.slice(before).filter(message => message.type === "release_all").length, 2,
      "the resumed transport sends a fresh release barrier");
    controller.close();
  });
});

test("playback timeupdate fallback reopens input only after fresh progress on the current stream", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const controller = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {}, {
      createPeerConnection: () => pc as unknown as RTCPeerConnection,
    });
    let listener: EventListener | undefined;
    let revision = 1;
    let quality = { totalVideoFrames: 0, droppedVideoFrames: 0 };
    const video: VideoPlaybackProgressVideo = {
      getVideoPlaybackQuality: () => quality, readyState: 2, videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, seeking: false,
      addEventListener(_type, callback) { listener = callback; },
      removeEventListener() { listener = undefined; },
    };
    let stop = () => {};
    const canInput = () => controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } });
    const sample = (totalVideoFrames: number, droppedVideoFrames = 0) => { quality = { totalVideoFrames, droppedVideoFrames }; listener?.({} as Event); };
    try {
      await controller.handleSignal(offer("session", "host-playback-fallback"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(revision);
      pc.emitState("connected");
      await settle();
      stop = watchVideoPlaybackProgress(video, displayedFrames => controller.observePlaybackFrameCount(displayedFrames, revision));
      assert.equal(canInput(), false, "initial readiness and a frame-counter baseline cannot unlock input");
      sample(0);
      assert.equal(canInput(), false, "a repeated frame count is not fresh progress");
      sample(1, 1);
      assert.equal(canInput(), false, "an increase in dropped frames alone is not displayed-frame progress");
      video.paused = true;
      sample(2, 1);
      assert.equal(canInput(), false, "a paused video cannot supply progress");
      video.paused = false;
      sample(3, 1);
      assert.equal(canInput(), true, "playing video progress unlocks without receiver stats or frame callbacks");

      controller.setPeerSignalingAvailable(false);
      pc.emitState("disconnected");
      assert.equal(controller.suspendSignaling(), true);
      controller.resumeSignaling();
      pc.emitState("connected");
      sample(3, 1);
      assert.equal(canInput(), false, "the offline peer cannot accept input");
      await controller.handleSignal({ type: "peer_resumed", sessionId: "session", ts: Date.now() });
      await settle();
      sample(3, 1);
      assert.equal(canInput(), false, "transport recovery cannot reuse the pre-suspension playback sample");
      sample(4, 1);
      assert.equal(canInput(), true);

      revision = 2;
      controller.setPresentationStreamRevision(revision);
      controller.observePlaybackFrameCount(4, 1);
      assert.equal(canInput(), false, "old-stream playback events cannot reopen a replacement");
      sample(100);
      assert.equal(canInput(), false, "each stream revision needs its own playback baseline");
      sample(101);
      assert.equal(canInput(), true);
      sample(0);
      assert.equal(canInput(), false, "a playback counter reset releases input and starts a fresh baseline");
      sample(1);
      assert.equal(canInput(), true, "fresh displayed-frame progress after the reset restores input");
      stop();
      controller.close();
      assert.equal(controller.observePlaybackFrameCount(2, revision), false, "progress cannot revive a closed session");
    } finally { stop(); controller.close(); }
  });
});

test("peer loss during createOffer resumes the same ICE restart attempt without creating another offer", async () => {
  await withBrowserGlobals(async () => {
    let resolveOffer!: (value: Description) => void;
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.deferredRestartOffer = {
      promise: new Promise(resolve => { resolveOffer = resolve; }),
      resolve: value => resolveOffer(value),
    };
    const socket = new FakeSocket();
    const { host } = await startedHost(pc, socket);
    const initialOfferCount = socket.sent.filter(message => message.type === "offer").length;

    pc.emitState("disconnected");
    assert.equal(host.suspendSignaling(), true);
    host.resumeSignaling();
    await until(() => pc.offerOptions.some(options => options?.iceRestart));
    await host.handleSignal({ type: "peer_suspended", sessionId: "session", ts: Date.now() });
    resolveOffer({ type: "offer", sdp: "v=0\r\na=ice-ufrag:host-restart\r\n" });
    await settle();
    assert.equal(socket.sent.filter(message => message.type === "offer").length, initialOfferCount,
      "an offer created while the peer becomes unavailable must not be signaled");

    await host.handleSignal({ type: "peer_resumed", sessionId: "session", ts: Date.now() });
    await until(() => socket.sent.filter(message => message.type === "offer" && (message.payload as Description).sdp?.includes("host-restart")).length === 1);
    assert.equal(pc.offerOptions.filter(options => options?.iceRestart).length, 1,
      "readiness returning reuses the in-flight restart offer instead of creating another ICE restart");
    const restartOffers = socket.sent.filter(message => message.type === "offer" && (message.payload as Description).sdp?.includes("host-restart"));
    const restartCandidates = socket.sent.filter(message => message.type === "ice" && (message.payload as RTCIceCandidateInit).usernameFragment === "host-restart");
    assert.equal((restartOffers[0]?.payload as Description).sdp, "v=0\r\na=ice-ufrag:host-restart\r\n",
      "the original restart SDP is sent after remote readiness returns");
    assert.equal(restartCandidates.length, 1, "candidate is sent once with the retried SDP");
    assert.ok(socket.sent.indexOf(restartOffers[0]!) < socket.sent.indexOf(restartCandidates[0]!),
      "the resumed restart SDP is sent before its ICE candidate");
    host.close();
  });
});

test("peer loss during setLocalDescription reuses the same ICE restart SDP and candidates after readiness returns", async () => {
  await withBrowserGlobals(async () => {
    let resolveLocalDescription!: () => void;
    const pc = new FakePeerConnection({ iceServers: [] });
    pc.deferredRestartLocalDescription = {
      promise: new Promise<void>(resolve => { resolveLocalDescription = resolve; }),
      resolve: () => resolveLocalDescription(),
      entered: false,
    };
    const socket = new FakeSocket();
    const { host } = await startedHost(pc, socket);
    const initialOfferCount = socket.sent.filter(message => message.type === "offer").length;
    const initialIceCount = socket.sent.filter(message => message.type === "ice").length;

    pc.emitState("disconnected");
    assert.equal(host.suspendSignaling(), true);
    host.resumeSignaling();
    await until(() => pc.deferredRestartLocalDescription?.entered === true);
    const restartDescription = pc.localDescription?.sdp;
    assert.ok(restartDescription?.includes("host-restart"));

    await host.handleSignal({ type: "peer_suspended", sessionId: "session", ts: Date.now() });
    resolveLocalDescription();
    await settle();
    assert.equal(socket.sent.filter(message => message.type === "offer").length, initialOfferCount,
      "the peer loss during setLocalDescription prevents an offer from reaching an offline peer");
    assert.equal(socket.sent.filter(message => message.type === "ice").length, initialIceCount,
      "buffered ICE candidates are not sent to an offline peer");

    await host.handleSignal({ type: "peer_resumed", sessionId: "session", ts: Date.now() });
    await until(() => socket.sent.filter(message => message.type === "offer" && (message.payload as Description).sdp?.includes("host-restart")).length === 1);
    assert.equal(pc.offerOptions.filter(options => options?.iceRestart).length, 1,
      "readiness returning during setLocalDescription does not create a second ICE restart");
    const restartOffers = socket.sent.filter(message => message.type === "offer" && (message.payload as Description).sdp?.includes("host-restart"));
    const restartCandidates = socket.sent.filter(message => message.type === "ice" && (message.payload as RTCIceCandidateInit).usernameFragment === "host-restart");
    assert.equal(restartOffers[0]?.payload && (restartOffers[0].payload as Description).sdp, restartDescription,
      "resume reuses the exact local restart SDP rather than creating a different offer");
    assert.equal(restartCandidates.length, 1, "the candidate gathered during setLocalDescription is sent once");
    const offerIndex = socket.sent.indexOf(restartOffers[0]!);
    const candidateIndex = socket.sent.indexOf(restartCandidates[0]!);
    assert.ok(offerIndex < candidateIndex, "restart SDP precedes its buffered ICE candidate");
    host.close();
  });
});

test("peer suspension before media establishment fails closed", async () => {
  await withBrowserGlobals(async () => {
    const pc = new FakePeerConnection({ iceServers: [] });
    const failures: string[] = [];
    const controller = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {
      onFailure: reason => failures.push(reason),
    }, { createPeerConnection: () => pc as unknown as RTCPeerConnection });

    await controller.handleSignal({ type: "peer_suspended", sessionId: "session", ts: Date.now() });

    assert.deepEqual(failures, ["signaling_unavailable"]);
    assert.equal(controller.sendInput({ type: "key_down", sessionToken: "controller-token", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), false);
  });
});

test("controller receive-buffer policies stay peer-local and reset across transport suspension", async () => {
  await withBrowserGlobals(async fireTimeouts => {
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let nowMs = 0;
    Object.defineProperty(performance, "now", { configurable: true, value: () => nowMs });
    const controllers: ControllerPeer[] = [];
    try {
      Object.defineProperty(window, "setTimeout", {
        configurable: true,
        value: (callback: () => void, delay = 0) => globalThis.setTimeout(callback, delay) as unknown as number,
      });
      Object.defineProperty(window, "clearTimeout", {
        configurable: true,
        value: (id: number) => globalThis.clearTimeout(id),
      });

      const firstPc = new FakePeerConnection({ iceServers: [] });
      const secondPc = new FakePeerConnection({ iceServers: [] });
      let latestFirstTelemetry:VideoTelemetry|undefined;
      setInboundVideoJitter(firstPc, 0.03);
      setInboundVideoJitter(secondPc, 0.005);
      const createController = (pc: FakePeerConnection, onTelemetry?:(sample:VideoTelemetry|null)=>void) => new ControllerPeer(
        "session",
        "controller-token",
        new FakeSocket() as unknown as WebSocket,
        [],
        {onTelemetry},
        { createPeerConnection: () => pc as unknown as RTCPeerConnection },
      );
      const first = createController(firstPc,sample=>{if(sample)latestFirstTelemetry=sample;});
      const second = createController(secondPc);
      controllers.push(first, second);
      await first.handleSignal(offer("session", "host-first"));
      await second.handleSignal(offer("session", "host-second"));

      const firstReceiver = fakeVideoReceiver(firstPc.stats,99);
      const secondReceiver = fakeVideoReceiver(secondPc.stats,99);
      firstPc.ontrack?.({ track: { kind: "video", readyState: "live", muted: false }, receiver: firstReceiver, streams: [] } as unknown as RTCTrackEvent);
      secondPc.ontrack?.({ track: { kind: "video", readyState: "live", muted: false }, receiver: secondReceiver, streams: [] } as unknown as RTCTrackEvent);
      firstPc.emitState("connected");
      secondPc.emitState("connected");
      const firstInput = firstPc.channels.find(channel => channel.label === "input")!;
      const secondInput = secondPc.channels.find(channel => channel.label === "input")!;
      sendGameModeStatus(firstInput);
      sendGameModeStatus(secondInput);
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.equal(latestFirstTelemetry?.jitterBufferTargetMs,10,"telemetry exports the initial preferred target as a browser hint");

      for (let index = 0; index < 6; index += 1) {
        sendGameModeStatus(firstInput);
        assert.equal(firstReceiver.jitterBufferTarget, 10, "mode callbacks alone must not count as pressure samples");
      }

      nowMs = 2_000;
      fireTimeouts(2_000);
      await settle();
      assert.equal(firstReceiver.jitterBufferTarget, 10, "the first stats sample cannot complete the sustained-pressure window");
      sendGameModeStatus(firstInput);
      sendGameModeStatus(firstInput);
      assert.equal(firstReceiver.jitterBufferTarget, 10, "repeated callbacks cannot substitute for another stats sample");

      nowMs = 4_000;
      fireTimeouts(2_000);
      await settle();
      assert.equal(firstReceiver.jitterBufferTarget, 40, "three fresh pressure samples including the startup sample span four seconds");
      assert.equal(latestFirstTelemetry?.jitterBufferTargetMs,40,"diagnostic telemetry follows the applied preferred target");
      nowMs = 6_000;
      fireTimeouts(2_000);
      await settle();
      assert.equal(firstReceiver.jitterBufferTarget, 40, "the pressured controller degrades after its own sustained stats samples");
      assert.equal(latestFirstTelemetry?.jitterBufferTargetMs,40,"telemetry reports the pressure-adjusted preferred target");
      assert.equal(secondReceiver.jitterBufferTarget, 10, "the healthy controller does not inherit the other peer's degraded policy");

      firstPc.emitState("disconnected");
      assert.equal(firstReceiver.jitterBufferTarget, 10, "transport suspension resets the active degraded target");
      firstPc.emitState("connected");
      await settle();

      for (const time of [8_000, 10_000]) {
        nowMs = time;
        fireTimeouts(2_000);
        await settle();
        assert.equal(firstReceiver.jitterBufferTarget, 10, "post-suspension policy requires a fresh pressure window");
      }
      nowMs = 12_000;
      fireTimeouts(2_000);
      await settle();
      assert.equal(firstReceiver.jitterBufferTarget, 40);
      assert.equal(secondReceiver.jitterBufferTarget, 10);
    } finally {
      controllers.forEach(controller => controller.close());
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("controller forwards each remote video stream once and ignores duplicate track events",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const streams: MediaStream[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onRemoteStream:stream=>streams.push(stream)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-stream-events"));
      const first={id:"first-stream"} as unknown as MediaStream;
      const second={id:"second-stream"} as unknown as MediaStream;
      const firstTrack={kind:"video"} as unknown as MediaStreamTrack;
      const secondTrack={kind:"video"} as unknown as MediaStreamTrack;
      pc.ontrack?.({track:{kind:"audio"},receiver:{} as RTCRtpReceiver,streams:[first]} as unknown as RTCTrackEvent);
      pc.ontrack?.({track:firstTrack,receiver:{} as RTCRtpReceiver,streams:[first]} as unknown as RTCTrackEvent);
      pc.ontrack?.({track:firstTrack,receiver:{} as RTCRtpReceiver,streams:[first]} as unknown as RTCTrackEvent);
      pc.ontrack?.({track:secondTrack,receiver:{} as RTCRtpReceiver,streams:[first]} as unknown as RTCTrackEvent);
      pc.ontrack?.({track:secondTrack,receiver:{} as RTCRtpReceiver,streams:[second]} as unknown as RTCTrackEvent);
      assert.deepEqual(streams,[first,first,second],"audio and exact duplicate events are ignored while a new track or stream remains observable");
    }finally{controller.close();}
  });
});

test("an explicitly negotiated secondary display stays separate from main input and clears by matching epoch",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const primaryStreams:MediaStream[]=[];
    const secondarySnapshots:unknown[]=[];
    const controllerToken="controller-token";
    const controller=new ControllerPeer("session",controllerToken,new FakeSocket() as unknown as WebSocket,[],{
      onRemoteStream:stream=>primaryStreams.push(stream),
      onRemoteDisplayStreams:displays=>secondarySnapshots.push(displays),
    },{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const listeners=new Map<string,EventListener[]>();
    const makeTrack=()=>{
      let readyState:MediaStreamTrackState="live";
      return ({
      kind:"video" as const,get readyState(){return readyState;},muted:false,
      addEventListener:(type:string,listener:EventListenerOrEventListenerObject)=>{
        if(typeof listener!=="function")return;
        const values=listeners.get(type)??[];values.push(listener);listeners.set(type,values);
      },
      stop(){readyState="ended";},
    }) as unknown as MediaStreamTrack;
    };
    const mainTrack=makeTrack();
    const mainStream={id:"main-stream",getVideoTracks:()=>[mainTrack],getTracks:()=>[mainTrack]} as unknown as MediaStream;
    const sideTrack=makeTrack();
    const sideStream={id:"side-stream",getVideoTracks:()=>[sideTrack],getTracks:()=>[sideTrack]} as unknown as MediaStream;
    const secondSideTrack=makeTrack();
    const secondSideStream={id:"side-stream-2",getVideoTracks:()=>[secondSideTrack],getTracks:()=>[secondSideTrack]} as unknown as MediaStream;
    try{
      await controller.handleSignal(offer("session","host-main"));
      pc.emitState("connected");
      pc.channels.find(channel=>channel.label==="input")?.onopen?.();
      pc.ontrack?.({track:mainTrack,receiver:fakeVideoReceiver(),streams:[mainStream]} as unknown as RTCTrackEvent);
      await controller.handleSignal({
        type:"offer",sessionId:"session",ts:Date.now(),
        payload:{type:"offer",sdp:"v=0\r\na=ice-ufrag:host-secondary\r\n",
          displayAdd:{slotId:"secondary-1",displayEpoch:4,streamId:sideStream.id}},
      });
      pc.ontrack?.({track:sideTrack,receiver:fakeVideoReceiver(),streams:[sideStream]} as unknown as RTCTrackEvent);
      await controller.handleSignal({
        type:"offer",sessionId:"session",ts:Date.now(),
        payload:{type:"offer",sdp:"v=0\r\na=ice-ufrag:host-secondary-2\r\n",
          displayAdd:{slotId:"secondary-2",displayEpoch:5,streamId:secondSideStream.id}},
      });
      pc.ontrack?.({track:secondSideTrack,receiver:fakeVideoReceiver(),streams:[secondSideStream]} as unknown as RTCTrackEvent);
      assert.deepEqual(primaryStreams,[mainStream],"secondary media never replaces the primary stream");
      assert.deepEqual(secondarySnapshots.at(-1),[
        {slotId:"secondary-1",displayEpoch:4,stream:sideStream},
        {slotId:"secondary-2",displayEpoch:5,stream:secondSideStream},
      ]);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      (controller as unknown as {heartbeat:{acknowledge:(probeId:unknown,now:number)=>number|null}}).heartbeat={acknowledge:()=>1};
      const sendRateStatus=(probeId:number,sharedDisplayFrameRates:unknown,sessionToken=controllerToken)=>{
        input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken,probeId,sharedDisplayFrameRates})} as MessageEvent);
      };
      sendRateStatus(1,[{slotId:"secondary-1",displayEpoch:4,maxFramerate:30}],"wrong-session");
      sendRateStatus(1,[{slotId:"unknown-slot",displayEpoch:4,maxFramerate:30},{slotId:"secondary-1",displayEpoch:3,maxFramerate:30}]);
      sendRateStatus(2,[{slotId:"secondary-1",displayEpoch:4,maxFramerate:0},{slotId:"secondary-2",displayEpoch:5,maxFramerate:121}]);
      assert.equal(secondarySnapshots.length,2,"foreign sessions, unknown slots, stale epochs and invalid caps are ignored");
      sendRateStatus(3,[{slotId:"secondary-1",displayEpoch:4,maxFramerate:30},{slotId:"secondary-2",displayEpoch:5,maxFramerate:15}]);
      assert.deepEqual(secondarySnapshots.at(-1),[
        {slotId:"secondary-1",displayEpoch:4,stream:sideStream,hostMaxFramerate:30},
        {slotId:"secondary-2",displayEpoch:5,stream:secondSideStream,hostMaxFramerate:15},
      ],"only exact active slot epochs receive the fixed numeric host cap");
      sendRateStatus(2,[{slotId:"secondary-1",displayEpoch:4,maxFramerate:60},{slotId:"secondary-2",displayEpoch:5,maxFramerate:60}]);
      assert.equal(secondarySnapshots.length,3,"a delayed older heartbeat cannot roll back current caps");
      sendRateStatus(4,[{slotId:"secondary-1",displayEpoch:4,maxFramerate:30}]);
      assert.deepEqual(secondarySnapshots.at(-1),[
        {slotId:"secondary-1",displayEpoch:4,stream:sideStream,hostMaxFramerate:30},
        {slotId:"secondary-2",displayEpoch:5,stream:secondSideStream},
      ],"a fresh host snapshot clears a cap omitted for a live slot");
      sendRateStatus(5,undefined);
      assert.deepEqual(secondarySnapshots.at(-1),[
        {slotId:"secondary-1",displayEpoch:4,stream:sideStream},
        {slotId:"secondary-2",displayEpoch:5,stream:secondSideStream},
      ],"a host without a current cap clears all prior cap observations");
      input.onmessage?.({data:JSON.stringify({type:"display_slot_removed",sessionToken:"wrong-session",slotId:"secondary-1",displayEpoch:4,streamId:sideStream.id})} as MessageEvent);
      input.onmessage?.({data:JSON.stringify({type:"display_slot_removed",sessionToken:controllerToken,slotId:"secondary-1",displayEpoch:3,streamId:sideStream.id})} as MessageEvent);
      assert.equal(secondarySnapshots.length,5,"foreign session and stale epoch removals are ignored");
      input.onmessage?.({data:JSON.stringify({type:"display_slot_removed",sessionToken:controllerToken,slotId:"secondary-1",displayEpoch:4,streamId:sideStream.id})} as MessageEvent);
      assert.deepEqual(secondarySnapshots.at(-1),[{slotId:"secondary-2",displayEpoch:5,stream:secondSideStream}],"removing one slot clears only its rate and preserves the other display");
      sendRateStatus(4,[{slotId:"secondary-1",displayEpoch:4,maxFramerate:30}]);
      assert.equal(secondarySnapshots.length,6,"a late status cannot recreate a removed slot");
      controller.close();
      assert.deepEqual(secondarySnapshots.at(-1),[],"session close clears all retained per-slot cap state");
    }finally{controller.close();}
  });
});

test("controller allows two shared display slots and rejects a third",async()=>{
  await withBrowserGlobals(async()=>{
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{},
      {});
    const acceptDisplay=(controller as unknown as {acceptRemoteDisplayAdd(value:unknown):boolean}).acceptRemoteDisplayAdd.bind(controller);
    try{
      (controller as unknown as {remoteVideoStream:MediaStream}).remoteVideoStream={id:"primary-stream"} as MediaStream;
      assert.equal(acceptDisplay({slotId:"primary-collision",displayEpoch:1,streamId:"primary-stream"}),false);
      assert.equal(acceptDisplay({slotId:"invalid-dimensions",displayEpoch:1,streamId:"invalid-dimensions-stream",displayDimensions:{width:0,height:720}}),false);
      assert.equal(acceptDisplay({slotId:"secondary-1",displayEpoch:1,streamId:"display-stream-1",displayDimensions:{width:2560,height:1440}}),true);
      assert.equal(acceptDisplay({slotId:"secondary-2",displayEpoch:1,streamId:"display-stream-2"}),true);
      const slots=(controller as unknown as {remoteDisplaySlots:Map<string,unknown>}).remoteDisplaySlots;
      assert.equal(slots.size,2,"both authenticated display additions are retained by slot");
      assert.deepEqual(slots.get("secondary-1"),{displayEpoch:1,streamId:"display-stream-1",displayDimensions:{width:2560,height:1440}},"only validated resolution metadata is retained");
      assert.equal(acceptDisplay({slotId:"secondary-3",displayEpoch:1,streamId:"display-stream-3"}),false);
      assert.equal(acceptDisplay({slotId:"secondary-2",displayEpoch:2,streamId:"display-stream-1"}),false,"a stream ID cannot be bound to another slot");
      assert.equal(slots.size,2,"over-limit and duplicate stream IDs leave accepted slots unchanged");
    }finally{controller.close();}
  });
});

test("publishes validated secondary display resolution without exposing display names",async()=>{
  await withBrowserGlobals(async()=>{
  const snapshots:unknown[]=[];
  const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{
    onRemoteDisplayStreams:displays=>snapshots.push(displays),
  },{});
  try{
    const acceptDisplay=(controller as unknown as {acceptRemoteDisplayAdd(value:unknown):boolean}).acceptRemoteDisplayAdd.bind(controller);
    const attachDisplay=(controller as unknown as {attachRemoteDisplayStream(slotId:string,displayEpoch:number,stream:MediaStream):void}).attachRemoteDisplayStream.bind(controller);
    assert.equal(acceptDisplay({slotId:"secondary-resolution",displayEpoch:1,streamId:"resolution-stream",displayDimensions:{width:2560,height:1440}}),true);
    const stream={id:"resolution-stream",getVideoTracks:()=>[],getTracks:()=>[]} as unknown as MediaStream;
    attachDisplay("secondary-resolution",1,stream);
    assert.deepEqual(snapshots.at(-1),[{slotId:"secondary-resolution",displayEpoch:1,stream,displayDimensions:{width:2560,height:1440}}]);
  }finally{controller.close();}
  });
});

test("host serializes overlapping shared-display sender parameter updates",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const socket=new FakeSocket();
    const {host}=await startedHost(pc,socket,[],undefined,undefined,false);
    const track={kind:"video",readyState:"live",getSettings:()=>({width:1280,height:720,frameRate:60}),stop:()=>{}} as unknown as MediaStreamTrack;
    const stream={id:"serialized-secondary",getVideoTracks:()=>[track]} as unknown as MediaStream;
    try{
      const adding=host.addSharedDisplay("serialized-secondary",1,stream,{width:1280,height:720});
      await settle();
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-secondary\r\n"}});
      await adding;
      pc.deferVideoParameterWrites=true;
      const initialWriteCount=pc.appliedVideoBitrates.length;
      host.setPreference("text");
      for(let attempt=0;attempt<10&&pc.deferredVideoParameterWrites.length===0;attempt++)await settle();
      assert.equal(pc.deferredVideoParameterWrites.length,1,"the first profile write is held by the synthetic sender");
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
      host.setPreference("motion");
      host.setPreference("auto");
      pc.deferredVideoParameterWrites.shift()!();
      for(let attempt=0;attempt<10&&pc.deferredVideoParameterWrites.length===0;attempt++)await settle();
      assert.equal(pc.deferredVideoParameterWrites.length,1,"the latest profile is applied after the in-flight write");
      assert.equal(pc.maxConcurrentVideoParameterWrites,1,"setParameters calls for one sender never overlap");
      pc.deferredVideoParameterWrites.shift()!();
      for(let attempt=0;attempt<10;attempt++){
        await settle();
        while(pc.deferredVideoParameterWrites.length)pc.deferredVideoParameterWrites.shift()!();
        if(pc.activeVideoParameterWrites===0)break;
      }
      await settle();
      assert.equal(pc.activeVideoParameterWrites,0);
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
      assert.ok(pc.appliedVideoBitrates.length-initialWriteCount<=4,"primary and secondary senders apply the in-flight and final profile without replaying the intermediate secondary profile");
    }finally{host.close();}
  });
});

test("shared-display keyframe requests join an in-flight encoding update",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const socket=new FakeSocket();
    const {host}=await startedHost(pc,socket,[],undefined,undefined,false);
    const track={kind:"video",readyState:"live",getSettings:()=>({width:1280,height:720,frameRate:60}),stop:()=>{}} as unknown as MediaStreamTrack;
    const stream={id:"keyframe-secondary",getVideoTracks:()=>[track]} as unknown as MediaStream;
    try{
      const adding=host.addSharedDisplay("keyframe-secondary",1,stream,{width:1280,height:720});
      await settle();
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-secondary\r\n"}});
      await adding;
      pc.deferVideoParameterWrites=true;
      const sharedState=(host as unknown as {sharedDisplaySenders:Map<string,{appliedEncoding?:string}>}).sharedDisplaySenders.get("keyframe-secondary");
      assert.ok(sharedState);
      sharedState.appliedEncoding="stale-profile";
      const updateProfiles=(host as unknown as {applySharedDisplayProfiles:(bitrate:number,framerate:number)=>Promise<boolean>}).applySharedDisplayProfiles.bind(host);
      void updateProfiles(50_000_000,30);
      for(let attempt=0;attempt<10&&pc.deferredVideoParameterWrites.length===0;attempt++)await settle();
      assert.equal(pc.deferredVideoParameterWrites.length,1,"receiver pressure holds a secondary encoding update in flight");
      const requestKeyFrame=(host as unknown as {requestSharedDisplayKeyFrame:(slotId:unknown)=>boolean}).requestSharedDisplayKeyFrame.bind(host);
      assert.equal(requestKeyFrame("keyframe-secondary"),true);
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
      pc.deferredVideoParameterWrites.shift()!();
      for(let attempt=0;attempt<10&&pc.deferredVideoParameterWrites.length===0;attempt++)await settle();
      assert.equal(pc.deferredVideoParameterWrites.length,1,"the queued keyframe request waits for the prior parameter write");
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
      pc.deferredVideoParameterWrites.shift()!();
      for(let attempt=0;attempt<10;attempt++){
        await settle();
        while(pc.deferredVideoParameterWrites.length)pc.deferredVideoParameterWrites.shift()!();
        if(pc.activeVideoParameterWrites===0)break;
      }
      assert.equal(pc.activeVideoParameterWrites,0);
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
      assert.deepEqual(pc.keyFrameOptionCalls.at(-1),[true],"the shared sender still receives its requested synchronization keyframe");
    }finally{host.close();}
  });
});

test("replacement display senders wait for stale parameter writes before applying a fresh profile",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const socket=new FakeSocket();
    const {host}=await startedHost(pc,socket,[],undefined,undefined,false);
    const track={kind:"video",readyState:"live",getSettings:()=>({width:1280,height:720,frameRate:60}),stop:()=>{}} as unknown as MediaStreamTrack;
    const stream={id:"replacement-secondary",getVideoTracks:()=>[track]} as unknown as MediaStream;
    try{
      const adding=host.addSharedDisplay("replacement-secondary",1,stream,{width:1280,height:720});
      await settle();
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-secondary\r\n"}});
      await adding;
      pc.deferVideoParameterWrites=true;
      const sharedSenders=(host as unknown as {sharedDisplaySenders:Map<string,Record<string,unknown>>}).sharedDisplaySenders;
      const original=sharedSenders.get("replacement-secondary")!;
      original.appliedEncoding="stale-profile";
      const applyProfiles=(host as unknown as {applySharedDisplayProfiles:(bitrate:number,framerate:number)=>Promise<boolean>}).applySharedDisplayProfiles.bind(host);
      const oldProfile=applyProfiles(50_000_000,30);
      for(let attempt=0;attempt<10&&pc.deferredVideoParameterWrites.length===0;attempt++)await settle();
      assert.equal(pc.deferredVideoParameterWrites.length,1);
      const replacementTrack={kind:"video",readyState:"live",getSettings:()=>({width:1920,height:1080,frameRate:60}),stop:()=>{}} as unknown as MediaStreamTrack;
      sharedSenders.set("replacement-secondary",{...original,track:replacementTrack,appliedEncoding:"stale-profile"});
      const replacementProfile=applyProfiles(50_000_000,30);
      assert.equal(pc.deferredVideoParameterWrites.length,1,"the replacement waits while the previous sender operation is still pending");
      pc.deferredVideoParameterWrites.shift()!();
      for(let attempt=0;attempt<10&&pc.deferredVideoParameterWrites.length===0;attempt++)await settle();
      assert.equal(pc.deferredVideoParameterWrites.length,1,"the replacement profile starts after the stale operation settles");
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
      pc.deferredVideoParameterWrites.shift()!();
      await oldProfile;
      await replacementProfile;
      assert.equal(pc.activeVideoParameterWrites,0);
      assert.equal(pc.maxConcurrentVideoParameterWrites,1);
    }finally{host.close();}
  });
});

test("host adds and explicitly removes two secondary senders without replacing the primary sender",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const socket=new FakeSocket();
    const captureFrameRates:Array<{slotId:string;fps:number}>=[];
    const {host,token,delivered}=await startedHost(pc,socket,[],undefined,undefined,false,undefined,undefined,
      (slotId,fps)=>captureFrameRates.push({slotId,fps}));
    let stopped=false;
    const track={kind:"video",readyState:"live",getSettings:()=>({width:1280,height:720,frameRate:60}),stop:()=>{stopped=true;}} as unknown as MediaStreamTrack;
    const stream={id:"secondary-stream",getVideoTracks:()=>[track]} as unknown as MediaStream;
    let secondStopped=false;
    const secondTrack={kind:"video",readyState:"live",getSettings:()=>({width:1920,height:1080,frameRate:60}),stop:()=>{secondStopped=true;}} as unknown as MediaStreamTrack;
    const secondStream={id:"secondary-stream-2",getVideoTracks:()=>[secondTrack]} as unknown as MediaStream;
    const primaryCollisionStream={id:"primary-stream",getVideoTracks:()=>[track]} as unknown as MediaStream;
    const input=pc.channels.find(channel=>channel.label==="input")!;
    const queryAppliedFrameRates=async(probeId:number)=>{
      input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:token,ts:Date.now(),probeId})} as MessageEvent);
      await settle();
      return input.sent.filter(message=>message.type==="pong").at(-1)?.sharedDisplayFrameRates;
    };
    try{
      await assert.rejects(host.addSharedDisplay("invalid-dimensions",6,stream,{width:0,height:720}),/display_share_unavailable/);
      await assert.rejects(host.addSharedDisplay("primary-collision",6,primaryCollisionStream),/display_stream_conflict/);
      const added=host.addSharedDisplay("secondary-1",7,stream,{width:1280,height:720});
      await settle();
      const offerMessage=socket.sent.find(message=>message.type==="offer"&&
        (message.payload as Record<string,unknown>|undefined)?.displayAdd!==undefined);
      assert.ok(offerMessage,"adding a display performs an explicit additional SDP offer");
      assert.deepEqual((offerMessage!.payload as Record<string,unknown>).displayAdd,{slotId:"secondary-1",displayEpoch:7,streamId:stream.id,displayDimensions:{width:1280,height:720}},"only the shared display resolution is sent; its name is omitted");
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-secondary\r\n"}});
      await added;
      assert.equal(pc.transceivers.filter(item=>item.kind==="video").length,2,"primary and first secondary have separate send-only transceivers");
      assert.equal(pc.appliedVideoFramerates.at(-1),30,"secondary frame pacing stays capped while the primary retains the session profile");
      assert.ok((pc.appliedVideoBitrates.at(-1)??0)<=2_000_000,"secondary bitrate stays bounded below the primary profile ceiling");
      assert.deepEqual(captureFrameRates.at(-1),{slotId:"secondary-1",fps:30},"the slot-scoped native capture follows its sender cap");
       assert.deepEqual(await queryAppliedFrameRates(1),[{slotId:"secondary-1",displayEpoch:7,maxFramerate:30,maxBitrateKbps:2000}],"the authenticated pong reports the successfully applied sender cap for its exact slot epoch");
      await assert.rejects(host.addSharedDisplay("secondary-duplicate",9,stream),/display_stream_conflict/);
      const secondAddStart=pc.negotiationSteps.length;
      const addedSecond=host.addSharedDisplay("secondary-2",8,secondStream,{width:1920,height:1080});
      await settle();
      const secondTransceiverStep=pc.negotiationSteps.indexOf("transceiver:video:sendonly",secondAddStart);
      const rebudgetStep=pc.negotiationSteps.indexOf("parameters:1400000",secondAddStart);
      assert.ok(rebudgetStep>=secondAddStart&&rebudgetStep<secondTransceiverStep,"existing secondary is rebudgeted before the second sender can transmit");
      const secondOffer=socket.sent.find(message=>message.type==="offer"&&
        ((message.payload as Record<string,unknown>|undefined)?.displayAdd as Record<string,unknown>|undefined)?.slotId==="secondary-2");
      assert.ok(secondOffer,"a second explicitly selected display gets an independent SDP offer");
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-secondary-2\r\n"}});
      await addedSecond;
      assert.equal(pc.transceivers.filter(item=>item.kind==="video").length,3,"two secondary senders remain isolated from the primary");
      await assert.rejects(host.addSharedDisplay("secondary-3",9,stream),/display_share_unavailable/);
      assert.equal(pc.transceivers.filter(item=>item.kind==="video").length,3,"a third secondary sender is rejected before adding a transceiver");
      assert.ok((pc.appliedVideoBitrates.at(-1)??0)<=2_000_000,"each resolution-weighted secondary bitrate stays within the per-stream cap");
      assert.deepEqual(captureFrameRates.slice(-2),[{slotId:"secondary-1",fps:30},{slotId:"secondary-2",fps:30}]);
      assert.deepEqual(await queryAppliedFrameRates(2),[
         {slotId:"secondary-1",displayEpoch:7,maxFramerate:30,maxBitrateKbps:861},
         {slotId:"secondary-2",displayEpoch:8,maxFramerate:30,maxBitrateKbps:1939},
      ],"the pong reports resolution-weighted bitrate within independent slot identities");
      input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:token,ts:Date.now(),probeId:8,presentationVisible:true,
        sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:7,sequence:1,fps:15,visible:true}]})} as MessageEvent);
      await settle();
      const unequalFrameRateStatuses=(await queryAppliedFrameRates(9) as Array<{slotId:string;maxFramerate:number;maxBitrateKbps:number}>|undefined)??[];
      const lowerRateDisplay=unequalFrameRateStatuses.find(rate=>rate.slotId==="secondary-1");
      const higherRateDisplay=unequalFrameRateStatuses.find(rate=>rate.slotId==="secondary-2");
      assert.ok(lowerRateDisplay&&higherRateDisplay&&lowerRateDisplay.maxFramerate<higherRateDisplay.maxFramerate&&
        lowerRateDisplay.maxBitrateKbps<higherRateDisplay.maxBitrateKbps,
        "the lower-rate display yields bitrate to the higher-rate display");
      assert.ok(unequalFrameRateStatuses.reduce((total,rate)=>total+rate.maxBitrateKbps,0)<=
        Math.floor((host as unknown as {appliedMaxBitrate:number}).appliedMaxBitrate*0.35/1000)+2);
      const secondaryRateCallbacks=captureFrameRates.length;
      host.setPreference("auto");
      await settle();
      assert.equal(captureFrameRates.length,secondaryRateCallbacks,"unchanged secondary pacing does not resend redundant native capture settings");
      host.setPreference("text");
      await settle();
      assert.deepEqual(captureFrameRates.slice(-2),[{slotId:"secondary-1",fps:15},{slotId:"secondary-2",fps:15}],"both secondary captures follow the lower primary frame-rate profile");
      assert.deepEqual(await queryAppliedFrameRates(3),[
         {slotId:"secondary-1",displayEpoch:7,maxFramerate:15,maxBitrateKbps:861},
         {slotId:"secondary-2",displayEpoch:8,maxFramerate:15,maxBitrateKbps:1939},
      ],"the status follows the applied sender maxFramerate change");
      input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:token,ts:Date.now(),probeId:10,presentationVisible:true,
        sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:7,sequence:2,fps:15,visible:true,droppedFramePercent:30}]})} as MessageEvent);
      await settle();
      const droppedFrameStatuses=(await queryAppliedFrameRates(11) as Array<{slotId:string;maxBitrateKbps:number}>|undefined)??[];
      const pressuredDisplay=droppedFrameStatuses.find(rate=>rate.slotId==="secondary-1");
      const healthyDisplay=droppedFrameStatuses.find(rate=>rate.slotId==="secondary-2");
      assert.ok(pressuredDisplay&&healthyDisplay&&pressuredDisplay.maxBitrateKbps<healthyDisplay.maxBitrateKbps,
        "the display reporting dropped frames yields budget to the healthy display");
      input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:token,ts:Date.now(),probeId:4,presentationVisible:true,
        sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:7,sequence:3,fps:0,visible:false}]})} as MessageEvent);
      await settle();
      const pausedDisplayRates=(await queryAppliedFrameRates(5) as Array<{slotId:string;maxFramerate:number;maxBitrateKbps:number}>|undefined)??[];
      const pausedDisplay=pausedDisplayRates.find(rate=>rate.slotId==="secondary-1");
      const activeDisplay=pausedDisplayRates.find(rate=>rate.slotId==="secondary-2");
      assert.equal(pausedDisplay?.maxFramerate,1);
      assert.ok(pausedDisplay&&activeDisplay&&activeDisplay.maxBitrateKbps>pausedDisplay.maxBitrateKbps,
        "the visible display receives the paused display's spare bitrate budget");
      const primaryBudgetKbps=Math.floor((host as unknown as {appliedMaxBitrate:number}).appliedMaxBitrate*0.35/1000);
      assert.ok(pausedDisplayRates.reduce((total,rate)=>total+rate.maxBitrateKbps,0)<=primaryBudgetKbps+2,
        "reallocation remains within the total 35 percent budget");
      input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:token,ts:Date.now(),probeId:6,presentationVisible:true,
        sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:7,sequence:4,fps:15,visible:true,droppedFramePercent:0}]})} as MessageEvent);
      await settle();
      assert.equal(await host.removeSharedDisplay("secondary-1",6),false,"stale epoch cannot remove the active secondary");
      assert.equal(await host.removeSharedDisplay("secondary-1",7),true);
      assert.deepEqual(await queryAppliedFrameRates(7),[
        {slotId:"secondary-2",displayEpoch:8,maxFramerate:15,maxBitrateKbps:2000},
      ],"removing one active display releases its bitrate allocation to the remaining display");
      assert.equal(stopped,true);
      assert.equal(host.hasSharedDisplay("secondary-2",8),true,"stopping one display preserves the other slot");
      assert.equal(await host.removeSharedDisplay("secondary-2",8),true);
      assert.equal(secondStopped,true);
      assert.equal(await queryAppliedFrameRates(4),undefined,"removed slots are omitted from later session status");
      assert.ok(pc.channels.find(channel=>channel.label==="input")?.sent.some(message=>message.type==="display_slot_removed"&&message.slotId==="secondary-1"&&message.displayEpoch===7));
      delivered.length=0;
      pc.channels.find(channel=>channel.label==="input")?.onmessage?.({data:JSON.stringify({type:"key_down",sessionToken:token,ts:Date.now(),payload:{key:"a",code:"KeyA"}})} as MessageEvent);
      await settle();
      assert.deepEqual(delivered,["send_input_event"],"secondary removal leaves the primary input gate active");
    }finally{host.close();}
  });
});

test("host refuses secondary-display negotiation while ICE recovery is active",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host}=await startedHost(pc,new FakeSocket());
    const track={kind:"video",readyState:"live",getSettings:()=>({width:640,height:480}),stop:()=>undefined} as unknown as MediaStreamTrack;
    const stream={id:"recovery-race-display",getVideoTracks:()=>[track]} as unknown as MediaStream;
    try{
      assert.equal(host.suspendSignaling(),true);
      await settle();
      await assert.rejects(host.addSharedDisplay("secondary-race",3,stream),/display_share_unavailable/);
      assert.equal(pc.transceivers.filter(item=>item.kind==="video").length,1,"recovery owns the signaling negotiation until it is ready");
    }finally{host.close();}
  });
});

test("controller clears an ended current video track and ignores stale ended tracks",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const streams:MediaStream[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onRemoteStream:stream=>streams.push(stream)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const endedTrack=(readyState:MediaStreamTrackState="live",muted=false)=>{
      const listeners=new Map<string,EventListener[]>();
      const state={kind:"video" as const,readyState,muted};
      const track=Object.assign(state,{addEventListener:(type:string,callback:EventListenerOrEventListenerObject)=>{
        if(typeof callback!=="function")return;
        const registered=listeners.get(type)??[];
        registered.push(callback);
        listeners.set(type,registered);
      }}) as unknown as MediaStreamTrack;
      const emit=(type:string)=>{
        if(type==="ended")state.readyState="ended";
        if(type==="mute")state.muted=true;
        if(type==="unmute")state.muted=false;
        for(const listener of listeners.get(type)??[])listener({} as Event);
      };
      return {track,emit,end:()=>emit("ended")};
    };
    try{
      await controller.handleSignal(offer("session","host-track-ended"));
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"input waits for a live remote video track");
      controller.setPresentationStreamRevision(1);
      controller.observePresentedVideoFrame(10,1);
      controller.observeFirstFramePresented();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"first-frame confirmation without a current video track cannot enable input");
      const previous=endedTrack(),current=endedTrack();
      const previousStream={id:"previous-stream"} as unknown as MediaStream;
      const currentStream={id:"current-stream"} as unknown as MediaStream;
      pc.ontrack?.({track:previous.track,receiver:fakeVideoReceiver(pc.stats),streams:[previousStream]} as unknown as RTCTrackEvent);
      pc.ontrack?.({track:current.track,receiver:fakeVideoReceiver(pc.stats),streams:[currentStream]} as unknown as RTCTrackEvent);
      assert.deepEqual(streams,[previousStream,currentStream]);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"a live track does not enable input before current-stream presentation");
      controller.setPresentationStreamRevision(2);
      controller.observePresentedVideoFrame(1,2);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"current-stream presentation enables input");
      const latest=endedTrack();
      const latestStream={id:"latest-stream"} as unknown as MediaStream;
      input.sent.length=0;
      pc.ontrack?.({track:latest.track,receiver:fakeVideoReceiver(pc.stats),streams:[latestStream]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(3);
      assert.equal(streams.at(-1),latestStream,"the replacement stream is attached while its first frame is pending");
      assert.ok(input.sent.some(message=>message.type==="release_all"),"replacing an active track releases any held input");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"a replacement track closes the old input gate");
      controller.observePresentedVideoFrame(1,3);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"fresh presentation from the replacement stream reopens input");
      previous.end();
      current.end();
      assert.equal(streams.length,3,"obsolete tracks cannot clear the latest replacement stream");
      assert.deepEqual(input.sent.map(message=>message.type),["ping","release_all","ping","key_down"],"a replacement track requests a keyframe without letting obsolete track endings release current input");
      assert.equal(input.sent[2]?.requestKeyFrame,true,"an already-connected replacement requests a fresh synchronization keyframe");
      (latest.track as unknown as {readyState:MediaStreamTrackState}).readyState="ended";
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"an ended track blocks input before the ended event is delivered");
      assert.equal(input.sent.at(-2)?.type,"ping");
      assert.equal(input.sent.at(-1)?.type,"release_all");
      latest.end();
      assert.equal(streams.length,4,"ending the current track publishes a cleared stream");
      assert.equal((streams.at(-1) as unknown as {tracks:MediaStreamTrack[]}).tracks.length,0);
      assert.equal(input.sent.at(-1)?.type,"release_all","ending the current track releases held remote input");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"input remains blocked while no live remote video track exists");
      controller.observeFirstFramePresented();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"first-frame confirmation cannot reopen input after the current track ends");
      const alreadyEnded=endedTrack("ended");
      pc.ontrack?.({track:alreadyEnded.track,receiver:fakeVideoReceiver(pc.stats),streams:[{id:"already-ended-stream"} as MediaStream]} as unknown as RTCTrackEvent);
      assert.equal((streams.at(-1) as unknown as {tracks:MediaStreamTrack[]}).tracks.length,0,"a track already ended at delivery cannot replace the cleared stream");
      const recovered=endedTrack();
      const recoveredStream={id:"recovered-stream"} as unknown as MediaStream;
      pc.ontrack?.({track:recovered.track,receiver:fakeVideoReceiver(pc.stats),streams:[recoveredStream]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(4);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"a replacement track stays gated until current-stream presentation");
      controller.observePresentedVideoFrame(1,4);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"a new live video track restores normal input");
      const reattachedStream={id:"reattached-stream"} as unknown as MediaStream;
      input.sent.length=0;
      pc.ontrack?.({track:recovered.track,receiver:fakeVideoReceiver(pc.stats),streams:[reattachedStream]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(5);
      assert.equal(streams.at(-1),reattachedStream,"a new stream revision for the same track is attached");
      assert.deepEqual(input.sent.map(message=>message.type),["ping","release_all","ping"],"a reused track still releases input before requesting a replacement keyframe");
      assert.equal(input.sent[2]?.requestKeyFrame,true,"same-track stream replacement requests a fresh synchronization keyframe");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"changing stream revision gates input even when the track is reused");
      controller.observePresentedVideoFrame(2,4);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"a stale stream revision cannot reopen input");
      controller.observePresentedVideoFrame(1,5);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"a new frame from the reattached stream restores input");
      const muted=endedTrack("live",true);
      const mutedStream={id:"muted-stream"} as unknown as MediaStream;
      pc.ontrack?.({track:muted.track,receiver:fakeVideoReceiver(pc.stats),streams:[mutedStream]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(6);
      assert.equal(streams.at(-1),mutedStream,"an initially muted remote video stream is still attached to the viewer");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"an initially muted track keeps input blocked");
      assert.equal(input.sent.at(-1)?.type,"release_all","replacing active video with a muted track releases held input");
      controller.observeFirstFramePresented();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"first-frame confirmation cannot open input for a muted current track");
      controller.observePresentedVideoFrame(1,6);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"a frame while the current track is muted cannot open input");
      muted.emit("unmute");
      assert.ok(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),"unmuting the current track requests a fresh synchronization frame");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"unmuting alone cannot reopen input before a fresh current-track frame");
      controller.observeFirstFramePresented();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"the generic callback cannot reuse a frame received while muted");
      controller.observePresentedVideoFrame(2,6);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"unmuting the current video track restores input");
      (muted.track as unknown as {muted:boolean}).muted=true;
      assert.equal(controller.observePresentedVideoFrame(3,6),false,"a muted track blocks a frame before the mute event is delivered");
      assert.equal(controller.observePlaybackFrameCount(3,6),false,"fallback frame counts fail closed before a mute event");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"the live muted flag blocks input immediately");
      assert.equal(input.sent.at(-1)?.type,"release_all");
      muted.emit("mute");
      assert.equal(input.sent.at(-1)?.type,"release_all","muting the current video track releases held input");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"muting the current video track blocks subsequent input");
    }finally{controller.close();}
  });
});

test("controller does not republish receive telemetry after the current video track ends",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const listeners=new Map<string,EventListener>();
    const track={
      kind:"video" as const,readyState:"live" as MediaStreamTrackState,muted:false,
      addEventListener:(type:string,listener:EventListenerOrEventListenerObject)=>{if(typeof listener==="function")listeners.set(type,listener);},
    } as unknown as MediaStreamTrack;
    const samples:(VideoTelemetry|null)[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>samples.push(sample)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-track-stats-after-end"));
      pc.ontrack?.({track,receiver:fakeVideoReceiver(pc.stats),streams:[{id:"track-stats-stream"} as unknown as MediaStream]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.ok(samples.some(sample=>sample!==null),"the active track can publish an initial receive sample");
      (track as unknown as {readyState:MediaStreamTrackState}).readyState="ended";
      listeners.get("ended")?.({} as Event);
      const afterEnd=samples.length;
      pc.stats.set("stale-inbound",{id:"stale-inbound",type:"inbound-rtp",kind:"video",timestamp:2_000,bytesReceived:100,framesDecoded:10});
      fireTimeouts(2_000);
      await settle();
      assert.equal(samples.length,afterEnd,"old peer statistics cannot repopulate telemetry after the video track ends");
      assert.equal(samples.at(-1),null,"the ended track leaves diagnostics cleared");
      const replacement={kind:"video" as const,readyState:"live" as MediaStreamTrackState,muted:false} as MediaStreamTrack;
      pc.ontrack?.({track:replacement,receiver:fakeVideoReceiver(new Map()),streams:[{id:"replacement-after-end"} as unknown as MediaStream]} as unknown as RTCTrackEvent);
      fireTimeouts(2_000);
      await settle();
      assert.ok(samples.at(-1)!==null,"the polling loop resumes telemetry when a replacement video track arrives");
    }finally{controller.close();}
  });
});

test("controller drops old receiver FPS feedback when the remote video stream changes",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-presentation-reset"));
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const initialProbe=input.sent.find(message=>message.type==="ping")?.probeId;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:initialProbe,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:60}})} as MessageEvent);
      await settle();
      controller.observePresentation({samples:60,presentedFrames:61,fps:60,intervalP95Ms:16.7,intervalP99Ms:17,intervalMaxMs:20});
      (controller as unknown as {startLatencyProbe:()=>void}).startLatencyProbe();
      assert.equal(input.sent.at(-1)?.presentationFps,60);

      const replacement={id:"replacement-stream"} as unknown as MediaStream;
      const track={kind:"video"} as unknown as MediaStreamTrack;
      pc.ontrack?.({track,receiver:{} as RTCRtpReceiver,streams:[replacement]} as unknown as RTCTrackEvent);
      (controller as unknown as {startLatencyProbe:()=>void}).startLatencyProbe();
      assert.equal("presentationFps" in input.sent.at(-1)!,false);
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("a replacement remote video track resets receive pressure and restores automatic quality",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-track-replacement-quality"));
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      const pressure={samples:35,presentedFrames:36,fps:12,intervalP50Ms:80,intervalP95Ms:120,intervalMaxMs:150};
      controller.observePresentation(pressure);
      nowMs=2_000;
      controller.observePresentation(pressure);
      assert.equal((input.sent.at(-1)?.payload as {mode?:string;automatic?:boolean}).mode,"economy");
      input.sent.length=0;
      const stream={id:"replacement-stream"} as unknown as MediaStream;
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:{} as RTCRtpReceiver,streams:[stream]} as unknown as RTCTrackEvent);
      const restored=input.sent.find(message=>message.type==="quality_mode");
      assert.equal((restored?.payload as {mode?:string;automatic?:boolean}).mode,"auto");
      assert.equal((restored?.payload as {mode?:string;automatic?:boolean}).automatic,true);
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);
      else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller ignores in-flight receive stats from an earlier transport after recovery",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    let resolveStale!:(stats:RTCStatsReport)=>void;
    let statsCalls=0;
    let peerStatsCalls=0;
    pc.getStats=async()=>{peerStatsCalls++;return pc.stats as unknown as RTCStatsReport;};
    const receiver={
      jitterBufferTarget:99,
      getStats:()=>{
      statsCalls++;
      if(statsCalls===1)return new Promise(resolve=>{resolveStale=resolve;});
      return Promise.resolve(new Map() as unknown as RTCStatsReport);
      },
    } as unknown as RTCRtpReceiver;
    const samples:(VideoTelemetry|null)[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>samples.push(sample)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-stats-generation"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver,streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      assert.equal(statsCalls,0,"the first receive sample waits for a complete statistics interval");
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,1,"telemetry sampling begins when the media transport connects");

      pc.emitState("disconnected");
      await settle();
      assert.equal(samples.at(-1),null,"suspension clears the current telemetry");
      pc.emitState("connected");
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,1,"transport recovery does not start another read on the same pending receiver");
      assert.equal(peerStatsCalls,1,"the new generation can still sample the peer");
      const resumedSampleCount=samples.length;
      assert.notEqual(samples.at(-1),null);

      resolveStale(new Map() as unknown as RTCStatsReport);
      await settle();
      assert.equal(samples.length,resumedSampleCount,"the older getStats completion cannot overwrite resumed telemetry");
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,2,"receiver sampling resumes after the pending browser read settles");
    }finally{controller.close();}
  });
});

test("controller times out a hanging receive stats read and schedules the next sample",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    let statsCalls=0;
    let peerStatsCalls=0;
    let resolvePeerStats!:(stats:RTCStatsReport)=>void;
    pc.getStats=async()=>{
      peerStatsCalls++;
      if(peerStatsCalls===2)return new Promise(resolve=>{resolvePeerStats=resolve;});
      return pc.stats as unknown as RTCStatsReport;
    };
    let resolveFirstStats!:(stats:RTCStatsReport)=>void;
    const receiver={
      getStats:()=>{
        statsCalls++;
        if(statsCalls===1)return new Promise<RTCStatsReport>(resolve=>{resolveFirstStats=resolve;});
        return Promise.resolve(new Map() as unknown as RTCStatsReport);
      },
    } as unknown as RTCRtpReceiver;
    const samples:(VideoTelemetry|null)[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>samples.push(sample)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-stats-timeout"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver,streams:[]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      await settle();
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,1,"the first receive sample starts after the media interval");
      fireTimeouts(1_000);
      await settle();
      assert.equal(samples.filter(sample=>sample!==null).length,1,"a timed-out receiver read falls back to a complete peer stats sample");
      assert.equal(peerStatsCalls,1);
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,1,"a receiver read that timed out but remains pending is not started again");
      assert.equal(peerStatsCalls,2,"future telemetry samples fall back to the peer while the receiver read remains pending");
      fireTimeouts(1_000);
      await settle();
      assert.equal(samples.at(-1),null,"when both stats paths fail, old measurements are cleared");
      const emptySamples=samples.length;
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,1);
      assert.equal(peerStatsCalls,2,"a hanging peer fallback does not accumulate browser reads either");
      assert.equal(samples.length,emptySamples,"the same outage does not repeatedly publish empty telemetry");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"stats failure does not invalidate already presented media");
      const resumedSamples=samples.length;
      resolveFirstStats(new Map() as unknown as RTCStatsReport);
      resolvePeerStats(new Map() as unknown as RTCStatsReport);
      await settle();
      assert.equal(samples.length,resumedSamples,"a late completion from the timed-out read cannot publish telemetry");
      fireTimeouts(2_000);
      await settle();
      assert.equal(statsCalls,2);
      assert.notEqual(samples.at(-1),null,"a newly requested sample restores telemetry");
    }finally{controller.close();}
  });
});

test("controller ignores late stats from a replaced receiver until the current receiver decodes a frame",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const firstVideoTrack={id:"first-video",kind:"video" as const,readyState:"live" as MediaStreamTrackState,muted:false};
    let muteListener:EventListener|undefined;
    const firstTrack=Object.assign(firstVideoTrack,{addEventListener:(type:string,listener:EventListenerOrEventListenerObject)=>{if(type==="mute"&&typeof listener==="function")muteListener=listener;}}) as unknown as MediaStreamTrack;
    const firstStats=new Map<string,Record<string,unknown>>([["first-inbound",{id:"first-inbound",type:"inbound-rtp",kind:"video",timestamp:2_000,bytesReceived:100,framesDecoded:10,freezeCount:0}]]);
    let resolveFirstStats!:(stats:RTCStatsReport)=>void;
    const firstReceiver={getStats:()=>new Promise<RTCStatsReport>(resolve=>{resolveFirstStats=resolve;})} as unknown as RTCRtpReceiver;
    const secondVideoStats={id:"second-inbound",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:0,freezeCount:0};
    const secondStats=new Map<string,Record<string,unknown>>([["second-inbound",secondVideoStats]]);
    const secondTrack={id:"second-video",kind:"video" as const,readyState:"live" as MediaStreamTrackState,muted:false} as unknown as MediaStreamTrack;
    const secondReceiver=fakeVideoReceiver(secondStats);
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-receiver-generation"));
      pc.ontrack?.({track:firstTrack,receiver:firstReceiver,streams:[]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"input waits for the first current-stream presentation");
      controller.observePresentedVideoFrame(1,1);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"a presented current video enables input before receiver-stat fallback is needed");
      fireTimeouts(2_000);
      await settle();
      assert.equal(typeof resolveFirstStats,"function","the first receiver stats sample is in flight");

      firstVideoTrack.muted=true;
      muteListener?.({} as Event);
      assert.equal(input.sent.at(-1)?.type,"release_all");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false);
      pc.ontrack?.({track:secondTrack,receiver:secondReceiver,streams:[]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(2);
      resolveFirstStats(firstStats as unknown as RTCStatsReport);
      await settle();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"late decoded-frame statistics from the replaced receiver cannot unlock input");
      controller.observePresentedVideoFrame(2,1);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"a callback for the old stream revision cannot unlock its replacement");

      fireTimeouts(2_000);
      await settle();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"the new receiver baseline is not proof of a decoded frame");
      controller.observePresentedVideoFrame(1,2);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"a first presented frame from the replacement stream enables input");
      secondVideoStats.timestamp=2_000;
      secondVideoStats.bytesReceived=100;
      secondVideoStats.framesDecoded=20;
      fireTimeouts(2_000);
      await settle();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"fresh decoded frames from the current receiver reopen input");
    }finally{controller.close();}
  });
});

test("host clears telemetry and ignores sender stats when transport suspends",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    let resolveStale!:(stats:RTCStatsReport)=>void;
    let statsCalls=0;
    pc.getStats=()=>{
      statsCalls++;
      return new Promise(resolve=>{resolveStale=resolve;});
    };
    const telemetry:(VideoTelemetry|null)[]=[];
    const token="host-token";
    const host=new HostPeer("session",token,new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>telemetry.push(sample)},{
      inputSessionToken:token,
      loadIceServers:async()=>[],
      createPeerConnection:()=>pc as unknown as RTCPeerConnection,
    });
    try{
      await host.start(hostStream(),new InputEventGate(token,()=>true));
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-initial\r\n"}});
      pc.emitState("connected");
      await settle();
      assert.equal(statsCalls,0,"the first sender sample waits for a complete statistics interval");
      fireTimeouts(1_500);
      await settle();
      assert.equal(statsCalls,1);

      pc.emitState("disconnected");
      await settle();
      assert.equal(telemetry.at(-1),null,"the host clears stale sender telemetry during recovery");
      const suspendedCount=telemetry.length;
      resolveStale(new Map() as unknown as RTCStatsReport);
      await settle();
      assert.equal(telemetry.length,suspendedCount,"a late sender sample cannot repopulate telemetry after suspension");
    }finally{host.close();}
  });
});

test("receive telemetry starts a fresh counter baseline after video track replacement",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:globalThis.setTimeout});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:globalThis.clearTimeout});
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const inbound={id:"inbound-video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:0,packetsReceived:0,packetsLost:0,jitter:0,freezeCount:0};
    pc.stats.set(inbound.id,inbound);
    const samples:Array<VideoTelemetry|null>=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>samples.push(sample)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const sampleAt=async(time:number)=>{
      nowMs=time;
      inbound.timestamp=time;inbound.bytesReceived+=10_000;inbound.framesDecoded+=30;inbound.packetsReceived+=40;
      fireTimeouts(2_000);
      await settle();
      return samples.filter((sample):sample is VideoTelemetry=>sample!==null).at(-1);
    };
    try{
      await controller.handleSignal(offer("session","host-track-stats-baseline"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:fakeVideoReceiver(pc.stats),streams:[{id:"first-track-stream"} as unknown as MediaStream]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      await sampleAt(2_000);
      const firstInterval=await sampleAt(4_000);
      assert.equal(firstInterval?.fps,15,"the first track reports its own decoded-frame interval");
      samples.length=0;
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:fakeVideoReceiver(pc.stats),streams:[{id:"replacement-track-stream"} as unknown as MediaStream]} as unknown as RTCTrackEvent);
      assert.deepEqual(samples,[null],"track replacement invalidates stale telemetry immediately");
      const replacementBaseline=await sampleAt(6_000);
      assert.equal(replacementBaseline?.fps,undefined,"the first sample of the replacement track only seeds its baseline");
      assert.equal(replacementBaseline?.bitrateKbps,undefined);
      assert.equal(replacementBaseline?.freezeDelta,undefined);
      const replacementInterval=await sampleAt(8_000);
      assert.equal(replacementInterval?.fps,15,"subsequent rates are computed within the replacement track only");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);
      else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller explicitly requests an authenticated recovery keyframe when ready",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-manual-keyframe"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const probeId=input.sent.find(message=>message.type==="ping")?.probeId;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId,senderEncoding:{targetFps:60},qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;

      assert.equal(controller.requestVideoRecoveryKeyFrame(),true);
      const requests=input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true);
      assert.equal(requests.length,1);
      assert.equal(requests[0]?.sessionToken,"controller-token");
      assert.equal(requests[0]?.presentationFps,1);
      assert.equal(requests[0]?.presentationTargetFps,60);
    }finally{controller.close();}
  });
});

test("controller manually requests a keyframe for the selected secondary display only",async()=>{
  await withBrowserGlobals(async()=>{
  const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{});
  const input=new FakeChannel("input");
  const track={kind:"video",readyState:"live",stop:()=>{}} as unknown as MediaStreamTrack;
  const stream={id:"secondary-stream",active:true,getVideoTracks:()=>[track],getTracks:()=>[track]} as unknown as MediaStream;
  const state=controller as unknown as {
    transportReady:boolean;inputChannel:RTCDataChannel;presentationVisible:boolean;heartbeat:{probe:(now:number)=>number};
    remoteDisplaySlots:Map<string,{displayEpoch:number;streamId:string;stream?:MediaStream}>;
  };
  state.transportReady=true;state.inputChannel=input as unknown as RTCDataChannel;state.presentationVisible=true;state.heartbeat={probe:()=>17};
  state.remoteDisplaySlots.set("secondary-1",{displayEpoch:1,streamId:stream.id!,stream});
  try{
    assert.equal(controller.requestSharedDisplayKeyFrame("unknown-slot"),false);
    assert.equal(controller.requestSharedDisplayKeyFrame("secondary-1"),true);
    assert.equal(controller.requestSharedDisplayKeyFrame("secondary-1"),false,"the same display is rate limited");
    assert.equal(input.sent.length,1);
    assert.deepEqual(input.sent[0],{type:"ping",sessionToken:"controller-token",ts:input.sent[0]?.ts,probeId:17,requestKeyFrame:true,sharedDisplaySlotId:"secondary-1"});
  }finally{controller.close();}
  });
});

test("host routes secondary-display keyframe requests without requesting the primary frame",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const started=await startedHost(pc,new FakeSocket());
    const calls:Array<{encodingOptions?:Array<{keyFrame?:boolean}>}> = [];
    const sender={getParameters:()=>({encodings:[{}]}),setParameters:async(_parameters:RTCRtpSendParameters,options?:{encodingOptions?:Array<{keyFrame?:boolean}>})=>{calls.push(options??{});}};
    const track={kind:"video",readyState:"live",getSettings:()=>({width:1280,height:720,frameRate:30}),stop:()=>{}} as unknown as MediaStreamTrack;
    const hostState=started.host as unknown as {sharedDisplaySenders:Map<string,unknown>};
    hostState.sharedDisplaySenders.set("secondary-1",{displayEpoch:1,streamId:"secondary-stream",stream:{} as MediaStream,track,sender,
      presentationRate:new RemotePresentationRatePolicy(),lastPresentationSequence:0});
    const primaryKeyFrameCalls=pc.keyFrameOptionCalls.length;
    try{
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:9,requestKeyFrame:true,sharedDisplaySlotId:"secondary-1"})} as MessageEvent);
      await settle();
      assert.equal(calls.length,1);
      assert.deepEqual(calls[0]?.encodingOptions,[{keyFrame:true}]);
      assert.equal(pc.keyFrameOptionCalls.length,primaryKeyFrameCalls,"the primary sender remains untouched");
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:10,requestKeyFrame:true,sharedDisplaySlotId:"unknown-slot"})} as MessageEvent);
      await settle();
      assert.equal(calls.length,1,"unknown display requests fail closed");
      assert.equal(pc.keyFrameOptionCalls.length,primaryKeyFrameCalls,"invalid display requests do not fall back to the primary sender");
    }finally{started.host.close();}
  });
});

test("controller piggybacks bounded per-display presentation samples on authenticated pings",async()=>{
  await withBrowserGlobals(async()=>{
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{});
    const input=new FakeChannel("input");
    const track={kind:"video",readyState:"live",stop:()=>{}} as unknown as MediaStreamTrack;
    const stream={id:"secondary-stream",active:true,getVideoTracks:()=>[track],getTracks:()=>[track]} as unknown as MediaStream;
    const state=controller as unknown as {
      transportReady:boolean;inputChannel:RTCDataChannel;presentationVisible:boolean;heartbeat:{probe:(now:number)=>number;expired:(now:number)=>boolean};
      remoteDisplaySlots:Map<string,{displayEpoch:number;streamId:string;stream?:MediaStream}>;
      sendPresentationProbe:(now:number)=>void;
    };
    state.transportReady=true;state.inputChannel=input as unknown as RTCDataChannel;state.presentationVisible=true;
    state.heartbeat={probe:()=>19,expired:()=>false};
    state.remoteDisplaySlots.set("secondary-1",{displayEpoch:1,streamId:stream.id!,stream});
    try{
      controller.reportSharedDisplayPresentation("unknown-slot","no-stream",30);
      controller.reportSharedDisplayPresentation("secondary-1","secondary-stream",0);
      state.sendPresentationProbe(performance.now());
      const ping=input.sent.filter(message=>message.type==="ping").at(-1);
       assert.deepEqual(ping?.sharedDisplayPresentation,[{slotId:"secondary-1",sequence:1,fps:0}]);
      controller.reportSharedDisplayPresentation("secondary-1","secondary-stream",31,undefined,101);
      controller.reportSharedDisplayPresentation("secondary-1","secondary-stream",31,undefined,12.5);
      state.sendPresentationProbe(performance.now());
      const latest=input.sent.filter(message=>message.type==="ping").at(-1);
       assert.deepEqual(latest?.sharedDisplayPresentation,[{slotId:"secondary-1",sequence:2,fps:31,droppedFramePercent:12.5}]);
       const samples=state as unknown as {sharedDisplayPresentation:Map<string,{streamId:string;displayEpoch:number;sequence:number;fps:number;droppedFramePercent?:number;observedAt:number}>};
       samples.sharedDisplayPresentation.set("secondary-1",{streamId:"secondary-stream",displayEpoch:1,sequence:2,fps:31,droppedFramePercent:12.5,observedAt:performance.now()-6_000});
      state.sendPresentationProbe(performance.now());
      assert.equal(input.sent.filter(message=>message.type==="ping").at(-1)?.sharedDisplayPresentation,undefined,"expired observations are omitted");
      controller.clearSharedDisplayPresentation("secondary-1","other-stream");
      controller.reportSharedDisplayPresentation("secondary-1","old-stream",45);
      controller.setPresentationVisible(false);
      assert.equal(samples.sharedDisplayPresentation.get("secondary-1")?.sequence,2,"hidden state preserves the anti-replay sequence");
      assert.equal(samples.sharedDisplayPresentation.get("secondary-1")?.observedAt,Number.NEGATIVE_INFINITY,"hidden state expires the feedback");
      controller.setPresentationVisible(true);
      controller.reportSharedDisplayPresentation("secondary-1","secondary-stream",42);
      state.sendPresentationProbe(performance.now());
      assert.deepEqual(input.sent.filter(message=>message.type==="ping").at(-1)?.sharedDisplayPresentation,
         [{slotId:"secondary-1",sequence:3,fps:42}],"visible feedback resumes with a fresh monotonic sequence");
       controller.reportSharedDisplayPresentation("secondary-1","secondary-stream",0,false);
       controller.setPresentationVisible(false);
       controller.setPresentationVisible(true);
       state.sendPresentationProbe(performance.now());
       assert.deepEqual(input.sent.filter(message=>message.type==="ping").at(-1)?.sharedDisplayPresentation,
         [{slotId:"secondary-1",sequence:4,fps:0,displayEpoch:1,visible:false}],"manual pause remains slot-scoped across page hide/show");
    }finally{controller.close();}
  });
});

test("host adapts only the matching secondary sender to fresh presentation feedback",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const captureRates:Array<{slotId:string;fps:number}>=[];
    const started=await startedHost(pc,new FakeSocket(),[],undefined,undefined,false,undefined,undefined,
      (slotId,fps)=>captureRates.push({slotId,fps}));
    const sentRates:number[]=[];
    const sentBitrates:number[]=[];
    const sharedTrack={kind:"video",readyState:"live",getSettings:()=>({width:1280,height:720,frameRate:60}),stop:()=>{}} as unknown as MediaStreamTrack;
    const shared={displayEpoch:1,streamId:"secondary-stream",stream:{id:"secondary-stream"} as MediaStream,track:sharedTrack,
      presentationRate:new RemotePresentationRatePolicy(),lastPresentationSequence:0,appliedEncoding:undefined,
      sender:{getParameters:()=>({encodings:[{}]}),setParameters:async(parameters:RTCRtpSendParameters)=>{
        sentRates.push(parameters.encodings?.[0]?.maxFramerate??0);
        sentBitrates.push(parameters.encodings?.[0]?.maxBitrate??0);
      }} as unknown as RTCRtpSender};
    const hostState=started.host as unknown as {sharedDisplaySenders:Map<string,unknown>;appliedMaxBitrate:number;appliedMaxFramerate:number};
    hostState.sharedDisplaySenders.set("secondary-1",shared);
    const primaryRateCount=pc.appliedVideoFramerates.length;
    try{
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:31,
        presentationVisible:true,sharedDisplayPresentation:[{slotId:"secondary-1",sequence:1,fps:15}]})} as MessageEvent);
      await settle();
      assert.equal(sentRates.at(-1),17,"the slot uses measured presentation FPS plus policy headroom");
      assert.equal(captureRates.at(-1)?.fps,17);
      assert.equal(pc.appliedVideoFramerates.length,primaryRateCount,"secondary feedback does not rewrite the primary sender");
       started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:35,
         presentationVisible:true,sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:1,sequence:2,fps:0,visible:false}]})} as MessageEvent);
       await settle();
       assert.equal(sentRates.at(-1),1,"manual pause reduces only this secondary stream to a one-fps recovery probe");
       assert.ok(sentBitrates.at(-1)!<=150_000,"manual pause applies the bounded secondary bitrate ceiling");
       started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:36,presentationVisible:true})} as MessageEvent);
       await settle();
       assert.equal(sentRates.at(-1),1,"a page foreground heartbeat cannot undo a per-display manual pause");
       const pausedWrites=sentRates.length;
       started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:37,
         presentationVisible:true,sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:1,sequence:1,fps:60,visible:true}]})} as MessageEvent);
       await settle();
       assert.equal(sentRates.length,pausedWrites,"a stale visible sample cannot resume a manually paused display");
       started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:39,
         presentationVisible:true,sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:2,sequence:3,fps:30,visible:true}]})} as MessageEvent);
       await settle();
       assert.equal(sentRates.length,pausedWrites,"a visibility update from a different display epoch cannot resume this slot");
       started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:38,
         presentationVisible:true,sharedDisplayPresentation:[{slotId:"secondary-1",displayEpoch:1,sequence:3,fps:30,visible:true}]})} as MessageEvent);
       await settle();
       assert.equal(sentRates.at(-1),30,"a fresh explicit resume restores the normal adaptive frame-rate ceiling");
       assert.ok(sentBitrates.at(-1)!>150_000,"an explicit resume restores the normal secondary bitrate budget");
      const validWrites=sentRates.length;
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:32,
        presentationVisible:true,sharedDisplayPresentation:[{slotId:"unknown-slot",sequence:1,fps:1}]})} as MessageEvent);
      await settle();
      assert.equal(sentRates.length,validWrites,"unknown slots fail closed");
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:33,
        presentationVisible:true,sharedDisplayPresentation:[{slotId:"secondary-1",sequence:1,fps:60}]})} as MessageEvent);
      await settle();
      assert.equal(sentRates.length,validWrites,"replayed sample sequences do not alter the rate");
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),probeId:34,presentationVisible:false})} as MessageEvent);
      await settle();
      assert.equal(sentRates.at(-1),5,"hidden presentation applies the low-work capture ceiling");
    }finally{started.host.close();}
  });
});

test("controller requests one bounded keyframe when the initial video track connects without a frame",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-initial-keyframe"));
      emitLiveVideoTrack(pc);
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const requests=input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true);
      assert.equal(requests.length,1,"initial video readiness asks for one bounded synchronization frame");
      assert.equal(requests[0]?.presentationFps,1);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"the keyframe request does not bypass the no-frame input gate");
    }finally{controller.close();}
  });
});

test("a video track that arrives after transport connection still receives one initial keyframe request",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-late-video-track"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      emitLiveVideoTrack(pc);
      await settle();
      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true).length,1,"late video arrival requests one bounded keyframe");
    }finally{controller.close();}
  });
});

test("controller starts recovery probing when the data channel opens after the peer connects",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-delayed-input-open"));
      emitLiveVideoTrack(pc);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.readyState="connecting";
      pc.emitState("connected");
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),false,"a closed input channel cannot receive recovery traffic");
      input.readyState="open";
      input.onopen?.();
      await settle();
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),true,"input-open transition starts the missing initial recovery probe");
      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame!==true).length,1,"the delayed open starts one heartbeat probe instead of resetting it twice");
    }finally{controller.close();}
  });
});

test("controller releases and gates input after a presentation stall until the current stream advances",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-presentation-stall-gate"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(10,1);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const keyDown=()=>controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}});
      assert.equal(keyDown(),true,"presented current-stream video enables input");
      controller.reportVideoPresentationStall();
      assert.ok(input.sent.some(message=>message.type==="release_all"),"a visible presentation stall releases held input immediately");
      assert.ok(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),"a visible presentation stall requests a bounded recovery keyframe");
      assert.equal(keyDown(),false,"input remains gated while the view is frozen");
      assert.equal(controller.observePresentedVideoFrame(10,1),false,"the old frame count cannot reopen a stalled view");
      assert.equal(keyDown(),false);
      assert.equal(controller.observePresentedVideoFrame(11,1),true,"fresh current-stream presentation confirms recovery");
      assert.equal(keyDown(),true,"input resumes only after the new frame is presented");
    }finally{controller.close();}
  });
});

test("foreground return keeps remote input gated until the current video stream presents a new frame",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-visibility-input-gate"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(10,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const keyDown=()=>controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}});
      assert.equal(keyDown(),true,"visible current-stream presentation enables control");

      const beforeHide=input.sent.length;
      controller.setPresentationVisible(false);
      assert.ok(input.sent.slice(beforeHide).some(message=>message.type==="release_all"),"backgrounding releases held remote input before its keepalive");
      assert.equal(keyDown(),false,"background visibility gates all ordinary remote input");
      controller.setPresentationVisible(true);
      assert.equal(controller.observePresentedVideoFrame(10,1),false,"the pre-background frame cannot reopen control");
      assert.equal(keyDown(),false,"foreground return waits for current-stream visual progress");
      assert.equal(controller.observePresentedVideoFrame(11,1),true,"a new current-stream presented frame restores availability");
      assert.equal(keyDown(),true,"control resumes only after the fresh visible frame");
    }finally{controller.close();}
  });
});

test("late hidden frame callbacks cannot reopen input during transport recovery",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-hidden-recovery-frame"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(10,1),true);
      controller.setPresentationVisible(false);
      assert.equal(controller.observePresentedVideoFrame(11,1),false,"a late presented-frame callback cannot count while hidden");
      assert.equal(controller.observePlaybackFrameCount(11,1),false,"a hidden playback fallback cannot count as fresh progress");
      assert.equal(controller.observeFirstFramePresented(),false,"the generic first-frame callback remains gated while hidden");
      await (controller as unknown as {onTransportResumed:()=>Promise<void>}).onTransportResumed();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,
        "transport resume cannot reopen input until the focused view presents a fresh frame");
    }finally{controller.close();}
  });
});

test("transport recovery requests a fresh keyframe before the current video frame reopens input",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-recovery-keyframe"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      (controller as unknown as {onTransportSuspended:()=>void}).onTransportSuspended();
      input.sent.length=0;
      (controller as unknown as {onTransportResumed:()=>void}).onTransportResumed();
      assert.ok(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),"transport recovery requests a fresh keyframe");
      assert.equal(controller.observePresentedVideoFrame(1,1),false,"the old frame cannot reopen input after recovery");
      assert.equal(controller.observePresentedVideoFrame(2,1),true,"the new presented frame completes recovery");
    }finally{controller.close();}
  });
});

test("a congested control channel preserves one bounded release_all barrier during a video stall",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-stall-release-backpressure"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.bufferedAmount=64*1024+1;
      const before=input.sent.filter(message=>message.type==="release_all").length;

      controller.reportVideoPresentationStall();
      assert.equal(input.sent.filter(message=>message.type==="release_all").length,before+1,"the stall queues one ordered release beyond the ordinary congestion threshold");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"video stall still blocks ordinary input");
      assert.equal(controller.sendInput({type:"release_all",sessionToken:"controller-token",ts:Date.now()}),true);
      assert.equal(input.sent.filter(message=>message.type==="release_all").length,before+1,"repeated releases do not grow an already congested channel");
      assert.equal(pc.closed,false,"release safety does not tear down the authorized session");
      assert.deepEqual(failures,[]);

      input.bufferedAmount=0;
      input.onbufferedamountlow?.();
      assert.equal(controller.sendInput({type:"release_all",sessionToken:"controller-token",ts:Date.now(),payload:{ignored:"x".repeat(100_000)}}),true);
      assert.equal(input.sent.filter(message=>message.type==="release_all").length,before+2,"draining below the reserve threshold permits a later release");
      assert.equal(input.sent.at(-1)?.payload,undefined,"the release reserve strips irrelevant caller payloads to stay small");
    }finally{controller.close();}
  });
});

test("congested key and mouse release edges collapse into the reserved release barrier",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-release-edge-backpressure"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.bufferedAmount=64*1024+1;
      const previousSequence=input.sent.at(-1)?.sequence??0;

      assert.equal(controller.sendInput({type:"key_up",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true);
      assert.equal(input.sent.at(-1)?.type,"release_all","a key release is upgraded to a reliable release barrier under congestion");
      assert.ok((input.sent.at(-1)?.sequence??0)>previousSequence,"the release barrier stays after earlier ordered input");
      assert.equal(controller.sendInput({type:"mouse_up",sessionToken:"controller-token",ts:Date.now(),payload:{button:"left"}}),true);
      assert.equal(input.sent.filter(message=>message.type==="release_all").length,1,"release edges share the same bounded queued barrier");
      assert.equal(pc.closed,false);
      assert.deepEqual(failures,[]);
    }finally{controller.close();}
  });
});

test("temporary control-channel backpressure does not close an authorized session",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-control-backpressure"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const probeId=input.sent.find(message=>message.type==="ping")?.probeId;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      input.bufferedAmount=64*1024+1;

      assert.equal(controller.setQualityMode("economy"),true,"a full control channel queues the latest quality preference without tearing down the session");
      assert.equal(pc.closed,false);
      assert.deepEqual(failures,[]);
      assert.equal(controller.setQualityMode("sharp"),true,"a later explicit selection replaces the queued preference");
      assert.equal(input.sent.filter(message=>message.type==="quality_mode").length,0);

      input.bufferedAmount=0;
      input.onbufferedamountlow?.();
      input.onbufferedamountlow?.();
      assert.equal(input.sent.at(-1)?.type,"quality_mode");
      assert.deepEqual(input.sent.at(-1)?.payload,{mode:"sharp",automatic:false},"buffer recovery sends exactly the latest user-selected mode");
      assert.equal(input.bufferedAmountLowThreshold,1024,"quality recovery restores the normal pointer low-water mark");
    }finally{controller.close();}
  });
});

test("control backpressure keeps reliable remote input fail-closed",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-input-backpressure"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.bufferedAmount=64*1024+1;
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false);
      assert.equal(pc.closed,true,"a saturated reliable input channel still closes instead of silently losing a key edge");
      assert.deepEqual(failures,["input_congested"]);
    }finally{controller.close();}
  });
});

test("native input backlog ends the host session with an explicit reconnect reason",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const hostToken="host-session-token";
    const host=new HostPeer("session",hostToken,new FakeSocket() as unknown as WebSocket,[],{
      onFailure:reason=>failures.push(reason),
    },{
      inputSessionToken:hostToken,
      loadIceServers:async()=>[],
      createPeerConnection:configuration=>{Object.assign(pc.configuration,configuration);return pc as unknown as RTCPeerConnection;},
    });
    const gate=new InputEventGate(hostToken,()=>true,1_000,()=>new Promise<never>(()=>{}));
    try{
      await host.start(hostStreamWithTrack().stream,gate);
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-input-backlog\r\n"}});
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const event=(sequence:number)=>({type:"key_down",sessionToken:hostToken,ts:Date.now(),sequence,payload:{key:"a",code:"Burst"+sequence}});
      for(let sequence=0;sequence<257;sequence++)input.onmessage?.({data:JSON.stringify(event(sequence))} as MessageEvent);
      await settle();
      assert.deepEqual(failures,["input_congested"],"a native IPC backlog maps to the existing safe-stop/reconnect failure");
      assert.equal(pc.closed,true);
    }finally{host.close();}
  });
});

test("host input pause status is sent only after the authenticated input channel is ready",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const hostToken="host-session-token";
    const host=new HostPeer("session",hostToken,new FakeSocket() as unknown as WebSocket,[],{}, {
      inputSessionToken:hostToken,
      loadIceServers:async()=>[],
      createPeerConnection:configuration=>{Object.assign(pc.configuration,configuration);return pc as unknown as RTCPeerConnection;},
    });
    try{
      assert.equal(host.setHostInputPaused(true),false);
      await host.start(hostStreamWithTrack().stream,new InputEventGate(hostToken,()=>true));
      await host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),payload:{type:"answer",sdp:"v=0\\r\\na=ice-ufrag:controller-pause\\r\\n"}});
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      assert.equal(host.setHostInputPaused(true),true);
      assert.equal(host.setHostInputPaused(false),true);
      assert.deepEqual(input.sent.filter(message=>message.type==="input_status").map(message=>({type:message.type,sessionId:message.sessionId,sessionToken:message.sessionToken,reason:message.reason,rejected:message.rejected,hostPaused:message.hostPaused})),[
        {type:"input_status",sessionId:"session",sessionToken:hostToken,reason:"paused",rejected:0,hostPaused:true},
        {type:"input_status",sessionId:"session",sessionToken:hostToken,reason:"paused",rejected:0,hostPaused:false},
      ]);
    }finally{host.close();}
  });
});

test("controller reserves event budget for reliable input edges and restores pointer pacing",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let now=100;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>now});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-keyboard-pointer-budget"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const pacing=(controller as unknown as {pointerRateLimitBackoff:{interval:(base:number,time:number)=>number}}).pointerRateLimitBackoff;
      assert.equal(pacing.interval(POINTER_INTERVAL_MS,now),POINTER_INTERVAL_MS);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true);
      assert.equal(pacing.interval(POINTER_INTERVAL_MS,now),RATE_LIMITED_POINTER_INTERVAL_MS,"keyboard activity reserves 30 input events per second for reliable key transitions");
      for(let index=0;index<74;index++)
        assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"b",code:`Burst${index}`}}),true);
      assert.equal(pacing.interval(POINTER_INTERVAL_MS,now),1_000/30,"a dense reliable-input burst leaves a smaller pointer budget");
      now+=INTERACTIVE_INPUT_POINTER_RESERVE_MS-1;
      assert.equal(pacing.interval(POINTER_INTERVAL_MS,now),1_000/30);
      now+=1;
      assert.equal(pacing.interval(POINTER_INTERVAL_MS,now),POINTER_INTERVAL_MS,"pointer pacing returns to 90 Hz after the reserve window");
      assert.equal(controller.sendInput({type:"mouse_down",sessionToken:"controller-token",ts:Date.now(),payload:{x:32,y:18,button:0}}),true);
      assert.equal(pacing.interval(POINTER_INTERVAL_MS,now),RATE_LIMITED_POINTER_INTERVAL_MS,"drag starts reserve reliable capacity before subsequent pointer movement");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller surfaces a host recovery pause without treating it as a rejection",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const statuses:Array<{reason:string;rejected:number}>=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{
      onInputStatus:status=>statuses.push(status),
    },{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-input-paused"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"input_status",sessionId:"session",sessionToken:"controller-token",reason:"paused",rejected:0,hostPaused:true})} as MessageEvent);
      input.onmessage?.({data:JSON.stringify({type:"input_status",sessionId:"session",sessionToken:"controller-token",reason:"paused",rejected:0,hostPaused:false})} as MessageEvent);
      input.onmessage?.({data:JSON.stringify({type:"input_status",sessionId:"session",sessionToken:"wrong-token",reason:"paused",rejected:0,hostPaused:true})} as MessageEvent);
      input.onmessage?.({data:JSON.stringify({type:"input_status",sessionId:"session",sessionToken:"controller-token",reason:"paused",rejected:0,hostPaused:"yes"})} as MessageEvent);
      assert.deepEqual(statuses,[{reason:"paused",rejected:0,hostPaused:true},{reason:"paused",rejected:0,hostPaused:false}]);
      assert.equal(pc.closed,false);
    }finally{controller.close();}
  });
});

test("controller queues a keyframe request above 64 KiB and sends one authenticated ping after input drains",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-keyframe-backpressure"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.bufferedAmount=64*1024+1;

      assert.equal(controller.requestVideoRecoveryKeyFrame(),true,"backpressure queues rather than rejects the explicit recovery request");
      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true).length,0,"a queued request is not sent while the input buffer exceeds 64 KiB");

      input.bufferedAmount=0;
      input.onbufferedamountlow?.();
      input.onbufferedamountlow?.();
      const requests=input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true);
      assert.equal(requests.length,1,"draining the input buffer sends one queued request even across repeated low-buffer events");
      assert.equal(requests[0]?.sessionToken,"controller-token","the queued keyframe ping retains controller authentication");
    }finally{controller.close();}
  });
});

test("controller queues a frozen-presentation hint above 64 KiB and sends it after input drains",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-stall-hint-backpressure"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.bufferedAmount=64*1024+1;

      assert.equal((controller as unknown as {sendPresentationStallHint:()=>boolean}).sendPresentationStallHint(),true);
      assert.equal(input.sent.length,0,"a saturated control channel queues the frozen-presentation hint");
      assert.equal(input.bufferedAmountLowThreshold,64*1024);

      input.bufferedAmount=0;
      input.onbufferedamountlow?.();
      const hints=input.sent.filter(message=>message.type==="ping"&&message.presentationStall===true);
      assert.equal(hints.length,1,"the low-water callback sends one frozen-presentation hint");
      assert.equal(hints[0]?.presentationFps,1);
      assert.equal(hints[0]?.sessionToken,"controller-token");
      assert.equal(input.bufferedAmountLowThreshold,1_024);
    }finally{controller.close();}
  });
});

test("control backpressure queues one fresh heartbeat probe and flushes it after input drains",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-heartbeat-backpressure"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.bufferedAmount=64*1024+1;

      (controller as unknown as {sendPresentationProbe:(now:number)=>void}).sendPresentationProbe(performance.now());
      assert.equal(input.sent.length,0,"a congested control channel does not create an unsendable heartbeat probe");
      assert.equal(input.bufferedAmountLowThreshold,64*1024);

      input.bufferedAmount=0;
      input.onbufferedamountlow?.();
      const probes=input.sent.filter(message=>message.type==="ping");
      assert.equal(probes.length,1,"the low-water callback flushes one fresh probe");
      assert.equal(probes[0]?.sessionToken,"controller-token");
      assert.equal(input.bufferedAmountLowThreshold,1_024,"the probe flush restores the normal low-water threshold");
    }finally{controller.close();}
  });
});

test("a fresh presented frame cancels a queued keyframe recovery request",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-keyframe-fresh-frame"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.bufferedAmount=64*1024+1;

      assert.equal(controller.requestVideoRecoveryKeyFrame(),true,"the explicit recovery request is queued under input backpressure");
      assert.equal(controller.observePresentedVideoFrame(2,1),true,"a newer frame confirms visible recovery before the request can be sent");
      input.bufferedAmount=0;
      input.onbufferedamountlow?.();

      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true).length,0,"a fresh presented frame cancels the queued keyframe request");
    }finally{controller.close();}
  });
});

test("hiding presentation cancels a queued keyframe recovery request",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-keyframe-hidden-view"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.bufferedAmount=64*1024+1;

      assert.equal(controller.requestVideoRecoveryKeyFrame(),true,"the explicit recovery request is queued while presentation is visible");
      controller.setPresentationVisible(false);
      input.bufferedAmount=0;
      input.onbufferedamountlow?.();

      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true).length,0,"hiding presentation cancels the queued keyframe request");
    }finally{controller.close();}
  });
});

test("automatic keyframe requests respect cooldown while manual recovery can retry",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-keyframe-cooldown"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      const requestAutomatic=(controller as unknown as {requestKeyFrameForReceiveStall:()=>boolean}).requestKeyFrameForReceiveStall.bind(controller);

      assert.equal(requestAutomatic(),true);
      assert.equal(requestAutomatic(),false,"automatic receiver requests remain cooldown-limited");
      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true).length,1);
      assert.equal(controller.requestVideoRecoveryKeyFrame(),true,"an explicit user retry may bypass the automatic cooldown");
      assert.equal(controller.requestVideoRecoveryKeyFrame(),false);
      const requests=input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true);
      assert.equal(requests.length,2);
      assert.equal(requests.at(-1)?.sessionToken,"controller-token");
    }finally{controller.close();}
  });
});

test("controller does not request a recovery keyframe while presentation is hidden",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-hidden-keyframe"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      controller.setPresentationVisible(false);
      input.sent.length=0;

      assert.equal(controller.requestVideoRecoveryKeyFrame(),false);
      assert.equal(input.sent.filter(message=>message.type==="ping"&&message.requestKeyFrame===true).length,0);
    }finally{controller.close();}
  });
});

test("controller raises receive buffer after a fresh WebRTC freeze-counter delta",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const videoStats={id:"inbound-video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:0,packetsReceived:0,packetsLost:0,jitter:0,freezeCount:0};
    pc.stats.set("inbound-video",videoStats);
    let sawFreezeDelta=false;
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>{if(sample?.freezeDelta!=null&&sample.freezeDelta>0)sawFreezeDelta=true;}}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-freeze-pressure"));
      const receiver=fakeVideoReceiver(pc.stats,99);
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver,streams:[]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const keyframeAlreadyOutstanding=input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true);
      input.sent.length=0;
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"input remains gated until the current video is presented");
      controller.observePresentedVideoFrame(1,1);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,"current video presentation permits input before a freeze delta");
      assert.equal(receiver.jitterBufferTarget,5,"the initial counter snapshot does not raise the interactive playout target");
      for(const time of [2_000,4_000,6_000,8_000]){
        nowMs=time;videoStats.timestamp=time;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;videoStats.freezeCount+=1;
        fireTimeouts(2_000);await settle();
        if(sawFreezeDelta){
          assert.equal(receiver.jitterBufferTarget,30,"the preferred receive buffer rises in the first stats window with a fresh freeze delta");
          break;
        }
      }
      assert.equal(sawFreezeDelta,true,"the fixture produces a fresh freeze-counter delta");
      assert.equal(receiver.jitterBufferTarget,30,"a fresh freeze-counter delta keeps the controller buffer raised");
      assert.ok(input.sent.some(message=>message.type==="release_all"),"a fresh receive freeze releases held input");
      assert.ok(keyframeAlreadyOutstanding||input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),
        "a fresh receive freeze retains or requests an immediate synchronization frame without duplicating an outstanding request");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,"input stays blocked while receive freezes persist");
      nowMs=videoStats.timestamp+2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;
      fireTimeouts(2_000);await settle();
      nowMs=videoStats.timestamp+2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;
      fireTimeouts(2_000);await settle();
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false,
        "decoded-frame statistics alone cannot reopen input before presentation");
      assert.equal(controller.observePresentedVideoFrame(2,1),true,"a fresh presented frame confirms that the frozen view visibly resumed");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true,
        "input resumes only after the fresh decoded frame is presented");
      nowMs=videoStats.timestamp+2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;videoStats.freezeCount+=1;
      fireTimeouts(2_000);await settle();
      assert.equal(receiver.jitterBufferTarget,30,"the first freeze after recovery restarts the receive-buffer policy");
      nowMs=videoStats.timestamp+2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;
      fireTimeouts(2_000);await settle();
      nowMs=videoStats.timestamp+2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;videoStats.freezeCount+=1;
      fireTimeouts(2_000);await settle();
      assert.equal(receiver.jitterBufferTarget,50,"a second fresh freeze raises the controller to its bounded high-buffer target");
      controller.setPresentationVisible(false);
      assert.equal(receiver.jitterBufferTarget,15,"hiding the view clears accumulated jitter-buffer headroom");
      input.sent.length=0;
      nowMs=videoStats.timestamp+2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.framesDecoded+=30;videoStats.packetsReceived+=40;videoStats.freezeCount+=1;
      fireTimeouts(2_000);await settle();
      assert.equal(receiver.jitterBufferTarget,15,"hidden-view freezes do not raise the receive buffer");
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),false,"hidden-view freezes do not request extra keyframes");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller escalates the applied receive buffer after sustained severe network jitter",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    setInboundVideoJitter(pc,.03);
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-severe-receive-jitter"));
      const receiver=fakeVideoReceiver(pc.stats,99);
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver,streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      assert.equal(receiver.jitterBufferTarget,15);
      fireTimeouts(2_000);await settle();
      for(const time of [2_000,4_000]){
        nowMs=time;fireTimeouts(2_000);await settle();
      }
      assert.equal(receiver.jitterBufferTarget,30,"moderate network jitter selects the medium receive-buffer tier");
      setInboundVideoJitter(pc,.05);
      for(const time of [6_000,8_000]){
        nowMs=time;fireTimeouts(2_000);await settle();
        assert.equal(receiver.jitterBufferTarget,30,"partial severe-jitter evidence preserves the current buffer tier");
      }
      nowMs=10_000;fireTimeouts(2_000);await settle();
      assert.equal(receiver.jitterBufferTarget,50,"a fresh severe-jitter window applies the high receive-buffer hint");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller requests a keyframe when packets arrive without decode progress and freeze counters are absent",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const videoStats={id:"inbound-video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:1,packetsReceived:0,packetsLost:0,jitter:0};
    pc.stats.set("inbound-video",videoStats);
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-decode-stall"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:fakeVideoReceiver(pc.stats),streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:999,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      nowMs=2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived=1_000;videoStats.packetsReceived=5;
      fireTimeouts(2_000);await settle();
      nowMs=4_000;videoStats.timestamp=nowMs;
      fireTimeouts(2_000);await settle();
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),false,
        "an idle desktop with no incoming bytes does not cause a keyframe request");
      nowMs=6_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.packetsReceived+=20;
      fireTimeouts(2_000);await settle();
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),true,
        "incoming video traffic without decoded-frame progress requests a synchronization frame");
      assert.equal(input.sent.filter(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy").length,1,
        "a receiver-scoped packet stream with no decode progress lowers automatic quality in the first pressured stats window");
      nowMs=8_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.packetsReceived+=20;
      fireTimeouts(2_000);await settle();
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy"),true,
        "sustained decode stall also asks auto quality to reduce sender load");
      assert.equal(input.sent.filter(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy").length,1,
        "subsequent stalled windows do not repeat the automatic downgrade");
      controller.setPresentationVisible(false);
      input.sent.length=0;
      nowMs=10_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.packetsReceived+=20;
      fireTimeouts(2_000);await settle();
      nowMs=12_000;videoStats.timestamp=nowMs;videoStats.bytesReceived+=10_000;videoStats.packetsReceived+=20;
      fireTimeouts(2_000);await settle();
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),false,
        "a hidden receiver does not request keyframes for its intentionally reduced frame rate");
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy"),false,
        "hidden-view packet sampling does not trigger another automatic downgrade");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller does not treat unscoped peer statistics as a receiver decode stall",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const videoStats={id:"unscoped-video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:1,packetsReceived:0,packetsLost:0,jitter:0};
    pc.stats.set("unscoped-video",videoStats);
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-unscoped-stats"));
      const track={kind:"video",readyState:"live",muted:false};
      const receiver={getStats:async()=>{throw new Error("synthetic receiver stats unavailable");}};
      pc.ontrack?.({track,receiver,streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:999,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      nowMs=2_000;videoStats.timestamp=nowMs;videoStats.bytesReceived=10_000;videoStats.packetsReceived=20;
      fireTimeouts(2_000);await settle();
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),false,
        "a full peer stats fallback does not claim receiver-scoped decode starvation");
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy"),false,
        "unscoped counters cannot force an automatic sender downgrade");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("wide wheel input requires a matching host heartbeat and keeps legacy hosts usable",async()=>{
  await withBrowserGlobals(async()=>{
    const host=await startedHost(new FakePeerConnection({iceServers:[]}),new FakeSocket(),[]);
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session",host.token,new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-wheel-capability"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const sendWheel=(deltaX:number,deltaY:number)=>controller.sendInput({type:"mouse_wheel",sessionToken:host.token,ts:Date.now(),payload:{deltaX,deltaY}});
      const lastWheel=()=>input.sent.filter(message=>message.type==="mouse_wheel").at(-1)?.payload;
      const probe=input.sent.find(message=>message.type==="ping");
      assert.equal(typeof probe?.probeId,"number");

      const deliverPong=(value:Record<string,unknown>)=>input.onmessage?.({data:JSON.stringify(value)} as MessageEvent);
      deliverPong({type:"pong",sessionToken:"different-session",probeId:probe?.probeId,wheelInputVersion:1});
      deliverPong({type:"pong",sessionToken:host.token,probeId:999,wheelInputVersion:1});
      assert.equal(sendWheel(600,-700),true);
      assert.deepEqual(lastWheel(),{deltaX:120,deltaY:-120});

      host.input.onmessage?.({data:JSON.stringify(probe)} as MessageEvent);
      await settle();
      const confirmed=host.input.sent.find(message=>message.type==="pong"&&message.probeId===probe?.probeId);
      assert.equal(confirmed?.wheelInputVersion,1);
      deliverPong(confirmed!);
      assert.equal(sendWheel(600,-700),true);
      assert.deepEqual(lastWheel(),{deltaX:600,deltaY:-700});
      const wideWheel=input.sent.filter(message=>message.type==="mouse_wheel").at(-1);
      host.input.onmessage?.({data:JSON.stringify(wideWheel)} as MessageEvent);
      await settle();
      assert.equal(host.delivered.filter(command=>command==="send_input_event").length,1);
      assert.equal(sendWheel(Number.POSITIVE_INFINITY,0),false);
    }finally{controller.close();host.host.close();}
  });
});

test("controller slows pointer pacing after remote input limiting and restores when stable",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-input-rate-limit"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(1,1);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:1,qualityMode:"auto",qualityProfileApplied:true,ts:Date.now()})} as MessageEvent);
      await settle();
      const move=(dx:number)=>({type:"mouse_relative" as const,sessionToken:"controller-token",ts:Date.now(),payload:{dx,dy:1}});
      assert.equal(controller.sendInput(move(1)),true);
      nowMs=1;controller.sendInput(move(2));
      input.onmessage?.({data:JSON.stringify({type:"input_status",sessionId:"session",reason:"limited",rejected:1})} as MessageEvent);
      nowMs=12;fireTimeouts(11);assert.equal(pointer.sent.length,1,"rate-limit feedback delays the queued relative move to the 60Hz safety pace");
      nowMs=17;fireTimeouts(16);assert.equal(pointer.sent.length,2);
      nowMs=5_002;controller.sendInput(move(3));
      nowMs=5_003;controller.sendInput(move(4));
      nowMs=5_012;fireTimeouts(9);assert.equal(pointer.sent.length,3);
      nowMs=5_016;fireTimeouts(12);assert.equal(pointer.sent.length,4,"the default 80Hz relative pointer pace returns after five clean seconds");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller reliably reconciles the latest absolute pointer after lossy movement goes idle",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const token="unit-test-session-token";
    const controller=new ControllerPeer("session",token,new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-pointer-idle-reconciliation"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      const move=(x:number)=>({type:"mouse_move" as const,sessionToken:token,ts:Date.now(),payload:{x,y:1}});
      assert.equal(controller.sendInput(move(1)),true);
      nowMs=1;
      assert.equal(controller.sendInput(move(2)),true);
      nowMs=20;
      fireTimeouts(20);
      assert.deepEqual(pointer.sent.map(message=>message.payload),[{x:1,y:1},{x:2,y:1}]);
      assert.equal(input.sent.some(message=>message.type==="mouse_move"),false,"the correction waits until pointer movement settles");
      nowMs=120;
      fireTimeouts(POINTER_IDLE_RECONCILIATION_MS);
      const reconciled=input.sent.filter(message=>message.type==="mouse_move");
      assert.equal(reconciled.length,1);
      assert.deepEqual(reconciled[0]?.payload,{x:2,y:1},"only the latest absolute position is repeated reliably");
      assert.ok(Number(reconciled[0]?.sequence)>Number(pointer.sent.at(-1)?.sequence),"the reliable tail remains ordered after lossy pointer packets");

      nowMs=121;
      assert.equal(controller.sendInput(move(3)),true);
      assert.equal(controller.sendInput({type:"key_down",sessionToken:token,ts:Date.now(),payload:{key:"a",code:"KeyA"}}),true);
      nowMs=221;
      fireTimeouts(POINTER_IDLE_RECONCILIATION_MS);
      assert.equal(input.sent.filter(message=>message.type==="mouse_move").length,1,"a key edge cancels a stale pointer tail");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller retains the idle pointer correction until reliable input drains",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-pointer-tail-backpressure"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      const move={type:"mouse_move" as const,sessionToken:"controller-token",ts:Date.now(),payload:{x:9,y:4}};
      assert.equal(controller.sendInput(move),true);
      input.bufferedAmount=65*1024;
      nowMs=1;
      assert.equal(controller.sendInput({...move,payload:{x:10,y:4}}),true);
      nowMs=101;
      fireTimeouts(100);
      assert.equal(input.sent.filter(message=>message.type==="mouse_move").length,0,"the reliable tail waits instead of disappearing while control is congested");
      input.bufferedAmount=0;
      input.onbufferedamountlow?.();
      assert.deepEqual(input.sent.filter(message=>message.type==="mouse_move").map(message=>message.payload),[{x:10,y:4}]);
      assert.deepEqual(input.sent.at(-1)?.payload,{x:10,y:4});
      assert.equal(pointer.sent.length,2);
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller sends relative game motion through reliable input after pointer channel closes",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-game-pointer-fallback"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(1,1);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:1,qualityMode:"auto",qualityProfileApplied:true,ts:Date.now()})} as MessageEvent);
      await settle();
      pointer.readyState="closed";
      const move={type:"mouse_relative" as const,sessionToken:"controller-token",ts:Date.now(),payload:{dx:4,dy:-2}};
      assert.equal(controller.sendInput(move),true);
      assert.equal(pointer.sent.length,0,"closed pointer channel receives no relative motion");
      assert.deepEqual(input.sent.at(-1)?.payload,{dx:4,dy:-2});
      assert.equal(input.sent.at(-1)?.type,"mouse_relative");
      input.bufferedAmount=2_049;
      const delayed={...move,payload:{dx:5,dy:-3}};
      nowMs=20;
      assert.equal(controller.sendInput(delayed),true);
      assert.equal(input.sent.filter(message=>message.type==="mouse_relative").length,1,"reliable fallback obeys the pointer-sized low-water budget");
      input.bufferedAmount=1_000;
      nowMs=40;
      input.onbufferedamountlow?.();
      assert.equal(input.sent.filter(message=>message.type==="mouse_relative").length,2,"relative fallback resumes after the reliable channel drains");
      assert.deepEqual(input.sent.at(-1)?.payload,{dx:5,dy:-3});
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);
      else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller falls back to reliable input when the unordered pointer send throws",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const failures:string[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onFailure:reason=>failures.push(reason)}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-pointer-send-fallback"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(1,1);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:1,qualityMode:"auto",qualityProfileApplied:true,ts:Date.now()})} as MessageEvent);
      await settle();
      pointer.throwOnSend=true;
      const move={type:"mouse_relative" as const,sessionToken:"controller-token",ts:Date.now(),payload:{dx:7,dy:-4}};
      assert.equal(controller.sendInput(move),true);
      assert.equal(pointer.sent.length,0,"the throwing unordered channel does not retain the movement");
      assert.equal(pointer.readyState,"closed","the failed unordered channel is retired after fallback");
      assert.equal(input.sent.filter(message=>message.type==="mouse_relative").length,1,"the same live session delivers the move over ordered input");
      assert.deepEqual(input.sent.at(-1)?.payload,{dx:7,dy:-4});
      assert.deepEqual(failures,[]);
    }finally{controller.close();}
  });
});

test("controller bounds queued pointer data and flushes the latest position after backpressure clears", async () => {
  await withBrowserGlobals(async () => {
    const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
    let nowMs = 0;
    Object.defineProperty(performance, "now", { configurable: true, value: () => nowMs });
    const pc = new FakePeerConnection({ iceServers: [] });
    const controller = new ControllerPeer("session", "controller-token", new FakeSocket() as unknown as WebSocket, [], {}, {
      createPeerConnection: () => pc as unknown as RTCPeerConnection,
    });
    try {
      await controller.handleSignal(offer("session", "host-pointer-backpressure"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(1,1);
      const input = pc.channels.find(channel => channel.label === "input")!;
      const pointer = pc.channels.find(channel => channel.label === "pointer")!;
      const move = (x: number) => ({ type: "mouse_move" as const, sessionToken: "controller-token", ts: Date.now(), payload: { x, y: 1 } });

      assert.equal(controller.sendInput(move(1)), true);
      assert.equal(pointer.sent.length, 1);
      pointer.bufferedAmount = 2_049;
      nowMs = 12;
      assert.equal(controller.sendInput(move(2)), true);
      assert.equal(pointer.sent.length, 1, "a congested unreliable channel does not accumulate stale positions");
      const pointerQueue=(controller as unknown as {pointer:{scheduled?:unknown}}).pointer;
      assert.equal(pointerQueue.scheduled,undefined,"pointer-channel backpressure cancels retry polling until its low-water event");

      pointer.bufferedAmount = 1_000;
      pointer.onbufferedamountlow?.();
      assert.equal(pointer.sent.length, 2, "draining the pointer channel restores normal pacing and flushes the latest position");
      assert.deepEqual(pointer.sent.at(-1)?.payload, { x: 2, y: 1 });

      pointer.readyState = "closed";
      input.bufferedAmount = 2_049;
      nowMs = 34;
      assert.equal(controller.sendInput(move(3)), true);
      assert.equal(input.sent.filter(message => message.type === "mouse_move").length, 0, "the ordered fallback channel also queues motion while congested");
      assert.equal(pointerQueue.scheduled,undefined,"input fallback backpressure also pauses pointer retry polling");
      input.bufferedAmount = 1_000;
      input.onbufferedamountlow?.();
      assert.equal(input.sent.filter(message => message.type === "mouse_move").length, 1);
      assert.deepEqual(input.sent.find(message => message.type === "mouse_move")?.payload, { x: 3, y: 1 });

      pointer.readyState = "open";
      pointer.bufferedAmount = 2_049;
      nowMs = 50;
      assert.equal(controller.sendInput(move(4)), true);
      pointer.readyState = "closed";
      pointer.onclose?.();
      assert.equal(input.sent.filter(message => message.type === "mouse_move").length, 2, "closing a congested pointer channel clears its pacing state and retries through the reliable channel");
      assert.deepEqual(input.sent.filter(message => message.type === "mouse_move").at(-1)?.payload, { x: 4, y: 1 });

      input.bufferedAmount=2_049;
      nowMs=70;
      assert.equal(controller.sendInput(move(5)),true);
      const recoveryState=controller as unknown as {lastKeyFrameRequestAt?:number;pendingKeyFrameRequest?:{expiresAt:number}};
      recoveryState.lastKeyFrameRequestAt=nowMs;
      recoveryState.pendingKeyFrameRequest={expiresAt:nowMs+10_000};
      input.bufferedAmountLowThreshold=64*1024;
      input.bufferedAmount=20*1024;
      input.onbufferedamountlow?.();
      assert.equal(input.bufferedAmountLowThreshold,1_024,"a control-channel low-water event rearms pointer draining at the smaller threshold");
      assert.equal(input.sent.filter(message=>message.type==="mouse_move").length,2,"pointer pressure stays active until the fallback channel reaches the pointer budget");
      input.bufferedAmount=1_000;
      input.onbufferedamountlow?.();
      assert.equal(input.sent.filter(message=>message.type==="mouse_move").length,3);
      assert.deepEqual(input.sent.filter(message=>message.type==="mouse_move").at(-1)?.payload,{x:5,y:1});

      input.bufferedAmount=2_049;
      nowMs=90;
      assert.equal(controller.sendInput(move(6)),true);
      assert.equal(pointerQueue.scheduled,undefined);
      assert.equal((controller as unknown as {pointer:{paused:boolean}}).pointer.paused,true);
      await (controller as unknown as {onTransportSuspended:()=>Promise<void>}).onTransportSuspended();
      assert.equal((controller as unknown as {pointer:{paused:boolean}}).pointer.paused,false,"transport suspension discards stale motion and clears its old queue pause");
      assert.equal((controller as unknown as {relativePointer:{paused:boolean}}).relativePointer.paused,false);
    } finally {
      controller.close();
      if (performanceNow) Object.defineProperty(performance, "now", performanceNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });
});

test("queued pointer movement is discarded when a track mutes before final delivery",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-pointer-mute-race"));
      const track=emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      const move=(x:number)=>({type:"mouse_move" as const,sessionToken:"controller-token",ts:Date.now(),payload:{x,y:1}});
      assert.equal(controller.sendInput(move(1)),true);
      nowMs+=1;
      assert.equal(controller.sendInput(move(2)),true);
      assert.equal(pointer.sent.length,1,"the second motion is pending in the latest-pointer queue");
      (track as unknown as {muted:boolean}).muted=true;
      nowMs+=20;
      fireTimeouts(100);
      assert.equal(pointer.sent.length,1,"queued movement is discarded instead of crossing the mute race");
      assert.ok(input.sent.some(message=>message.type==="release_all"),"the mute flag synchronously releases held input");
      assert.equal(controller.sendInput({type:"key_down",sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}}),false);
      (track as unknown as {muted:boolean}).muted=false;
      assert.equal(controller.observePresentedVideoFrame(2,1),true,"a fresh frame after unmute restores the current stream");
      assert.equal(pointer.sent.length,1,"the old queued movement is not replayed after recovery");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);
      else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("game button edges send the pending relative delta over the ordered input channel first",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-game-pointer-order"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(1,1);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:1,qualityMode:"auto",qualityProfileApplied:true,ts:Date.now()})} as MessageEvent);
      await settle();
      const move=(dx:number)=>({type:"mouse_relative" as const,sessionToken:"controller-token",ts:Date.now(),payload:{dx,dy:1}});
      assert.equal(controller.sendInput(move(1)),true);
      nowMs=1;
      assert.equal(controller.sendInput(move(2)),true);
      assert.equal(pointer.sent.length,1);
      pointer.bufferedAmount=2_049;
      nowMs=12;
      assert.equal(controller.sendInput(move(3)),true);
      const queues=controller as unknown as {relativePointer:{scheduled?:unknown}};
      assert.equal(queues.relativePointer.scheduled,undefined,"relative pointer retries stop while the unordered channel is above its budget");
      nowMs=13;
      assert.equal(controller.sendInput({type:"mouse_down",sessionToken:"controller-token",ts:Date.now(),payload:{button:0,relative:true}}),true);

      const orderedPointerEvents=input.sent.filter(message=>message.type==="mouse_relative"||message.type==="mouse_down");
      assert.deepEqual(orderedPointerEvents.map(message=>message.type),["mouse_relative","mouse_down"]);
      assert.equal((orderedPointerEvents[0].payload as Record<string,number>).dx,5,"the paused latest relative sample is accumulated and flushed before the click over the reliable channel");
      assert.ok(Number(orderedPointerEvents[0].sequence)<Number(orderedPointerEvents[1].sequence));
      fireTimeouts(100);
      assert.equal(pointer.sent.length,1,"the queued delta is not replayed on the unordered channel after the click");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("a congested relative button edge drops stale motion instead of replaying it after the barrier",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-game-pointer-barrier-backpressure"));
      emitLiveVideoTrack(pc);
      controller.setPresentationStreamRevision(1);
      pc.emitState("connected");
      await settle();
      controller.observePresentedVideoFrame(1,1);
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const pointer=pc.channels.find(channel=>channel.label==="pointer")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:1,qualityMode:"auto",qualityProfileApplied:true,ts:Date.now()})} as MessageEvent);
      await settle();
      const move=(dx:number)=>({type:"mouse_relative" as const,sessionToken:"controller-token",ts:Date.now(),payload:{dx,dy:1}});
      assert.equal(controller.sendInput(move(1)),true);
      nowMs=1;
      assert.equal(controller.sendInput(move(2)),true);
      pointer.bufferedAmount=2_049;
      nowMs=12;
      assert.equal(controller.sendInput(move(3)),true);
      input.bufferedAmount=65_537;
      nowMs=13;
      assert.equal(controller.sendInput({type:"mouse_down",sessionToken:"controller-token",ts:Date.now(),payload:{button:0,relative:true}}),false);
      pointer.bufferedAmount=1_000;
      input.bufferedAmount=1_000;
      pointer.onbufferedamountlow?.();
      input.onbufferedamountlow?.();
      fireTimeouts(100);
      assert.equal(pointer.sent.filter(message=>message.type==="mouse_relative").length,1,"a failed button barrier does not replay stale relative motion");
      assert.equal(input.sent.filter(message=>message.type==="mouse_relative").length,0);
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);
      else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host accepts the ordered relative-motion barrier before a game click",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const {host,delivered,input,token}=await startedHost(pc,new FakeSocket(),[],undefined,undefined,true);
    try{
      input.onmessage?.({data:JSON.stringify({type:"mouse_relative",sessionToken:token,ts:Date.now(),sequence:1,payload:{dx:2,dy:-1}})} as MessageEvent);
      input.onmessage?.({data:JSON.stringify({type:"mouse_down",sessionToken:token,ts:Date.now(),sequence:2,payload:{button:0,relative:true}})} as MessageEvent);
      await settle();
      assert.deepEqual(delivered,["send_input_event","send_input_event"]);
    }finally{host.close();}
  });
});

test("controller omits preferred jitter-buffer telemetry when the WebView rejects the hint",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    Object.defineProperty(performance,"now",{configurable:true,value:()=>0});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    pc.stats.set("inbound-video",{id:"inbound-video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:0,packetsReceived:0,packetsLost:0,jitter:0,freezeCount:0});
    const samples:VideoTelemetry[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>{if(sample)samples.push(sample);}}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-unsupported-buffer-hint"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:fakeVideoReceiver(pc.stats),streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      fireTimeouts(2_000);await settle();
      assert.ok(samples.length>0,"connected receive stats are still available");
      assert.equal(samples.at(-1)?.jitterBufferTargetMs,undefined,"unsupported receiver hints remain unavailable rather than implying the preferred target took effect");
      const rejectedReceiver=Object.defineProperty(fakeVideoReceiver(pc.stats,99),"jitterBufferTarget",{configurable:true,get:()=>0,set:()=>{throw new Error("unsupported_hint");}}) as RTCRtpReceiver;
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:rejectedReceiver,streams:[]} as unknown as RTCTrackEvent);
      fireTimeouts(2_000);await settle();
      assert.equal(samples.at(-1)?.jitterBufferTargetMs,undefined,"a rejected receiver hint remains unavailable");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("automatic receive quality recovers from packet loss when freeze counters are absent",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const inbound={id:"inbound-video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:0,framesDropped:0,packetsReceived:0,packetsLost:0,jitter:0};
    pc.stats.set("inbound-video",inbound);
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const tick=async(time:number,loss=false)=>{
      nowMs=time;inbound.timestamp=time;inbound.bytesReceived+=10_000;inbound.framesDecoded+=30;inbound.packetsReceived+=40;if(loss)inbound.packetsLost+=4;
      fireTimeouts(2_000);await settle();
    };
    try{
      await controller.handleSignal(offer("session","host-auto-quality"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:fakeVideoReceiver(pc.stats),streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:999,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      await tick(2_000);
      await tick(4_000,true);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy"),false,"one loss window cannot force an automatic quality change");
      await tick(6_000,true);
      const economyRequest=input.sent.filter(message=>message.type==="quality_mode").at(-1)?.payload as {mode?:string;automatic?:boolean};
      assert.equal(economyRequest.mode,"economy","sustained receive pressure asks the host for a temporary economy profile");
      assert.equal(economyRequest.automatic,true,"the host can distinguish receiver adaptation from a user's manual setting");
      for(const time of [8_000,10_000,12_000,14_000,16_000])await tick(time);
      assert.equal(input.sent.filter(message=>message.type==="quality_mode").at(-1)?.payload && (input.sent.filter(message=>message.type==="quality_mode").at(-1)!.payload as {mode?:string}).mode,"economy","recovery requires six stable windows over ten seconds");
      await tick(18_000);
      const autoRequest=input.sent.filter(message=>message.type==="quality_mode").at(-1)?.payload as {mode?:string;automatic?:boolean};
      assert.equal(autoRequest.mode,"auto","stable receiver windows restore the user's automatic quality preference");
      assert.equal(autoRequest.automatic,true);

      assert.equal(controller.setQualityMode("sharp"),true);
      assert.equal((input.sent.at(-1)?.payload as {automatic?:boolean}).automatic,false,"manual user quality controls are not marked automatic");
      input.sent.length=0;
      for(const time of [20_000,22_000,24_000,26_000,28_000,30_000])await tick(time,true);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy"),false,"manual quality preferences are never replaced by receiver adaptation");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller retries an unconfirmed automatic quality mode and stops after its authenticated acknowledgement",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-auto-quality-retry"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;

      const pressured={fps:10,intervalP95Ms:120};
      controller.observePresentation(pressured);
      nowMs=3_000;
      controller.observePresentation(pressured);
      assert.equal(input.sent.filter(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy").length,1);

      nowMs=8_000;
      fireTimeouts(5_000);
      await settle();
      const economyRequests=input.sent.filter(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy");
      assert.equal(economyRequests.length,2,"an unacknowledged automatic change is retried after the bounded confirmation window");
      assert.equal((economyRequests.at(-1)?.payload as {automatic?:boolean}).automatic,true);

      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:2,qualityControlVersion:1,gameInputVersion:0,qualityMode:"economy",qualityModeAutomatic:true,qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      nowMs=15_000;
      controller.observePresentation(pressured);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"),false,"matching authenticated automatic status stops retries");

      input.sent.length=0;
      assert.equal(controller.setQualityMode("auto"),true);
      input.sent.length=0;
      nowMs=17_000;
      controller.observePresentation(pressured);
      nowMs=19_000;
      controller.observePresentation(pressured);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string;automatic?:boolean}).mode==="economy"&&(message.payload as {automatic?:boolean}).automatic===true),true);
      input.sent.length=0;
      assert.equal(controller.setQualityMode("sharp"),true);
      input.sent.length=0;
      nowMs=25_000;
      controller.observePresentation(pressured);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {automatic?:boolean}).automatic===true),false,"a newer manual mode cancels an unconfirmed automatic retry");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller sends automatic economy when WebView presentation stays pressured",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const summary={samples:35,presentedFrames:36,fps:30,intervalP50Ms:33.3,intervalP95Ms:35,intervalMaxMs:600};
    try{
      await controller.handleSignal(offer("session","host-presentation-pressure"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-"+"token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      controller.observePresentation(summary);
      nowMs=2_000;
      controller.observePresentation(summary);
      const economy=input.sent.at(-1)?.payload as {mode?:string;automatic?:boolean};
      assert.equal(economy.mode,"economy");
      assert.equal(economy.automatic,true);

      const healthy={...summary,intervalP95Ms:25,intervalMaxMs:80};
      for(const time of [4_000,6_000,8_000,10_000,12_000]){nowMs=time;controller.observePresentation(healthy);}
      nowMs=14_000;
      controller.observePresentation(healthy);
      const recovered=input.sent.at(-1)?.payload as {mode?:string;automatic?:boolean};
      assert.equal(recovered.mode,"auto");
      assert.equal(recovered.automatic,true);

      assert.equal(controller.setQualityMode("sharp"),true);
      input.sent.length=0;
      nowMs=16_000;
      controller.observePresentation(summary);
      nowMs=18_000;
      controller.observePresentation(summary);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"),false,"manual quality remains authoritative");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller recovers automatic quality at a fresh authenticated economy presentation target",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-economy-target-recovery"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const acknowledgeTarget=(targetFps:number,probeId?:number)=>{
        const ping=input.sent.filter(message=>message.type==="ping").at(-1)!;
        input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:probeId??ping.probeId,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps}})} as MessageEvent);
      };
      const requestedMode=()=>(input.sent.filter(message=>message.type==="quality_mode").at(-1)?.payload as {mode?:string;automatic?:boolean}|undefined);
      acknowledgeTarget(60);
      controller.observePresentation({fps:10,intervalP95Ms:120});
      nowMs=3_000;acknowledgeTarget(60);
      controller.observePresentation({fps:10,intervalP95Ms:120});
      assert.deepEqual(requestedMode(),{mode:"economy",automatic:true});
      const healthy={fps:15,intervalP95Ms:66.7,intervalP99Ms:80,intervalMaxMs:100};
      for(const time of [5_000,7_000,9_000,11_000,13_000]){
        nowMs=time;acknowledgeTarget(15);controller.observePresentation(healthy);
        assert.equal(requestedMode()?.mode,"economy","the intended 15 FPS cadence must remain stable for the full recovery window");
      }
      nowMs=15_000;acknowledgeTarget(15);controller.observePresentation(healthy);
      assert.deepEqual(requestedMode(),{mode:"auto",automatic:true},"fresh matched host targets allow the economy profile to return to auto");
      for(const time of [20_001,22_001]){
        nowMs=time;acknowledgeTarget(15,999);controller.observePresentation(healthy);
      }
      assert.deepEqual(requestedMode(),{mode:"economy",automatic:true},"unmatched pongs cannot refresh an expired target and relax presentation thresholds");
      controller.setQualityMode("sharp");
      input.sent.length=0;
      nowMs=24_001;controller.observePresentation({fps:1,intervalP95Ms:500});
      nowMs=26_001;controller.observePresentation({fps:1,intervalP95Ms:500});
      assert.equal(requestedMode(),undefined,"manual quality is not replaced by target-aware receiver adaptation");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("returning to the foreground immediately restores auto quality after a hidden economy session",async()=>{
  await withBrowserGlobals(async()=>{
    let nowMs=0;
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const pressured={samples:35,presentedFrames:36,fps:15,intervalP95Ms:80,intervalP99Ms:250,intervalMaxMs:600};
    try{
      await controller.handleSignal(offer("session","host-hidden-economy"));
      pc.emitState("connected");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true})} as MessageEvent);
      await settle();
      input.sent.length=0;
      controller.observePresentation(pressured);
      nowMs=2_000;controller.observePresentation(pressured);
      assert.equal((input.sent.at(-1)?.payload as {mode?:string}).mode,"economy");
      controller.setPresentationVisible(false);
      input.sent.length=0;
      controller.setPresentationVisible(true);
      const restored=input.sent.find(message=>message.type==="quality_mode")?.payload as {mode?:string;automatic?:boolean}|undefined;
      assert.equal(restored?.mode,"auto","foreground return clears the automatic hidden economy tier immediately");
      assert.equal(restored?.automatic,true,"foreground quality restoration remains an automatic policy action");
      input.sent.length=0;
      nowMs=4_000;controller.observePresentation(pressured);
      assert.equal(input.sent.some(message=>message.type==="quality_mode"&&(message.payload as {mode?:string}).mode==="economy"),false,
        "the first foreground pressure window cannot reuse a pre-hide streak");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller pauses receiver stats polling while hidden and resumes it in foreground",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=0;
    let receiverReads=0;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const videoStats={id:"video",type:"inbound-rtp",kind:"video",timestamp:0,bytesReceived:0,framesDecoded:0,packetsReceived:0,freezeCount:0};
    const stats=new Map<string,Record<string,unknown>>([["video",videoStats]]);
    const receiver={getStats:async()=>{receiverReads++;return stats as unknown as RTCStatsReport;}} as unknown as RTCRtpReceiver;
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-hidden-stats"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver,streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      controller.setPresentationVisible(false);
      fireTimeouts(2_000);await settle();
      assert.equal(receiverReads,0,"hiding the video cancels its pending periodic stats sample");
      videoStats.timestamp=10_000;videoStats.bytesReceived=20_000;videoStats.framesDecoded=120;videoStats.packetsReceived=180;videoStats.freezeCount=2;
      controller.setPresentationVisible(true);
      fireTimeouts(2_000);await settle();
      assert.equal(receiverReads,1,"foreground return restarts receiver-scoped stats sampling");
      assert.equal(input.sent.some(message=>message.type==="ping"&&message.requestKeyFrame===true),false,
        "hidden-interval freeze counters establish a fresh baseline instead of triggering foreground recovery");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("hiding presentation clears stale receiver telemetry until foreground sampling resumes",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const stats=new Map<string,Record<string,unknown>>([[
      "video",{id:"video",type:"inbound-rtp",kind:"video",timestamp:1_000,bytesReceived:10_000,framesDecoded:30,packetsReceived:40,freezeCount:0},
    ]]);
    const samples:Array<VideoTelemetry|null>=[];
    const latencies:Array<number|null>=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>samples.push(sample),onLatency:sample=>latencies.push(sample)},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-hidden-telemetry"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver:fakeVideoReceiver(stats),streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      fireTimeouts(2_000);await settle();
      assert.ok(samples.some(sample=>sample!==null),"foreground sampling produces telemetry before hiding");
      const latencyNotifications=latencies.length;
      controller.setPresentationVisible(false);
      assert.equal(samples.at(-1),null,"hidden presentation clears the last sample instead of retaining stale pressure");
      assert.equal(latencies.length,latencyNotifications+1,"hidden presentation invalidates the previous RTT sample");
      assert.equal(latencies.at(-1),null,"hidden presentation reports no stale RTT");
      const input=pc.channels.find(channel=>channel.label==="input")!;
      const hiddenProbe=input.sent.at(-1)?.probeId;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:hiddenProbe,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto"})} as MessageEvent);
      await settle();
      assert.equal(latencies.length,latencyNotifications+1,"a pong sent before focus returns cannot repopulate hidden RTT");
    }finally{controller.close();}
  });
});

test("an in-flight receiver stats reply is discarded when the view becomes hidden",async()=>{
  await withBrowserGlobals(async fireTimeouts=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    Object.defineProperty(performance,"now",{configurable:true,value:()=>1_000});
    Object.defineProperty(window,"setTimeout",{configurable:true,value:(callback:()=>void,delay=0)=>globalThis.setTimeout(callback,delay) as unknown as number});
    Object.defineProperty(window,"clearTimeout",{configurable:true,value:(id:number)=>globalThis.clearTimeout(id)});
    const pc=new FakePeerConnection({iceServers:[]});
    const stats=new Map<string,Record<string,unknown>>([["video",{id:"video",type:"inbound-rtp",kind:"video",timestamp:1_000,bytesReceived:10_000,framesDecoded:30,packetsReceived:40}]]);
    let finishPending:(value:RTCStatsReport)=>void=()=>undefined;
    let deferFirstRead=true;
    let reads=0;
    const receiver={getStats:async()=>{
      reads++;
      if(deferFirstRead){deferFirstRead=false;return await new Promise<RTCStatsReport>(resolve=>{finishPending=resolve;});}
      return stats as unknown as RTCStatsReport;
    }} as unknown as RTCRtpReceiver;
    const samples:VideoTelemetry[]=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onTelemetry:sample=>{if(sample)samples.push(sample);}},{createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-hidden-stats-race"));
      pc.ontrack?.({track:{kind:"video",readyState:"live",muted:false},receiver,streams:[]} as unknown as RTCTrackEvent);
      pc.emitState("connected");
      await settle();
      fireTimeouts(2_000);await settle();
      assert.equal(reads,1,"the first receiver-scoped stats request is in flight");
      controller.setPresentationVisible(false);
      finishPending(stats as unknown as RTCStatsReport);
      await settle();
      assert.equal(samples.length,0,"the hidden-period response is discarded by the visibility generation");
      controller.setPresentationVisible(true);
      fireTimeouts(2_000);await settle();
      assert.equal(reads,2,"a fresh foreground stats request is scheduled after the stale response is discarded");
      assert.equal(samples.length,1,"only the new foreground stats result reaches telemetry");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller includes only fresh presented FPS in authenticated keepalive feedback",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    let nowMs=1_000;
    Object.defineProperty(performance,"now",{configurable:true,value:()=>nowMs});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-presentation-fps"));
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:60}})} as MessageEvent);
      await settle();
      controller.observePresentation({samples:60,presentedFrames:61,fps:60.4,intervalP95Ms:16.7,intervalP99Ms:17,intervalMaxMs:20});
      assert.equal(input.sent.at(-1)?.presentationTargetFps,60,"a fresh presentation sample is sent immediately against the last confirmed sender target");
      const presentationPing=input.sent.at(-1)!;
      assert.equal(presentationPing.presentationIntervalP95Ms,16.7);
      assert.equal(presentationPing.presentationIntervalP99Ms,17);
      assert.equal(presentationPing.presentationIntervalMaxMs,20);
      (controller as unknown as {startLatencyProbe:()=>void}).startLatencyProbe();
      const freshPing=input.sent.at(-1)!;
      assert.equal(freshPing.type,"ping");
      assert.equal(freshPing.presentationFps,60.4);
      assert.equal(freshPing.presentationTargetFps,60);

      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:90}})} as MessageEvent);
      await settle();
      nowMs=1_100;
      controller.observePresentation({samples:60,presentedFrames:61,fps:61,intervalP95Ms:16.7,intervalP99Ms:17,intervalMaxMs:20});
      (controller as unknown as {startLatencyProbe:()=>void}).startLatencyProbe();
      assert.equal(input.sent.at(-1)?.presentationTargetFps,90,"feedback is retagged with the latest sender target after an encoding change");

      nowMs=7_000;
      (controller as unknown as {startLatencyProbe:()=>void}).startLatencyProbe();
      const stalePing=input.sent.at(-1)!;
      assert.equal(stalePing.type,"ping");
      assert.equal("presentationFps" in stalePing,false);
      nowMs=7_100;
      controller.setPresentationVisible(false);
      const hiddenPing=input.sent.at(-1)!;
      assert.equal(hiddenPing.presentationVisible,false,"the foreground transition is sent immediately rather than waiting for a throttled timer");
      assert.equal("presentationFps" in hiddenPing,false,"stale foreground FPS is not sent while hidden");
      const hiddenCount=input.sent.length;
      controller.observePresentation({samples:60,presentedFrames:61,fps:60,intervalP95Ms:16,intervalP99Ms:17,intervalMaxMs:18});
      assert.equal(input.sent.length,hiddenCount,"background callbacks cannot reopen sender pacing");
      controller.setPresentationVisible(true);
      const visiblePing=input.sent.at(-1)!;
      assert.equal(visiblePing.presentationVisible,true);
      assert.equal("presentationFps" in visiblePing,false,"foreground restore asks for fresh feedback");
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("controller omits invalid presentation tails instead of poisoning authenticated keepalives",async()=>{
  await withBrowserGlobals(async()=>{
    const performanceNow=Object.getOwnPropertyDescriptor(performance,"now");
    Object.defineProperty(performance,"now",{configurable:true,value:()=>2_000});
    const pc=new FakePeerConnection({iceServers:[]});
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{}, {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    try{
      await controller.handleSignal(offer("session","host-invalid-presentation-tail"));
      pc.emitState("connected");
      await settle();
      const input=pc.channels.find(channel=>channel.label==="input")!;
      input.sent.length=0;
      input.onmessage?.({data:JSON.stringify({type:"pong",sessionToken:"controller-token",probeId:1,qualityControlVersion:1,gameInputVersion:0,qualityMode:"auto",qualityProfileApplied:true,senderEncoding:{targetFps:60}})} as MessageEvent);
      await settle();
      controller.observePresentation({samples:60,presentedFrames:1,fps:60,intervalP95Ms:Number.NaN,intervalP99Ms:Number.POSITIVE_INFINITY,intervalMaxMs:-1});
      const ping=input.sent.at(-1)!;
      assert.equal(ping.type,"ping");
      assert.equal("presentationIntervalP95Ms" in ping,false);
      assert.equal("presentationIntervalP99Ms" in ping,false);
      assert.equal("presentationIntervalMaxMs" in ping,false);
    }finally{
      controller.close();
      if(performanceNow)Object.defineProperty(performance,"now",performanceNow);else Reflect.deleteProperty(performance,"now");
    }
  });
});

test("host display cutover waits for matching presentation, answer, and callback completion",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const socket=new FakeSocket();
    const lifecycle:string[]=[];
    const presented:Array<{cutoverId:number;epoch:number;streamId:string}>=[];
    const failures:string[]=[];
    let finishDisplayCallback:()=>void=()=>undefined;
    const displayCallback=new Promise<void>(resolve=>{finishDisplayCallback=()=>resolve();});
    const started=await startedHost(pc,socket,failures,undefined,undefined,false,undefined,async display=>{
      presented.push(display);
      lifecycle.push("display-presented-start");
      await displayCallback;
      lifecycle.push("display-presented-complete");
    });
    started.input.onSend=value=>{
      if(typeof value==="string"&&JSON.parse(value).type==="display_switch_resumed")lifecycle.push("display-switch-resumed");
    };
    let switchResolved=false;
    try{
      started.input.onmessage?.({data:JSON.stringify({type:"ping",sessionToken:started.token,ts:Date.now(),displaySwitchVersion:1})} as MessageEvent);
      await settle();
      assert.equal((started.host as unknown as {displaySwitchSupported:boolean}).displaySwitchSupported,true,
        "the authenticated peer ping negotiates display cutover support");
      const nextTrack={kind:"video" as const,readyState:"live" as const,contentHint:"",getSettings:()=>({width:1280,height:720,frameRate:60})} as unknown as MediaStreamTrack;
      const nextStream={id:"display-stream-new",getTracks:()=>[nextTrack],getVideoTracks:()=>[nextTrack]} as unknown as MediaStream;
      let switchFailure:unknown;
      const sharedDisplay={name:"DISPLAY2",width:2560,height:1440,isPrimary:false};
      const switching=started.host.switchDisplay(async()=>({stream:nextStream,displayEpoch:12,result:"new-display",sharedDisplay})).then(result=>{switchResolved=true;return result;},error=>{switchFailure=error;throw error;});
      void switching.catch(()=>undefined);
      await until(()=>switchFailure!==undefined||socket.sent.some(message=>message.type==="offer"&&
        (message.payload as {displaySwitch?:unknown}).displaySwitch!==undefined));
      assert.equal(switchFailure,undefined,`switchDisplay failed before its offer: ${String(switchFailure)}; failures=${failures.join(",")}`);
      const switchOffer=socket.sent.filter(message=>message.type==="offer"&&
        (message.payload as {displaySwitch?:unknown}).displaySwitch!==undefined).at(-1)!;
      const descriptor=(switchOffer.payload as {displaySwitch:{cutoverId:number;epoch:number;streamId:string}}).displaySwitch;
      assert.deepEqual(descriptor,{cutoverId:1,epoch:12,streamId:"display-stream-new"});
      assert.equal(started.input.sent.find(message=>message.type==="display_switch_pending")?.cutoverId,descriptor.cutoverId,
        "the old input path is suspended by the matching pending control");
      assert.equal((started.host as unknown as {transportReady:boolean}).transportReady,false,
        "the host transport remains suspended before the cutover answer");
      assert.equal(pc.stoppedTransceivers,1,"the previous display transceiver is stopped before the new path is negotiated");

      const acknowledgement={type:"display_presented",sessionToken:started.token,cutoverId:descriptor.cutoverId,
        epoch:descriptor.epoch,streamId:descriptor.streamId};
      for(const stale of [
        {...acknowledgement,cutoverId:descriptor.cutoverId-1},
        {...acknowledgement,epoch:descriptor.epoch-1},
      ]){
        started.input.onmessage?.({data:JSON.stringify(stale)} as MessageEvent);
        await settle();
      }
      assert.equal(presented.length,0,"stale cutover and epoch acknowledgements are ignored");
      assert.equal(started.input.sent.some(message=>message.type==="display_switch_resumed"),false);
      assert.equal(switchResolved,false);

      started.input.onmessage?.({data:JSON.stringify(acknowledgement)} as MessageEvent);
      await settle();
      assert.equal(presented.length,0,"presentation acknowledgement alone cannot complete before the answer");
      assert.equal(switchResolved,false);

      await started.host.handleSignal({type:"answer",sessionId:"session",ts:Date.now(),
        payload:{type:"answer",sdp:"v=0\r\na=ice-ufrag:controller-display-cutover\r\n"}});
      pc.emitState("connected");
      await until(()=>presented.length===1);
      assert.deepEqual(presented[0],descriptor);
      assert.deepEqual(lifecycle,["display-presented-start"],
        "the resumed control and switch promise wait for onDisplayPresented");
      assert.equal(started.input.sent.some(message=>message.type==="display_switch_resumed"),false);
      assert.equal(switchResolved,false);

      finishDisplayCallback();
      assert.equal(await switching,"new-display");
      assert.deepEqual(lifecycle,["display-presented-start","display-presented-complete","display-switch-resumed"]);
      assert.equal(switchResolved,true);
      const resumed=started.input.sent.find(message=>message.type==="display_switch_resumed");
      assert.equal(resumed?.cutoverId,descriptor.cutoverId);
      assert.equal(resumed?.epoch,descriptor.epoch);
      assert.equal(resumed?.streamId,descriptor.streamId);
      assert.deepEqual(resumed?.sharedDisplay,sharedDisplay,"the controller receives only a sanitized display label after the new frame handshake");
    }finally{
      finishDisplayCallback();
      started.host.close();
    }
  });
});

test("controller blocks input through display cutover until the matching resumed message",async()=>{
  await withBrowserGlobals(async()=>{
    const pc=new FakePeerConnection({iceServers:[]});
    const sharedDisplays:Array<{name:string;width:number;height:number;isPrimary:boolean}>=[];
    const controller=new ControllerPeer("session","controller-token",new FakeSocket() as unknown as WebSocket,[],{onSharedDisplay:display=>sharedDisplays.push(display)},
      {createPeerConnection:()=>pc as unknown as RTCPeerConnection});
    const inputEvent={type:"key_down" as const,sessionToken:"controller-token",ts:Date.now(),payload:{key:"a",code:"KeyA"}};
    try{
      await controller.handleSignal(offer("session","host-display-initial"));
      const input=pc.channels.find(channel=>channel.label==="input")!;
      pc.emitState("connected");
      const oldTrack={kind:"video" as const,readyState:"live" as const,muted:false} as MediaStreamTrack;
      pc.ontrack?.({track:oldTrack,receiver:fakeVideoReceiver(),streams:[{id:"display-stream-old"} as MediaStream]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(1);
      assert.equal(controller.observePresentedVideoFrame(1,1),true);
      assert.equal(controller.sendInput(inputEvent),true,"the established, presented display accepts baseline input");
      input.sent.length=0;

      const descriptor={cutoverId:4,epoch:12,streamId:"display-stream-new"};
      input.onmessage?.({data:JSON.stringify({type:"display_switch_pending",sessionToken:"controller-token",cutoverId:descriptor.cutoverId})} as MessageEvent);
      assert.equal(controller.sendInput(inputEvent),false,"input is blocked as soon as display cutover becomes pending");
      await controller.handleSignal({type:"offer",sessionId:"session",ts:Date.now(),
        payload:{type:"offer",sdp:"v=0\r\na=ice-ufrag:host-display-cutover\r\n",displaySwitch:descriptor}});
      pc.emitState("connected");

      let staleTrackStopped=0;
      const staleTrack={kind:"video" as const,readyState:"live" as const,muted:false,stop:()=>{staleTrackStopped++;}} as unknown as MediaStreamTrack;
      pc.ontrack?.({track:staleTrack,receiver:fakeVideoReceiver(),streams:[{id:"display-stream-old"} as MediaStream]} as unknown as RTCTrackEvent);
      assert.equal(staleTrackStopped,1,"a track from the previous display is stopped instead of leaking during cutover");

      const nextTrack={kind:"video" as const,readyState:"live" as const,muted:false,stop:()=>undefined} as unknown as MediaStreamTrack;
      pc.ontrack?.({track:nextTrack,receiver:fakeVideoReceiver(),streams:[{id:descriptor.streamId} as MediaStream]} as unknown as RTCTrackEvent);
      controller.setPresentationStreamRevision(2);
      assert.equal(controller.observePresentedVideoFrame(1,2),true);
      assert.deepEqual(input.sent.find(message=>message.type==="display_presented"),{
        type:"display_presented",sessionToken:"controller-token",...descriptor,
      },"the matching stream's first presented frame acknowledges the cutover");
      assert.equal(controller.sendInput(inputEvent),false,"the acknowledgement does not unblock input before host resume");
      assert.equal(input.sent.some(message=>message.type==="key_down"),false);

      const sharedDisplay={name:"DISPLAY2",width:2560,height:1440,isPrimary:false};
      input.onmessage?.({data:JSON.stringify({type:"display_switch_resumed",sessionToken:"controller-token",...descriptor,sharedDisplay})} as MessageEvent);
      assert.deepEqual(sharedDisplays,[sharedDisplay],"a matching authenticated post-frame resume exposes the current shared display");
      assert.equal(controller.sendInput(inputEvent),true,"matching host resume reopens input");
      const delivered=input.sent.find(message=>message.type==="key_down")!;
      assert.equal((delivered.payload as {displayEpoch?:number}).displayEpoch,descriptor.epoch,
        "input after cutover carries the newly presented display epoch");
    }finally{controller.close();}
  });
});
