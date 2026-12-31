import { InputEventGate, LEGACY_WHEEL_DELTA_LIMIT, MAX_WHEEL_DELTA } from "./inputEvents.ts";
import { CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS, MAX_CLIPBOARD_TRANSFER_MESSAGE_BYTES, MAX_CLIPBOARD_TRANSFER_REQUEST_ID, validClipboardTransferText } from "./clipboardTransfer.ts";
import type { ClipboardTextDecision, ClipboardTextRequester } from "./clipboardTransfer.ts";
import { ManualFileTransfer } from "./manualFileTransfer.ts";
import type { ManualFileOffer, ManualFileProgress, ManualFileRole, ManualReceivedFile } from "./manualFileTransfer.ts";
import type { RemoteInputEvent } from "./inputEvents.ts";
import type { IceServer } from "./signaling.ts";
import { AdaptiveBitrateCeiling, AdaptiveVideoPolicy, connectionRouteDetails, connectionSample } from "./connectionQuality.ts";
import type { VideoPreference, VideoQuality } from "./connectionQuality.ts";
import { DEFAULT_CAPTURE_FPS, MAX_CAPTURE_FPS } from "./framePacing.ts";
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, NEGOTIATION_TIMEOUT_MS, POINTER_IDLE_RECONCILIATION_MS, POINTER_INTERVAL_MS, RELATIVE_POINTER_INTERVAL_MS, HeartbeatTracker, LatestPointer, PointerPacingBackoff } from "./transportTiming.ts";
import { VideoStatsSampler } from "./videoTelemetry.ts";
import type { VideoTelemetry } from "./videoTelemetry.ts";
import type { VideoPresentationSummary } from "./videoPresentation.ts";
import { compatibleQualityMode, isQualityMode, sessionEncoding } from "./qualityMode.ts";
import type { QualityMode } from "./qualityMode.ts";

type PriorityDataChannelInit = RTCDataChannelInit & { priority?: "very-low" | "low" | "medium" | "high" };
type KeyFrameSetParameterOptions = { encodingOptions: Array<{ keyFrame: boolean }> };
import { clampGameDelta, validGameDelta } from "./gameInput.ts";
import { ReceiveBufferPolicy, ReceiveQualityPolicy } from "./receiveBuffer.ts";
import { parseCaptureTiming } from "./captureTiming.ts";
import type { CaptureTimingSummary } from "./captureTiming.ts";
import { PeerRecoveryWindow } from "./peerRecovery.ts";
import { applyH264VideoCodecPreference } from "./videoCodecPreference.ts";
import { capVideoQuality, EncoderEfficiencyPolicy } from "./encoderEfficiency.ts";
import { EncoderFramePacingPolicy } from "./encoderFramePacing.ts";
import { rampVideoBitrateIncrease } from "./adaptiveBitrateRamp.ts";
import { REMOTE_PRESENTATION_RATE_MAX_AGE_MS, RemotePresentationRatePolicy } from "./remotePresentationRate.ts";
import { RemoteJitterBitratePolicy } from "./remoteJitterPacing.ts";
import { RemotePacketLossBitratePolicy } from "./remotePacketLossPacing.ts";
import { activeBitratePressure, parseAdaptiveBitratePressure } from "./adaptiveBitratePressure.ts";
import type { AdaptiveBitratePressure, BitrateCeilings } from "./adaptiveBitratePressure.ts";
import { normalizeSharedDisplaySummary } from "./sharedDisplaySummary.ts";
import type { SharedDisplaySummary } from "./sharedDisplaySummary.ts";
import { normalizeSharedDisplayDimensions } from "./sharedDisplayDimensions.ts";
import type { SharedDisplayDimensions } from "./sharedDisplayDimensions.ts";
import { sharedDisplayDropBudgetScale, sharedDisplayEncoding, sharedDisplayEncodingWeight } from "./sharedDisplayEncoding.ts";
import { MAX_SHARED_DISPLAY_STREAMS } from "./sharedDisplayLimits.ts";
import { readStatsWithTimeout } from "./statsReadGate.ts";

const AUTOMATIC_QUALITY_ACK_TIMEOUT_MS=5_000;
const STATS_READ_TIMEOUT_MS=1_000;
const MAX_SHARED_DISPLAY_ADD_ATTEMPTS=16;
const WIDE_WHEEL_INPUT_VERSION=1;

function gameMouse(message: {type?: unknown; payload?: unknown}): boolean {
  return message.type === "mouse_relative" || ((message.type === "mouse_down" || message.type === "mouse_up") &&
    (message.payload as Record<string, unknown> | undefined)?.relative === true);
}

export type VoiceSource = "microphone" | "display" | "system";

function parseVoiceSource(value: unknown): VoiceSource | null | undefined {
  if (value === "microphone" || value === "display" || value === "system") return value;
  if (value === "none") return null;
  return undefined;
}

function parseVoiceMuted(value: unknown): boolean | undefined {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : undefined;
}

function validDisplaySlotId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && !/[\u0000-\u001f\u007f]/u.test(value);
}

type SharedDisplayPresentationSample={slotId:string;displayEpoch?:number;sequence:number;fps:number;visible?:boolean;droppedFramePercent?:number};
function validSignalTransportId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32 && /^[a-z0-9][a-z0-9-]*$/.test(value);
}
function parseSharedDisplayPresentation(value:unknown):SharedDisplayPresentationSample[]|undefined {
  if(!Array.isArray(value)||value.length>MAX_SHARED_DISPLAY_STREAMS)return;
  const samples:SharedDisplayPresentationSample[]=[];
  const seen=new Set<string>();
  for(const item of value){
    if(!item||typeof item!=="object"||Array.isArray(item))return;
    const sample=item as Record<string,unknown>;
    if(!validDisplaySlotId(sample.slotId)||seen.has(sample.slotId)||!Number.isSafeInteger(sample.sequence)||
      (sample.sequence as number)<1||typeof sample.fps!=="number"||!Number.isFinite(sample.fps)||sample.fps<0||sample.fps>120||
      sample.displayEpoch!==undefined&&(!Number.isSafeInteger(sample.displayEpoch)||(sample.displayEpoch as number)<1||(sample.displayEpoch as number)>0xffff_ffff)||
      sample.visible!==undefined&&typeof sample.visible!=="boolean"||
      sample.droppedFramePercent!==undefined&&(typeof sample.droppedFramePercent!=="number"||!Number.isFinite(sample.droppedFramePercent)||sample.droppedFramePercent<0||sample.droppedFramePercent>100))return;
    seen.add(sample.slotId);
    samples.push({slotId:sample.slotId,sequence:sample.sequence as number,fps:sample.fps,
      ...(sample.displayEpoch!==undefined?{displayEpoch:sample.displayEpoch as number}:{}),
      ...(typeof sample.visible==="boolean"?{visible:sample.visible}:{}),
      ...(typeof sample.droppedFramePercent==="number"?{droppedFramePercent:sample.droppedFramePercent}:{})});
  }
  return samples;
}

type SharedDisplayFrameRateStatus={slotId:string;displayEpoch:number;maxFramerate:number;maxBitrateKbps?:number};
function parseSharedDisplayFrameRateStatuses(value:unknown):SharedDisplayFrameRateStatus[]|undefined {
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>MAX_SHARED_DISPLAY_STREAMS)return;
  const statuses:SharedDisplayFrameRateStatus[]=[];
  const seen=new Set<string>();
  for(const item of value){
    if(!item||typeof item!=="object"||Array.isArray(item))continue;
    const status=item as Record<string,unknown>;
    if(!validDisplaySlotId(status.slotId)||seen.has(status.slotId)||!Number.isSafeInteger(status.displayEpoch)||
      (status.displayEpoch as number)<1||(status.displayEpoch as number)>0xffff_ffff||
      typeof status.maxFramerate!=="number"||!Number.isFinite(status.maxFramerate)||status.maxFramerate<1||status.maxFramerate>MAX_CAPTURE_FPS||
      status.maxBitrateKbps!==undefined&&(typeof status.maxBitrateKbps!=="number"||!Number.isFinite(status.maxBitrateKbps)||status.maxBitrateKbps<1||status.maxBitrateKbps>2_000))continue;
    seen.add(status.slotId);
    statuses.push({slotId:status.slotId,displayEpoch:status.displayEpoch as number,maxFramerate:status.maxFramerate,
      ...(status.maxBitrateKbps!==undefined?{maxBitrateKbps:status.maxBitrateKbps}:{})});
  }
  return statuses;
}

export type SignalType = "offer" | "answer" | "ice" | "ping" | "pong" | "disconnect" | "rejected" | "expired" | "ready" | "peer_ready" | "peer_suspended" | "peer_resumed";
export interface SignalMessage {
  type: SignalType;
  sessionId: string;
  sessionToken?: string;
  ts: number;
  transportId?: string;
  resumed?: boolean;
  peerConnected?: boolean;
  payload?: unknown;
}
export interface RemoteDisplayStream {
  slotId: string;
  displayEpoch: number;
  stream: MediaStream;
  displayDimensions?: SharedDisplayDimensions;
  hostMaxFramerate?: number;
  hostMaxBitrateKbps?: number;
}
export interface PeerCallbacks {
  onRemoteStream?: (stream: MediaStream) => void;
  onRemoteDisplayStreams?: (displays: readonly RemoteDisplayStream[]) => void;
  onRemoteAudioTrack?: (track: MediaStreamTrack) => void;
  onRemoteAudioSource?: (source: VoiceSource | null) => void;
  onRemoteAudioMuted?: (muted: boolean) => void;
  onConnectionStatus?: (status: string) => void;
  onRelayStatus?: (status: "P2P" | "TURN Relay" | "Unknown") => void;
  onLatency?: (ms: number | null) => void;
  onQuality?: (quality: VideoQuality | "Browser managed") => void;
  onCaptureFrameRate?: (fps: number) => void;
  onTelemetry?: (sample: VideoTelemetry | null) => void;
  onTextSupport?: (supported: boolean) => void;
  onClipboardText?: (text: string, requestId: number) => void;
  onClipboardTextSupport?: (supported: boolean) => void;
  onClipboardTextStatus?: (status: { requestId: number; requester: ClipboardTextRequester; delivered: boolean; decision?: ClipboardTextDecision }) => void;
  onFileTransferSupport?: (supported: boolean) => void;
  onFileOffer?: (offer: ManualFileOffer) => void;
  onFileTransferProgress?: (progress: ManualFileProgress) => void;
  onFileReceived?: (file: ManualReceivedFile) => boolean | void;
  onFileResendRequest?: (offer: ManualFileOffer) => void;
  onGameSupport?: (supported: boolean) => void;
  onDisplaySwitchSupport?: (supported: boolean) => void;
  onDisplaySwitchStatus?: (status: "switching" | "resumed" | "cancelled") => void;
  onSharedDisplayCaptureFrameRate?: (slotId: string, fps: number) => void;
  onSharedDisplay?: (display: SharedDisplaySummary) => void;
  onDisplayPresented?: (display: { cutoverId: number; epoch: number; streamId: string }) => Promise<void> | void;
  onInputStatus?: (status: { reason: "limited" | "rejected" | "paused"; rejected: number; hostPaused?: boolean }) => void;
  onQualityControl?: (status: { supported: boolean; mode: QualityMode; applied?: boolean; automatic?: boolean }) => void;
  onFailure?: (reason: string) => void;
}
export interface PeerOptions {
  preference?: VideoPreference;
  qualityMode?: QualityMode;
  gameInput?: boolean;
  inputSessionToken?: string;
  // Refresh only at negotiation time, after any potentially long approval wait.
  loadIceServers?: () => Promise<IceServer[]>;
  createPeerConnection?: (configuration: RTCConfiguration) => RTCPeerConnection;
}
type DisplaySwitchPresentation = { cutoverId: number; epoch: number; streamId: string };
type PendingDisplaySwitch = DisplaySwitchPresentation & {
  sharedDisplay?: SharedDisplaySummary;
  answerApplied: boolean;
  presentationReceived: boolean;
  completing: boolean;
  timeout?: number;
  resolve(): void;
  reject(error: Error): void;
};
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_CLIPBOARD_PENDING_REQUESTS = 16;
const MAX_INPUT_BUFFER = 64 * 1024;
const MIN_VIDEO_SENDER_BITRATE = 64_000;
const KEYFRAME_REQUEST_COOLDOWN_MS = 5_000;
const KEYFRAME_REQUEST_PENDING_TIMEOUT_MS = 5_000;
const MAX_POINTER_BUFFER = 2 * 1024;
const MAX_DISPLAY_SWITCHES_PER_SESSION = 16;
const utf8 = new TextEncoder();

function safePresentationInterval(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 60_000 ? value : undefined;
}

function parseMessage(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== "string" || data.length > MAX_CLIPBOARD_TRANSFER_MESSAGE_BYTES) return;
  const messageBytes = utf8.encode(data).byteLength;
  if (messageBytes > MAX_CLIPBOARD_TRANSFER_MESSAGE_BYTES) return;
  try {
    const value = JSON.parse(data);
    if (value && typeof value === "object" && !Array.isArray(value) &&
        (messageBytes <= MAX_MESSAGE_BYTES || value.type === "clipboard_text")) return value as Record<string, unknown>;
  } catch { /* Invalid peer input is ignored. */ }
}

interface SenderEncodingSummary {
  targetFps?: number;
  targetBitrateKbps?: number;
  appliedBitrateKbps?: number;
  encoderTargetKbps?: number;
  encoderTargetRatioPercent?: number;
  adaptiveBitratePressure?: AdaptiveBitratePressure;
  sendQueueMs?: number;
  receiveJitterBufferMs?: number;
  receiveFreezeDelta?: number;
  receiveDroppedFramePercent?: number;
}

interface RemoteReceiveFeedback {
  jitterBufferMs?: number;
  freezeDelta?: number;
  droppedFramePercent?: number;
}

interface FreshRemoteReceiveFeedback extends RemoteReceiveFeedback {
  observedAt: number;
}

function normalizeRemoteReceiveFeedback(jitterBufferMs: unknown, freezeDelta: unknown, droppedFramePercent: unknown): RemoteReceiveFeedback | undefined {
  const bounded=(value:unknown,maximum:number)=>typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<=maximum?value:undefined;
  const normalizedFreeze=typeof freezeDelta==="number"&&Number.isSafeInteger(freezeDelta)&&freezeDelta>=0&&freezeDelta<=1_000?freezeDelta:undefined;
  const feedback:RemoteReceiveFeedback={
    jitterBufferMs:bounded(jitterBufferMs,60_000),
    freezeDelta:normalizedFreeze,
    droppedFramePercent:bounded(droppedFramePercent,100),
  };
  return Object.values(feedback).some(value=>value!==undefined)?feedback:undefined;
}

function parseRemoteReceiveFeedback(value: unknown): RemoteReceiveFeedback | undefined {
  if (!value || typeof value!=="object" || Array.isArray(value)) return undefined;
  const sample=value as Record<string,unknown>;
  return normalizeRemoteReceiveFeedback(sample.receiveJitterBufferMs,sample.receiveFreezeDelta,sample.receiveDroppedFramePercent);
}

function parseSenderEncodingSummary(value: unknown): SenderEncodingSummary | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const sample=value as Record<string,unknown>;
  const bounded=(value:unknown,maximum:number)=>typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<=maximum?value:undefined;
  const summary:SenderEncodingSummary={
    targetFps:bounded(sample.targetFps,MAX_CAPTURE_FPS),
    targetBitrateKbps:bounded(sample.targetBitrateKbps,100_000),
    appliedBitrateKbps:bounded(sample.appliedBitrateKbps,100_000),
    encoderTargetKbps:bounded(sample.encoderTargetKbps,100_000),
    encoderTargetRatioPercent:bounded(sample.encoderTargetRatioPercent,1_000),
    adaptiveBitratePressure:parseAdaptiveBitratePressure(sample.adaptiveBitratePressure),
    sendQueueMs:bounded(sample.sendQueueMs,60_000),
    receiveJitterBufferMs:bounded(sample.receiveJitterBufferMs,60_000),
    receiveFreezeDelta:typeof sample.receiveFreezeDelta==="number"&&Number.isSafeInteger(sample.receiveFreezeDelta)&&sample.receiveFreezeDelta>=0&&sample.receiveFreezeDelta<=1_000?sample.receiveFreezeDelta:undefined,
    receiveDroppedFramePercent:bounded(sample.receiveDroppedFramePercent,100),
  };
  return Object.values(summary).some(value=>value!==undefined)?summary:undefined;
}

class RemoteIceQueue {
  private static readonly MAX_PENDING_CANDIDATES = 128;
  private static readonly MAX_ACCEPTED_KEYS=256;
  private static readonly MAX_TRANSIENT_RETRIES=2;
  private static readonly TRANSIENT_RETRY_DELAY_MS=10;
  private pending: RTCIceCandidateInit[] = [];
  private pendingKeys = new Set<string>();
  private inFlightKeys = new Set<string>();
  private acceptedKeys = new Set<string>();
  private acceptedKeyOrder: string[] = [];
  private transientRetries = new Map<string,number>();
  private remoteUfrags = new Set<string>();
  private remoteDescriptionSet = false;
  private requireUfrag = false;

  hasNewIceUfrags(sdp?: string | null) {
    const next = localIceUfrags(sdp);
    if (next.size === 0 || this.remoteUfrags.size === 0) return next.size > 0;
    for (const ufrag of next) if (!this.remoteUfrags.has(ufrag)) return true;
    return false;
  }

  private matchesCurrentDescription(candidate: RTCIceCandidateInit) {
    const ufrag=candidateUfrag(candidate);
    if(this.requireUfrag&&!ufrag)return false;
    return !ufrag || this.remoteUfrags.size === 0 || this.remoteUfrags.has(ufrag);
  }

  private candidateKey(candidate: RTCIceCandidateInit): string {
    return JSON.stringify([candidate.candidate ?? "", candidate.sdpMid ?? null, candidate.sdpMLineIndex ?? null, candidateUfrag(candidate) ?? null]);
  }

  private rememberAcceptedKey(key:string):void {
    if(this.acceptedKeys.has(key))return;
    this.acceptedKeys.add(key);
    this.acceptedKeyOrder.push(key);
    while(this.acceptedKeyOrder.length>RemoteIceQueue.MAX_ACCEPTED_KEYS){
      const expired=this.acceptedKeyOrder.shift();
      if(expired!==undefined)this.acceptedKeys.delete(expired);
    }
  }

  private isTransientCandidateError(error:unknown):boolean {
    return !!error&&typeof error === "object"&&"name" in error&&error.name === "InvalidStateError";
  }

  private async addCandidateAttempt(pc:RTCPeerConnection,candidate:RTCIceCandidateInit,key:string):Promise<boolean> {
    try {
      await pc.addIceCandidate(candidate);
      this.transientRetries.delete(key);
      this.rememberAcceptedKey(key);
      return true;
    } catch(error) {
      const retries=this.transientRetries.get(key)??0;
      if(!this.isTransientCandidateError(error)||retries>=RemoteIceQueue.MAX_TRANSIENT_RETRIES) {
        this.transientRetries.delete(key);
        return false;
      }
      this.transientRetries.set(key,retries+1);
      await new Promise<void>(resolve=>setTimeout(resolve,RemoteIceQueue.TRANSIENT_RETRY_DELAY_MS*(retries+1)));
      if(!this.remoteDescriptionSet||!this.matchesCurrentDescription(candidate)) {
        this.transientRetries.delete(key);
        return false;
      }
      return this.addCandidateAttempt(pc,candidate,key);
    }
  }

  private async addCandidate(pc:RTCPeerConnection,candidate:RTCIceCandidateInit,key:string):Promise<boolean> {
    if(this.inFlightKeys.has(key))return false;
    this.inFlightKeys.add(key);
    try{return await this.addCandidateAttempt(pc,candidate,key);}
    finally{this.inFlightKeys.delete(key);}
  }

  async accept(pc: RTCPeerConnection | undefined, candidate: RTCIceCandidateInit) {
    if (!this.matchesCurrentDescription(candidate)) return;
    const key=this.candidateKey(candidate);
    if(this.pendingKeys.has(key)||this.acceptedKeys.has(key))return;
    if (!pc || !this.remoteDescriptionSet) {
      if (this.pending.length >= RemoteIceQueue.MAX_PENDING_CANDIDATES) {
        const expired = this.pending.shift();
        if (expired !== undefined) this.pendingKeys.delete(this.candidateKey(expired));
      }
      this.pending.push(candidate);
      this.pendingKeys.add(key);
    } else {
      await this.addCandidate(pc,candidate,key);
    }
  }

  beginRemoteDescription(restart = false) {
    if(restart){this.pending = [];this.pendingKeys.clear();this.acceptedKeys.clear();}
    this.remoteUfrags.clear();
    this.remoteDescriptionSet = false;
    this.requireUfrag = restart;
    this.transientRetries.clear();
  }

  setRemoteDescription(sdp?: string | null) {
    this.remoteUfrags = localIceUfrags(sdp);
    this.remoteDescriptionSet = true;
    const retained: RTCIceCandidateInit[]=[];
    const retainedKeys=new Set<string>();
    for(const candidate of this.pending){
      if(this.matchesCurrentDescription(candidate)){retained.push(candidate);retainedKeys.add(this.candidateKey(candidate));}
    }
    this.pending=retained;
    this.pendingKeys=retainedKeys;
    for(const key of this.transientRetries.keys()) if(!retainedKeys.has(key)) this.transientRetries.delete(key);
  }

  async flush(pc: RTCPeerConnection) {
    const candidates=this.pending;this.pending=[];
    this.pendingKeys.clear();
    for (const candidate of candidates) if (this.matchesCurrentDescription(candidate)){
      await this.addCandidate(pc,candidate,this.candidateKey(candidate));
    }
  }
  clear() { this.pending=[];this.pendingKeys.clear();this.inFlightKeys.clear();this.acceptedKeys.clear();this.acceptedKeyOrder=[];this.transientRetries.clear();this.remoteUfrags.clear();this.remoteDescriptionSet=false;this.requireUfrag=false; }
}

function candidateUfrag(candidate: RTCIceCandidateInit): string | undefined {
  if(candidate.usernameFragment)return candidate.usernameFragment;
  return candidate.candidate?.match(/(?:^|\s)ufrag\s+([^\s]+)/)?.[1];
}

function validIceCandidate(value: unknown): value is RTCIceCandidateInit {
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const candidate=value as Record<string,unknown>;
  const sdpMLineIndex=candidate.sdpMLineIndex;
  if(candidate.candidate!==undefined&&typeof candidate.candidate!=="string")return false;
  if(candidate.sdpMid!==undefined&&candidate.sdpMid!==null&&typeof candidate.sdpMid!=="string")return false;
  if(sdpMLineIndex!==undefined&&sdpMLineIndex!==null&&(typeof sdpMLineIndex!=="number"||!Number.isSafeInteger(sdpMLineIndex)||sdpMLineIndex<0))return false;
  if(candidate.usernameFragment!==undefined&&candidate.usernameFragment!==null&&typeof candidate.usernameFragment!=="string")return false;
  return candidate.candidate!==undefined||candidate.sdpMid!==undefined||candidate.sdpMLineIndex!==undefined||candidate.usernameFragment!==undefined;
}

function localIceUfrags(sdp?: string | null): Set<string> {
  const ufrags = new Set<string>();
  if (!sdp) return ufrags;
  const pattern = /^a=ice-ufrag:([^\r\n]+)/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sdp)) !== null) if (match[1]) ufrags.add(match[1]);
  return ufrags;
}

abstract class SessionPeer {
  protected pc?: RTCPeerConnection;
  protected inputChannel?: RTCDataChannel;
  protected pointerChannel?: RTCDataChannel;
  protected closed=false;
  protected readonly remoteIce=new RemoteIceQueue();
  protected readonly statsSampler=new VideoStatsSampler();
  private signals: Promise<void>=Promise.resolve();
  private queuedSignals=0;
  private negotiationTimer?: number;
  protected transportReady=false;
  private readonly recovery = new PeerRecoveryWindow(() => this.fail("connection_lost"));
  private recoveryGeneration=0;
  private recoverySuspension: Promise<void> = Promise.resolve();
  protected localSignalingAvailable = true;
  protected peerSignalingAvailable = true;
  protected connectedDuringRecovery=false;
  private recoveryNegotiationGeneration?: number;
  private localCandidateBatch?: { candidates: RTCIceCandidateInit[]; ufrags: Set<string>; requireUfrag: boolean };
  private localUfrags = new Set<string>();
  private requireLocalUfrag = false;
  protected everConnected=false;

  constructor(
    protected readonly sessionId: string,
    protected readonly sessionToken: string,
    protected ws: WebSocket,
    protected readonly iceServers: IceServer[],
    protected readonly callbacks: PeerCallbacks = {},
    protected readonly options: PeerOptions = {},
    protected readonly transportId = "primary"
  ) {}

  async handleSignal(msg: SignalMessage): Promise<void> {
    if(this.closed || msg.sessionId!==this.sessionId)return;
    if(["disconnect","rejected","expired"].includes(msg.type)){this.fail("session_ended");return;}
    if(msg.type==="peer_ready"){this.setPeerSignalingAvailable(msg.peerConnected===true);return;}
    if(msg.type==="peer_suspended"){
      if(!this.everConnected){this.fail("signaling_unavailable");return;}
      this.setPeerSignalingAvailable(false);
      return;
    }
    if(msg.type==="peer_resumed"){this.setPeerSignalingAvailable(true);return;}
    if(!["offer","answer","ice"].includes(msg.type))return;
    const transportId=msg.transportId??"primary";
    if(!validSignalTransportId(transportId)||transportId!==this.transportId)return;
    if(++this.queuedSignals>128){this.queuedSignals--;this.fail("signaling_overload");return;}
    this.signals=this.signals.then(async()=>{if(!this.closed)await this.processSignal(msg);})
      .catch(()=>{if(!this.closed)this.fail("negotiation_failed");})
      .finally(()=>{this.queuedSignals--;});
    return this.signals;
  }
  protected abstract processSignal(msg: SignalMessage): Promise<void>;
  protected onTransportSuspended(): void | Promise<void> {}
  protected onTransportConnected() {}
  protected onInputChannelOpened() {}
  protected onTransportResumed() {}
  protected async onRecoveryWindowStarted(_generation: number) {}
  protected shouldDeferRecoveryCompletion() { return false; }

  /** Replace only the signaling transport; the negotiated peer and its channels stay alive. */
  replaceSignalingSocket(socket: WebSocket): boolean {
    if(this.closed || socket.readyState!==WebSocket.OPEN)return false;
    this.ws=socket;
    return true;
  }

  /** A lost role socket or peer suspension starts the same bounded recovery window as ICE loss. */
  suspendSignaling(): boolean {
    if(this.closed)return false;
    if(!this.everConnected){this.fail("signaling_unavailable");return false;}
    this.localSignalingAvailable=false;
    this.recoveryNegotiationGeneration=undefined;
    const generation=this.enterRecoveryWindow(true);
    if(generation!==undefined&&this.pc?.connectionState==="connected")this.connectedDuringRecovery=true;
    return generation!==undefined;
  }

  /** Apply the server's role-peer availability snapshot or ordered notice. */
  setPeerSignalingAvailable(available: boolean): void {
    if(this.closed || this.peerSignalingAvailable===available)return;
    this.peerSignalingAvailable=available;
    if(!available){
      this.recoveryNegotiationGeneration=undefined;
      if(this.everConnected){
        const generation=this.enterRecoveryWindow(true);
        if(generation!==undefined&&this.pc?.connectionState==="connected")this.connectedDuringRecovery=true;
      }
      return;
    }
    // A peer-ready notice is only a readiness update. It must not create a
    // recovery window unless this peer is already recovering.
    if(this.recovery.recovering)this.tryAdvanceRecovery(this.recoveryGeneration);
  }

  /** Wait until recovery has released transport-specific input state. */
  waitForSignalingSuspension(): Promise<boolean> {
    const generation=this.recoveryGeneration;
    return this.recoverySuspension.then(()=>this.isRecoveryPending(generation));
  }

  /** Called only after the server accepts this role's resume or reports its peer resumed. */
  resumeSignaling(): boolean {
    if(this.closed || !this.recovery.recovering)return false;
    this.localSignalingAvailable=true;
    const generation=this.recoveryGeneration;
    this.tryAdvanceRecovery(generation);
    return true;
  }

  private recoverySignalingReady(){return this.localSignalingAvailable&&this.peerSignalingAvailable;}

  private tryAdvanceRecovery(generation: number){
    if(!this.recoverySignalingReady()||!this.isRecoveryPending(generation))return;
    void this.waitForRecoverySuspension(generation).then(async ready=>{
      if(!ready||!this.isRecoveryPending(generation)||!this.recoverySignalingReady())return;
      if(this.connectedDuringRecovery&&this.pc?.connectionState==="connected"){
        if(!this.shouldDeferRecoveryCompletion())this.markTransportConnected();
        return;
      }
      if(this.recoveryNegotiationGeneration===generation)return;
      this.recoveryNegotiationGeneration=generation;
      try { await this.onRecoveryWindowStarted(generation); }
      catch { if(!this.closed)this.fail("negotiation_failed"); }
    }).catch(()=>{if(!this.closed)this.fail("input_authorization_lost");});
  }

  protected enterRecoveryWindow(force = false): number | undefined {
    if(this.closed)return;
    if(this.recovery.recovering)return this.recoveryGeneration;
    if(!force&&this.pc?.connectionState!=="disconnected")return;
    if(!this.recovery.disconnected())return;
    const generation=++this.recoveryGeneration;
    this.connectedDuringRecovery=false;
    this.transportReady=false;
    this.callbacks.onConnectionStatus?.("recovering");
    this.recoveryNegotiationGeneration=undefined;
    try { this.recoverySuspension=Promise.resolve(this.onTransportSuspended()); }
    catch { this.fail("input_authorization_lost");return; }
    this.tryAdvanceRecovery(generation);
    return generation;
  }

  protected isCurrentRecovery(generation: number) { return !this.closed && generation === this.recoveryGeneration; }
  protected activeRecoveryGeneration() { return this.recovery.recovering ? this.recoveryGeneration : undefined; }
  protected isRecoveryPending(generation: number) { return this.isCurrentRecovery(generation) && this.recovery.recovering; }
  protected canContinueRecovery(generation: number) { return this.isRecoveryPending(generation) && this.recoverySignalingReady(); }
  protected async waitForRecoverySuspension(generation: number) {
    await this.recoverySuspension;
    return this.isCurrentRecovery(generation);
  }

  protected beginLocalCandidateBatch() {
    if(this.localCandidateBatch)throw new Error("local_negotiation_already_pending");
    this.localCandidateBatch={candidates:[],ufrags:new Set(),requireUfrag:false};
  }

  protected prepareLocalCandidateBatch(sdp: string | null | undefined, requireUfrag = false) {
    if(!this.localCandidateBatch)throw new Error("local_negotiation_not_started");
    this.localCandidateBatch.ufrags=localIceUfrags(sdp);
    if(requireUfrag&&this.localCandidateBatch.ufrags.size===0)throw new Error("ice_restart_ufrag_missing");
    this.localCandidateBatch.requireUfrag=requireUfrag;
    this.localUfrags=this.localCandidateBatch.ufrags;
    this.requireLocalUfrag=requireUfrag;
  }

  protected flushLocalCandidateBatch() {
    const candidates=this.localCandidateBatch?.candidates;
    this.localCandidateBatch=undefined;
    if(!candidates)return;
    for(const candidate of candidates)if(!this.sendSignal("ice",candidate))return;
  }

  protected discardLocalCandidateBatch() { this.localCandidateBatch=undefined; }

  protected beginNegotiation() {
    if(this.negotiationTimer!=null)return;
    this.negotiationTimer=window.setTimeout(()=>this.fail("negotiation_timeout"),NEGOTIATION_TIMEOUT_MS);
  }
  protected installPeerHandlers() {
    if(!this.pc)return;
    this.pc.onicecandidate=(ev)=>{
      if(!ev.candidate||this.closed)return;
      const candidate=ev.candidate.toJSON();
      const ufrag=candidateUfrag(candidate);
      if(this.localCandidateBatch){
        if((this.localCandidateBatch.requireUfrag&&!ufrag)||(ufrag&&!this.localCandidateBatch.ufrags.has(ufrag)))return;
        this.localCandidateBatch.candidates.push(candidate);
      } else {
        if((this.requireLocalUfrag&&!ufrag)||(ufrag&&this.localUfrags.size>0&&!this.localUfrags.has(ufrag)))return;
        this.sendSignal("ice",candidate);
      }
    };
    this.pc.onconnectionstatechange=()=>{
      if(this.closed)return;
      const state=this.pc!.connectionState;
      if(state==="failed"){
        if(this.everConnected)this.enterRecoveryWindow(true);
        else this.fail("media_network_failed");
        return;
      }
      if(state==="disconnected"){
        this.enterRecoveryWindow();
        return;
      }
      if(state==="connected"){
        if(this.recovery.recovering){
          this.connectedDuringRecovery=true;
          if(this.shouldDeferRecoveryCompletion()){
            this.transportReady=false;
            this.callbacks.onConnectionStatus?.("recovering");
            return;
          }
        }
        this.markTransportConnected();
        return;
      }
      if(this.recovery.recovering)return;
      // Reliable input-channel readiness is the usable-connection boundary.
      this.callbacks.onConnectionStatus?.(state);
    };
  }
  protected markTransportConnected() {
    if(this.closed)return;
    if(this.recovery.recovering&&!this.connectedDuringRecovery)return;
    if(this.recovery.recovering&&!this.recoverySignalingReady()){
      this.transportReady=false;
      this.callbacks.onConnectionStatus?.("recovering");
      return;
    }
    if(this.recovery.recovering&&this.shouldDeferRecoveryCompletion()){
      this.transportReady=false;
      this.callbacks.onConnectionStatus?.("recovering");
      return;
    }
    this.everConnected=true;
    const recovering=this.recovery.connected();
    const wasReady=this.transportReady;
    this.transportReady=true;
    if(recovering)this.onTransportResumed();
    else if(!wasReady)this.onTransportConnected();
    if(this.inputChannel?.readyState==="open")this.callbacks.onConnectionStatus?.("connected");
  }
  protected inputOpened() {
    if(this.closed)return;
    window.clearTimeout(this.negotiationTimer);this.negotiationTimer=undefined;
    if(this.pc?.connectionState==="connected"){
      this.markTransportConnected();
      this.onInputChannelOpened();
    }
  }
  protected installInputFailureHandlers() {
    if(!this.inputChannel)return;
    this.inputChannel.onclose=()=>{if(!this.closed)this.fail("input_channel_closed");};
    this.inputChannel.onerror=()=>{if(!this.closed)this.fail("input_channel_failed");};
  }
  protected async freshIceServers(): Promise<IceServer[]> {
    return this.options.loadIceServers ? this.options.loadIceServers() : this.iceServers;
  }
  protected sendSignal(type: SignalType,payload?:unknown): boolean {
    if(this.closed)return false;
    if(this.ws.readyState!==WebSocket.OPEN){this.fail("signaling_unavailable");return false;}
    try {
      if(this.ws.bufferedAmount>256*1024){this.fail("signaling_congested");return false;}
      this.ws.send(JSON.stringify({type,sessionId:this.sessionId,sessionToken:this.sessionToken,ts:Date.now(),
        ...(this.transportId!=="primary"?{transportId:this.transportId}:{}),payload}));
      return true;
    } catch { this.fail("signaling_unavailable");return false; }
  }
  protected createPeerConnection(configuration: RTCConfiguration) {
    return this.options.createPeerConnection?.(configuration) ?? new RTCPeerConnection(configuration);
  }
  protected sendReliable(value: unknown): boolean {
    if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return false;
    if(this.inputChannel.bufferedAmount>MAX_INPUT_BUFFER){this.fail("input_congested");return false;}
    try {this.inputChannel.send(JSON.stringify(value));return true;}catch{this.fail("input_channel_failed");return false;}
  }
  protected sendControl(value: unknown): boolean {
    if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return false;
    if(this.inputChannel.bufferedAmount>MAX_INPUT_BUFFER)return false;
    try {this.inputChannel.send(JSON.stringify(value));return true;}catch{this.fail("input_channel_failed");return false;}
  }
  protected sendClipboardTextExpiration(sessionToken:string|undefined,requestId:number,requester:ClipboardTextRequester):boolean{
    if(!sessionToken||this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return false;
    const now=performance.now();
    if(!Number.isFinite(now)||now<0)return false;
    const deadline=now+CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS;
    const status={type:"clipboard_text_status",sessionToken,requestId,requester,delivered:false,decision:"expired"};
    const send=()=>{
      if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return;
      if(this.sendControl(status)||performance.now()>=deadline)return;
      window.setTimeout(send,100);
    };
    send();
    return true;
  }
  protected fail(reason: string) {
    if(this.closed)return;
    this.close();
    this.callbacks.onFailure?.(reason);
    this.callbacks.onConnectionStatus?.("failed");
  }
  close() {
    if(this.closed)return;
    this.closed=true;
    this.recoveryGeneration++;
    this.transportReady=false;
    this.recovery.close();
    window.clearTimeout(this.negotiationTimer);
    this.remoteIce.clear();
    this.discardLocalCandidateBatch();
    if(this.pc){this.pc.onconnectionstatechange=null;this.pc.onicecandidate=null;this.pc.ontrack=null;this.pc.ondatachannel=null;}
    for(const channel of [this.inputChannel,this.pointerChannel]){
      if(channel){channel.onopen=null;channel.onmessage=null;channel.onclose=null;channel.onerror=null;channel.onbufferedamountlow=null;channel.close();}
    }
    this.pc?.close();
  }
}

type SharedDisplaySenderState={displayEpoch:number;streamId:string;stream:MediaStream;track:MediaStreamTrack;sender:RTCRtpSender;presentationRate:RemotePresentationRatePolicy;lastPresentationSequence:number;lastPresentationVisibility?:{sequence:number;visible:boolean};receiverDroppedFramePercent?:number;manuallyPaused?:boolean;appliedEncoding?:string;appliedMaxFramerate?:number;appliedMaxBitrate?:number;lastKeyFrameRequestAt?:number;keyFrameRequestRevision?:number;keyFrameAppliedRevision?:number};
type SharedDisplayParameterUpdate={desired:{shared:SharedDisplaySenderState;key:string;encoding:ReturnType<typeof sharedDisplayEncoding>};revision:number;settled:boolean;promise:Promise<boolean>};

export class HostPeer extends SessionPeer {
  private manualFileTransfer?: ManualFileTransfer;
  private fileChannel?: RTCDataChannel;
  private fileBulkSupported = false;
  private fileTransferSupported = false;
  private pendingClipboardTextRequestId?: number;
  private pendingClipboardTextSessionToken?: string;
  private clipboardTextSupported = false;
  private nextClipboardTextRequestId = 1;
  private lastClipboardTextSentAt?: number;
  private readonly pendingClipboardTextRequests = new Map<number, number>();
  private restartAttempt?: {
    generation: number;
    localDescriptionApplied: boolean;
    offerSignaled: boolean;
    answerApplied: boolean;
    preparation?: Promise<void>;
  };
  private videoSender?: RTCRtpSender;
  private videoTrack?: MediaStreamTrack;
  private primaryStreamId?: string;
  private videoTransceiver?: RTCRtpTransceiver;
  private readonly sharedDisplaySenders = new Map<string, SharedDisplaySenderState>();
  private readonly sharedDisplayParameterUpdates = new Map<string, SharedDisplayParameterUpdate>();
  private pendingSharedDisplayAnswer?: { resolve: () => void; reject: (error: Error) => void; timeout: number };
  private sharedDisplayAdditions = 0;
  private sharedDisplayPreparing = false;
  private sharedDisplayBudgetOverride?: number;
  private sharedDisplayBudgetApplied?: boolean;
  private voiceSender?: RTCRtpSender;
  private voiceTrack?: MediaStreamTrack;
  private voiceSource: VoiceSource | null = null;
  private voiceMuted = false;
  private voiceOperation: Promise<void> = Promise.resolve();
  private voiceOperationsPending = 0;
  private voiceStopPromise?: Promise<void>;
  private voiceClosing = false;
  private displaySwitchSupported=false;
  private displaySwitchPreparing=false;
  private displaySwitchCounter=0;
  private lastDisplayEpoch=0;
  private displaySwitch?:PendingDisplaySwitch;
  private qualityTimer?: number;
  private qualityGeneration=0;
  private heartbeatTimer?: number;
  private lastHeartbeat=0;
  private lastKeyFrameRequestAt?:number;
  private preference: VideoPreference;
  private appliedProfile="";
  private appliedMaxBitrate?:number;
  private appliedMaxFramerate?:number;
  private lastAppliedProfileBitrate?:number;
  private lastAppliedProfileBitrateAt?:number;
  private forceKeyFrameOnNextProfile=false;
  private capturePausedForTransport=false;
  private qualityModeAutomatic=false;
  private policy=new AdaptiveVideoPolicy();
  private readonly bitrateCeiling=new AdaptiveBitrateCeiling();
  private lastInputWarning=-Infinity;
  private rejectedInputs=0;
  private qualityMode:QualityMode="auto";
  private captureTiming?:CaptureTimingSummary;
  private captureTimingAt=0;
  private captureTimingRevision=0;
  private availableOutgoingBitrateAt?:number;
  private readonly encoderEfficiency = new EncoderEfficiencyPolicy();
  private readonly encoderFramePacing = new EncoderFramePacingPolicy();
  private readonly remotePresentationRate = new RemotePresentationRatePolicy();
  private readonly remoteJitterBitrate = new RemoteJitterBitratePolicy();
  private readonly remotePacketLossBitrate = new RemotePacketLossBitratePolicy();
  private latestRemoteReceiveFeedback?: FreshRemoteReceiveFeedback;
  private presentationRecoveryPendingAt?:number;
  private latestSenderEncoding?: SenderEncodingSummary & { observedAt: number };
  private inputGate?:InputEventGate;
  private inputSessionToken?:string;

  constructor(sessionId:string,hostToken:string,ws:WebSocket,iceServers:IceServer[],callbacks:PeerCallbacks={},options:PeerOptions={}){
    super(sessionId,hostToken,ws,iceServers,callbacks,options);this.preference=options.preference??"auto";this.qualityMode=options.qualityMode??"auto";
  }
  replaceVoiceTrack(track: MediaStreamTrack): Promise<void> {
    if (track.kind !== "audio" || track.readyState !== "live") return Promise.reject(new Error("voice_track_unavailable"));
    if (!this.voiceSender || this.closed || this.voiceClosing) return Promise.reject(new Error("voice_session_unavailable"));
    this.voiceOperationsPending++;
    const operation = this.voiceOperation.then(async () => {
      if (this.closed || this.voiceClosing) throw new Error("voice_session_unavailable");
      const previous = this.voiceTrack;
      await this.voiceSender!.replaceTrack(track);
      if (track.readyState !== "live") {
        try {
          await this.voiceSender!.replaceTrack(previous?.readyState === "live" ? previous : null);
        } catch {
          previous?.stop();
          if (this.voiceTrack === previous) this.voiceTrack = undefined;
        }
        throw new Error("voice_track_unavailable");
      }
      this.voiceTrack = track;
      if (previous && previous !== track) previous.stop();
    });
    this.voiceOperation = operation.catch(() => undefined);
    return operation.catch(error => {
      track.stop();
      throw error;
    }).finally(() => { this.voiceOperationsPending--; });
  }
  setVoiceSource(source: VoiceSource | null): boolean {
    this.voiceSource = source;
    if(source===null)this.voiceMuted=false;
    if (!this.transportReady || this.inputChannel?.readyState !== "open" || !this.inputSessionToken) return false;
    return this.sendControl({ type: "voice_source", sessionToken: this.inputSessionToken, source: source ?? "none", muted: this.voiceMuted });
  }
  setVoiceMuted(muted: boolean): boolean {
    const track = this.voiceTrack;
    if (!track || track.readyState !== "live") return false;
    track.enabled = !muted;
    this.voiceMuted = muted;
    if (this.voiceSource === null || !this.transportReady || this.inputChannel?.readyState !== "open" || !this.inputSessionToken) return true;
    this.sendControl({ type: "voice_source", sessionToken: this.inputSessionToken, source: this.voiceSource, muted });
    return true;
  }
  stopVoiceShare(): Promise<void> {
    if (this.voiceStopPromise) return this.voiceStopPromise;
    this.voiceOperationsPending++;
    const operation = this.voiceOperation.then(async () => {
      this.voiceSource = null;
      this.voiceMuted = false;
      if (this.transportReady && this.inputChannel?.readyState === "open" && this.inputSessionToken)
        this.sendControl({ type: "voice_source", sessionToken: this.inputSessionToken, source: "none", muted: false });
      const track = this.voiceTrack;
      if (!track) return;
      let failure: unknown;
      try {
        await this.voiceSender?.replaceTrack(null);
      } catch (error) {
        failure = error;
      } finally {
        this.voiceTrack = undefined;
        track.stop();
      }
      if (failure) throw failure;
    });
    this.voiceOperation = operation.catch(() => undefined);
    const result = operation.finally(() => {
      this.voiceOperationsPending--;
      if (this.voiceStopPromise === result) this.voiceStopPromise = undefined;
    });
    this.voiceStopPromise = result;
    return result;
  }
  override setPeerSignalingAvailable(available:boolean){
    if(!available&&this.restartAttempt&&!this.restartAttempt.answerApplied){
      // The offer may have reached a peer that dropped before answering. Resend
      // the same local ICE restart after the peer's resume notice arrives.
      this.restartAttempt.offerSignaled=false;
    }
    super.setPeerSignalingAvailable(available);
  }
  setPreference(preference: VideoPreference) {
    this.preference=preference;
    this.appliedProfile="";
    this.applyVideoContentHint();
    void this.applyVideoProfile();
  }
  private applyVideoContentHint() {
    if(!this.videoTrack)return;
    this.videoTrack.contentHint=this.qualityMode==="smooth"||this.qualityMode==="game"
      ? "motion"
      : this.preference==="motion"?"motion":this.preference==="text"?"text":"detail";
  }
  setCaptureTiming(summary: CaptureTimingSummary) {
    this.captureTiming=summary;
    this.captureTimingAt=performance.now();
    this.captureTimingRevision++;
  }
  async switchDisplay<Result>(prepare:()=>Promise<{stream:MediaStream;displayEpoch:number;result:Result;sharedDisplay?:SharedDisplaySummary}>):Promise<Result>{
    if(this.closed||!this.transportReady||!this.displaySwitchSupported||this.displaySwitch||
        !this.pc||this.pc.signalingState!=="stable"||this.displaySwitchPreparing||this.pendingSharedDisplayAnswer)throw new Error("display_switch_unavailable");
    if(this.displaySwitchCounter>=MAX_DISPLAY_SWITCHES_PER_SESSION)throw new Error("display_switch_limit");
    const cutoverId=++this.displaySwitchCounter;
    if(!Number.isSafeInteger(cutoverId))throw new Error("display_switch_limit");
    if(!this.sendControl({type:"display_switch_pending",sessionToken:this.options.inputSessionToken,cutoverId}))
      throw new Error("display_switch_unavailable");
    this.displaySwitchPreparing=true;
    let resolve!:()=>void;
    let reject!:(error:Error)=>void;
    const completed=new Promise<void>((resolvePromise,rejectPromise)=>{resolve=resolvePromise;reject=rejectPromise;});
    try{
      const generation=this.enterRecoveryWindow(true);
      if(generation===undefined||!await this.waitForRecoverySuspension(generation)||!this.canContinueRecovery(generation)){
        this.sendControl({type:"display_switch_cancelled",sessionToken:this.options.inputSessionToken,cutoverId});
        throw new Error("display_switch_unavailable");
      }
      const prepared=await prepare();
      if(!this.canContinueRecovery(generation))throw new Error("display_switch_unavailable");
      if(!Number.isSafeInteger(prepared.displayEpoch)||prepared.displayEpoch<1||prepared.displayEpoch>0xffff_ffff||
          prepared.displayEpoch<=this.lastDisplayEpoch||!prepared.stream.id||prepared.stream.id.length>128)
        throw new Error("invalid_display_switch");
      const track=prepared.stream.getVideoTracks().find(value=>value.readyState==="live");
      if(!track)throw new Error("capture_ended");
      this.videoTransceiver?.stop();
      this.videoTrack=track;
      this.applyVideoContentHint();
      const transceiver=this.pc.addTransceiver(track,{direction:"sendonly",streams:[prepared.stream],
        sendEncodings:[sessionEncoding(this.qualityMode,this.policy.current,track.getSettings(),this.preference)]});
      this.videoTransceiver=transceiver;
      this.videoSender=transceiver.sender;
      try{
        applyH264VideoCodecPreference(transceiver,typeof RTCRtpSender!=="undefined"?RTCRtpSender.getCapabilities?.("video")?.codecs:null,
          typeof RTCRtpReceiver!=="undefined"?RTCRtpReceiver.getCapabilities?.("video")?.codecs:null);
      }catch{}
      const pending:PendingDisplaySwitch={cutoverId,epoch:prepared.displayEpoch,streamId:prepared.stream.id,sharedDisplay:normalizeSharedDisplaySummary(prepared.sharedDisplay),
        answerApplied:false,presentationReceived:false,completing:false,resolve,reject};
      this.lastDisplayEpoch=prepared.displayEpoch;
      pending.timeout=window.setTimeout(()=>{
        if(this.displaySwitch!==pending)return;
        pending.reject(new Error("display_switch_presentation_timeout"));
      },15_000);
      this.displaySwitch=pending;
      this.appliedProfile="";
      this.displaySwitchPreparing=false;
      await this.onRecoveryWindowStarted(generation);
      if(this.closed)throw new Error("display_switch_unavailable");
      await completed;
      return prepared.result;
    }catch(error){
      this.fail("display_switch_failed");
      throw error;
    }finally{this.displaySwitchPreparing=false;}
  }
  async addSharedDisplay(slotId: string, displayEpoch: number, stream: MediaStream, displayDimensions?: SharedDisplayDimensions): Promise<void> {
    const pc=this.pc;
    const track=stream.getVideoTracks().find(value=>value.readyState==="live");
    const normalizedDisplayDimensions=displayDimensions===undefined?undefined:normalizeSharedDisplayDimensions(displayDimensions);
    if(this.sharedDisplayAdditions>=MAX_SHARED_DISPLAY_ADD_ATTEMPTS)throw new Error("display_share_limit");
    if(this.closed||!this.transportReady||!pc||pc.signalingState!=="stable"||this.pendingSharedDisplayAnswer||this.sharedDisplayPreparing||
        this.displaySwitch||this.displaySwitchPreparing||this.activeRecoveryGeneration()!==undefined||
        this.sharedDisplaySenders.size>=MAX_SHARED_DISPLAY_STREAMS||!this.options.inputSessionToken||
        !validDisplaySlotId(slotId)||!Number.isSafeInteger(displayEpoch)||displayEpoch<1||displayEpoch>0xffff_ffff||
        !stream.id||stream.id.length>128||!track||displayDimensions!==undefined&&!normalizedDisplayDimensions)throw new Error("display_share_unavailable");
    if(this.sharedDisplaySenders.has(slotId))throw new Error("display_slot_exists");
    if(stream.id===this.primaryStreamId||track===this.videoTrack||[...this.sharedDisplaySenders.values()].some(shared=>shared.streamId===stream.id||shared.track===track))
      throw new Error("display_stream_conflict");
    const nextSharedDisplayCount=this.sharedDisplaySenders.size+1;
    const settings=track.getSettings();
    const initialEncoding=sessionEncoding(this.qualityMode,this.policy.current,settings,this.preference);
    initialEncoding.maxFramerate=Math.min(initialEncoding.maxFramerate,this.appliedMaxFramerate??initialEncoding.maxFramerate);
    if(this.sharedDisplaySenders.size>0){
      this.sharedDisplayPreparing=true;
      let budgetApplied=false;
      try{budgetApplied=await this.applyProjectedSharedDisplayBudget(nextSharedDisplayCount);}
      finally{this.sharedDisplayPreparing=false;}
      if(!budgetApplied){void this.applyVideoProfile();throw new Error("display_share_budget_unavailable");}
      if(this.closed||this.pc!==pc||pc.signalingState!=="stable"||this.pendingSharedDisplayAnswer||
          this.activeRecoveryGeneration()!==undefined||this.sharedDisplaySenders.size+1!==nextSharedDisplayCount){
        void this.applyVideoProfile();
        throw new Error("display_share_unavailable");
      }
    }
    const boundedInitialEncoding=sharedDisplayEncoding(initialEncoding,this.appliedMaxBitrate??initialEncoding.maxBitrate,settings,nextSharedDisplayCount);
    const transceiver=pc.addTransceiver(track,{direction:"sendonly",streams:[stream],sendEncodings:[boundedInitialEncoding]});
    try{
      applyH264VideoCodecPreference(transceiver,typeof RTCRtpSender!=="undefined"?RTCRtpSender.getCapabilities?.("video")?.codecs:null,
        typeof RTCRtpReceiver!=="undefined"?RTCRtpReceiver.getCapabilities?.("video")?.codecs:null);
    }catch{}
    this.sharedDisplaySenders.set(slotId,{displayEpoch,streamId:stream.id,stream,track,sender:transceiver.sender,
      presentationRate:new RemotePresentationRatePolicy(),lastPresentationSequence:0,manuallyPaused:false});
    this.sharedDisplayAdditions++;
    let resolve!:()=>void;
    let reject!:(error:Error)=>void;
    const completed=new Promise<void>((resolvePromise,rejectPromise)=>{resolve=resolvePromise;reject=rejectPromise;});
    const pending={resolve,reject,timeout:0};
    let offerSignaled=false;
    pending.timeout=window.setTimeout(()=>{
      if(this.pendingSharedDisplayAnswer!==pending)return;
      this.pendingSharedDisplayAnswer=undefined;
      reject(new Error("display_share_answer_timeout"));
      if(offerSignaled)this.fail("display_share_failed");
    },15_000);
    this.pendingSharedDisplayAnswer=pending;
    try{
      const offer=await pc.createOffer();
      if(this.closed||this.pendingSharedDisplayAnswer!==pending)throw new Error("display_share_cancelled");
      await pc.setLocalDescription(offer);
      const description=pc.localDescription;
      if(this.closed||this.pendingSharedDisplayAnswer!==pending||!description)throw new Error("display_share_cancelled");
      if(!this.sendSignal("offer",{type:description.type??offer.type,sdp:description.sdp??offer.sdp,
          displayAdd:{slotId,displayEpoch,streamId:stream.id,...(normalizedDisplayDimensions?{displayDimensions:normalizedDisplayDimensions}:{})}}))throw new Error("display_share_signaling_failed");
      offerSignaled=true;
      await completed;
    }catch(error){
      if(this.pendingSharedDisplayAnswer===pending){
        window.clearTimeout(pending.timeout);
        this.pendingSharedDisplayAnswer=undefined;
      }
      if(!offerSignaled&&!this.closed&&pc.signalingState!=="stable"){
        try{await pc.setLocalDescription({type:"rollback"});}
        catch{this.fail("display_share_failed");}
      }
      if(offerSignaled&&!this.closed)this.fail("display_share_failed");
      this.sharedDisplaySenders.delete(slotId);
      try{transceiver.stop();}catch{}
      track.stop();
      void this.applyVideoProfile();
      throw error;
    }
    await this.applyVideoProfile();
  }
  async removeSharedDisplay(slotId: string, displayEpoch: number): Promise<boolean> {
    const shared=this.sharedDisplaySenders.get(slotId);
    if(!shared||shared.displayEpoch!==displayEpoch||this.closed)return false;
    if(this.transportReady)this.sendControl({type:"display_slot_removed",sessionToken:this.options.inputSessionToken,slotId,displayEpoch,streamId:shared.streamId});
    try{await shared.sender.replaceTrack(null);}catch{return false;}
    this.sharedDisplaySenders.delete(slotId);
    shared.track.stop();
    void this.applyVideoProfile();
    return true;
  }
  hasSharedDisplay(slotId: string, displayEpoch: number): boolean {
    return this.sharedDisplaySenders.get(slotId)?.displayEpoch===displayEpoch;
  }
  private async completeDisplaySwitchIfReady():Promise<void>{
    const pending=this.displaySwitch;
    if(!pending||!pending.answerApplied||!pending.presentationReceived||pending.completing||this.closed)return;
    pending.completing=true;
    try{
      await this.callbacks.onDisplayPresented?.({cutoverId:pending.cutoverId,epoch:pending.epoch,streamId:pending.streamId});
      if(this.closed||this.displaySwitch!==pending)throw new Error("display_switch_cancelled");
      if(!this.sendControl({type:"display_switch_resumed",sessionToken:this.options.inputSessionToken,
          cutoverId:pending.cutoverId,epoch:pending.epoch,streamId:pending.streamId,sharedDisplay:pending.sharedDisplay}))
        throw new Error("display_switch_resume_failed");
      window.clearTimeout(pending.timeout);
      this.displaySwitch=undefined;
      pending.resolve();
    }catch(error){
      pending.reject(error instanceof Error?error:new Error("display_switch_failed"));
      this.fail("display_switch_failed");
    }
  }
  async start(stream:MediaStream,gate:InputEventGate):Promise<void>{
    if(this.closed||this.pc)return;
    this.primaryStreamId=stream.id;
    this.inputGate=gate;
    this.inputSessionToken=this.options.inputSessionToken;
    this.beginNegotiation();
    try {
      const servers=await this.freshIceServers();
      if(this.closed)return;
      if(!stream.getVideoTracks().some(track=>track.readyState==="live"))throw new Error("capture_ended");
      this.pc=this.createPeerConnection({iceServers:servers,bundlePolicy:"max-bundle",iceCandidatePoolSize:1});
      this.voiceSender=this.pc.addTransceiver("audio",{direction:"sendonly"}).sender;
      stream.getTracks().forEach(track=>{
        if(track.kind==="video"){
          this.videoTrack=track;
          this.applyVideoContentHint();
          // Seed encoding ceilings in the first offer, not several seconds after media starts.
          const transceiver=this.pc!.addTransceiver(track,{direction:"sendonly",streams:[stream],sendEncodings:[sessionEncoding(this.qualityMode,this.policy.current,track.getSettings(),this.preference)]});
          this.videoTransceiver=transceiver;
          this.videoSender=transceiver.sender;
          try {
            const senderCodecs=typeof RTCRtpSender !== "undefined" ? RTCRtpSender.getCapabilities?.("video")?.codecs : null;
            const receiverCodecs=typeof RTCRtpReceiver !== "undefined" ? RTCRtpReceiver.getCapabilities?.("video")?.codecs : null;
            applyH264VideoCodecPreference(transceiver,senderCodecs,receiverCodecs);
          } catch {}
        } else this.pc!.addTrack(track,stream);
      });
      this.inputChannel=this.pc.createDataChannel("input",{ordered:true,priority:"high"} as PriorityDataChannelInit);
      this.pointerChannel=this.pc.createDataChannel("pointer",{ordered:false,maxRetransmits:0,priority:"high"} as PriorityDataChannelInit);
      this.fileChannel=this.pc.createDataChannel("file-transfer",{ordered:true,priority:"low"} as PriorityDataChannelInit);
      this.inputChannel.binaryType="arraybuffer";
      this.fileChannel.binaryType="arraybuffer";
      this.manualFileTransfer=new ManualFileTransfer(this.inputChannel,this.options.inputSessionToken??"","host",{
        onOffer:offer=>this.callbacks.onFileOffer?.(offer),
        onProgress:progress=>this.callbacks.onFileTransferProgress?.(progress),
        onReceived:file=>this.callbacks.onFileReceived?.(file),
        onResendRequest:offer=>this.callbacks.onFileResendRequest?.(offer),
      });
      this.installInputFailureHandlers();
      this.inputChannel.onopen=()=>{
        this.inputOpened();
        if(!this.closed&&this.transportReady)this.startHeartbeatMonitor();
      };
      this.pointerChannel.onmessage=(ev)=>{
        if(!this.transportReady)return;
        const msg=parseMessage(ev.data);
        if(msg?.type==="mouse_move" || (this.options.gameInput && msg?.type==="mouse_relative")){
          void gate.accept(msg).then(()=>this.trackRemoteSessionToken(msg)).catch(error=>this.reportInputRejection(error));
        }
      };
      this.inputChannel.onmessage=(ev)=>{
        if(this.manualFileTransfer?.handleMessage(ev.data))return;
        const msg=parseMessage(ev.data);if(!msg)return;
        if(msg.type==="display_presented"){
          const pending=this.displaySwitch;
          if(msg.sessionToken!==this.options.inputSessionToken||!pending||msg.cutoverId!==pending.cutoverId||
              msg.epoch!==pending.epoch||msg.streamId!==pending.streamId)return;
          pending.presentationReceived=true;
          void this.completeDisplaySwitchIfReady();
          return;
        }
        if(!this.transportReady)return;
        if(gameMouse(msg)&&!this.options.gameInput)return;
        if(msg.type==="clipboard_text"){
          void this.acceptClipboardText(gate,msg);
          return;
        }
        if(msg.type==="clipboard_text_status"){
          if(msg.sessionToken!==this.options.inputSessionToken||!Number.isSafeInteger(msg.requestId)||
              (msg.requestId as number)<1||(msg.requestId as number)>MAX_CLIPBOARD_TRANSFER_REQUEST_ID||typeof msg.delivered!=="boolean"||
              !(msg.requester==="host"||msg.requester==="controller")||
              msg.decision!==undefined&&!(msg.decision==="copied"||msg.decision==="declined"||msg.decision==="copy_failed"||msg.decision==="superseded"||msg.decision==="expired"))return;
          const requestId=msg.requestId as number;
          if(msg.requester==="controller"){
            if(msg.decision!=="expired"||this.pendingClipboardTextRequestId!==requestId)return;
            this.pendingClipboardTextRequestId=undefined;
            this.pendingClipboardTextSessionToken=undefined;
            this.callbacks.onClipboardTextStatus?.({requestId,requester:"controller",delivered:false,decision:"expired"});
            return;
          }
          const requestedAt=this.pendingClipboardTextRequests.get(requestId);
          if(requestedAt===undefined)return;
          const now=performance.now();
          if(!Number.isFinite(now)||now<requestedAt||now-requestedAt>CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS)return;
          const decision=msg.decision as ClipboardTextDecision|undefined;
          if(decision==="copied"||decision==="declined"||decision==="superseded"||decision==="expired"||decision===undefined&&!msg.delivered)
            this.pendingClipboardTextRequests.delete(requestId);
          this.callbacks.onClipboardTextStatus?.({requestId,requester:"host",delivered:msg.delivered,decision});
          return;
        }
        void gate.accept(msg).then(()=>{
          this.trackRemoteSessionToken(msg);
          if(this.closed)return;
          if(msg.type==="quality_mode"){
            const payload=msg.payload as Record<string,unknown>|undefined;
            const mode=payload?.mode;
            const automatic=payload?.automatic===true;
            if(automatic&&mode!=="auto"&&mode!=="economy")return;
            if(isQualityMode(mode) && (mode!=="game" || this.options.gameInput)){
              this.qualityMode=mode;this.qualityModeAutomatic=automatic;this.appliedProfile="";this.encoderEfficiency.reset();
              this.remotePresentationRate.reset();
              this.applyVideoContentHint();
              void this.applyVideoProfile().then(applied=>{if(!this.closed)this.sendControl({type:"quality_mode_status",sessionId:this.sessionId,mode:this.qualityMode,applied,automatic:this.qualityModeAutomatic});});
            }
            return;
          }
          if(msg.type==="ping"){
            this.updateFileBulkSupport(msg.fileTransferBulkVersion);
            if(msg.displaySwitchVersion===1&&!this.displaySwitchSupported){
              this.displaySwitchSupported=true;
              this.callbacks.onDisplaySwitchSupport?.(true);
            }
            const supported=msg.clipboardTextVersion===2;
            if(supported!==this.clipboardTextSupported){
              this.clipboardTextSupported=supported;
              this.callbacks.onClipboardTextSupport?.(supported);
            }
            const fileSupported=msg.fileTransferVersion===1;
            if(fileSupported!==this.fileTransferSupported){
              this.fileTransferSupported=fileSupported;
              this.callbacks.onFileTransferSupport?.(fileSupported);
            }
            this.lastHeartbeat=performance.now();
            let sharedPresentationChanged=false;
            if(typeof msg.presentationVisible==="boolean")for(const shared of this.sharedDisplaySenders.values()){
              sharedPresentationChanged=shared.presentationRate.setPresentationVisible(msg.presentationVisible&&!shared.manuallyPaused,this.lastHeartbeat)||sharedPresentationChanged;
              if(!msg.presentationVisible&&shared.receiverDroppedFramePercent!==0){shared.receiverDroppedFramePercent=0;sharedPresentationChanged=true;}
            }
            const sharedPresentation=parseSharedDisplayPresentation(msg.sharedDisplayPresentation);
            if(sharedPresentation){
              for(const sample of sharedPresentation){
                const shared=this.sharedDisplaySenders.get(sample.slotId);
                if(!shared||sample.sequence<shared.lastPresentationSequence||sample.displayEpoch!==undefined&&sample.displayEpoch!==shared.displayEpoch)continue;
                const newSequence=sample.sequence>shared.lastPresentationSequence;
                if(sample.visible!==undefined&&shared.lastPresentationVisibility?.sequence===sample.sequence&&
                  shared.lastPresentationVisibility.visible!==sample.visible)continue;
                if(newSequence)shared.lastPresentationSequence=sample.sequence;
                if(sample.visible!==undefined){
                  shared.lastPresentationVisibility={sequence:sample.sequence,visible:sample.visible};
                  const manuallyPaused=!sample.visible;
                  if(shared.manuallyPaused!==manuallyPaused)sharedPresentationChanged=true;
                  shared.manuallyPaused=manuallyPaused;
                  if(manuallyPaused)shared.receiverDroppedFramePercent=0;
                  sharedPresentationChanged=shared.presentationRate.setPresentationVisible(sample.visible&&msg.presentationVisible!==false,this.lastHeartbeat)||sharedPresentationChanged;
                }
                if(newSequence&&sample.droppedFramePercent!==undefined){
                  const nextDroppedFramePercent=Math.floor(sample.droppedFramePercent/5)*5;
                  if(shared.receiverDroppedFramePercent!==nextDroppedFramePercent){
                    shared.receiverDroppedFramePercent=nextDroppedFramePercent;
                    sharedPresentationChanged=true;
                  }
                }
                if(!newSequence||shared.manuallyPaused||sample.visible===false||msg.presentationVisible===false)continue;
                sharedPresentationChanged=shared.presentationRate.observe(sample.fps===0?1:sample.fps,this.lastHeartbeat)||sharedPresentationChanged;
              }
            }
            if(sharedPresentationChanged)void this.applySharedDisplayProfiles(this.appliedMaxBitrate??0,this.appliedMaxFramerate??DEFAULT_CAPTURE_FPS);
            const remoteReceiveFeedback=parseRemoteReceiveFeedback(msg);
            if(remoteReceiveFeedback){
              this.latestRemoteReceiveFeedback={...remoteReceiveFeedback,observedAt:this.lastHeartbeat};
              const previousQuality=this.policy.current;
              this.policy.observe({
                remoteReceiveJitterBufferMs:remoteReceiveFeedback.jitterBufferMs,
                remoteReceiveFreezeDelta:remoteReceiveFeedback.freezeDelta,
                remoteReceiveDroppedFramePercent:remoteReceiveFeedback.droppedFramePercent,
                targetFramerate:this.appliedMaxFramerate,
              });
              if(previousQuality!==this.policy.current)void this.applyVideoProfile();
            }
            if(msg.requestKeyFrame===true){
              if(msg.sharedDisplaySlotId!==undefined)this.requestSharedDisplayKeyFrame(msg.sharedDisplaySlotId);
              else this.requestVideoKeyFrame();
            }
            const visibilityChanged=typeof msg.presentationVisible==="boolean"&&
              this.remotePresentationRate.setPresentationVisible(msg.presentationVisible,this.lastHeartbeat);
            if(visibilityChanged)this.presentationRecoveryPendingAt=undefined;
            const presentationStallHint=msg.presentationStall===true&&msg.presentationFps===1;
            if(presentationStallHint)this.presentationRecoveryPendingAt=this.lastHeartbeat;
            const recoveryPresentationHint=(msg.requestKeyFrame===true&&msg.presentationTargetFps===undefined||presentationStallHint)&&msg.presentationFps===1;
            const untargetedRecoveryHint=this.presentationRecoveryPendingAt!==undefined&&
              this.lastHeartbeat-this.presentationRecoveryPendingAt<=REMOTE_PRESENTATION_RATE_MAX_AGE_MS;
            if(visibilityChanged||
              (msg.presentationVisible!==false&&(msg.presentationTargetFps===this.appliedMaxFramerate||recoveryPresentationHint||untargetedRecoveryHint)&&
                this.remotePresentationRate.observe(msg.presentationFps,this.lastHeartbeat,msg.presentationIntervalP95Ms,
                  msg.presentationIntervalP99Ms,msg.presentationIntervalMaxMs)))
              void this.applyVideoProfile();
            const captureTiming=performance.now()-this.captureTimingAt<=5_000?this.captureTiming:undefined;
            const senderEncoding=this.latestSenderEncoding&&performance.now()-this.latestSenderEncoding.observedAt<=5_000
              ? this.latestSenderEncoding
              : undefined;
            const sharedDisplayFrameRates=[...this.sharedDisplaySenders.entries()].flatMap(([slotId,shared])=>{
              const maxFramerate=shared.appliedMaxFramerate;
              if(shared.track.readyState!=="live"||typeof maxFramerate!=="number"||!Number.isFinite(maxFramerate)||maxFramerate<1||maxFramerate>MAX_CAPTURE_FPS)return [];
              const maxBitrate=shared.appliedMaxBitrate;
              if(typeof maxBitrate!=="number"||!Number.isFinite(maxBitrate)||maxBitrate<1_000||maxBitrate>2_000_000)return [];
              return [{slotId,displayEpoch:shared.displayEpoch,maxFramerate,maxBitrateKbps:Math.round(maxBitrate/1000)}];
            });
            this.sendControl({type:"pong",sessionToken:msg.sessionToken,ts:msg.ts,probeId:msg.probeId,textInputVersion:1,wheelInputVersion:WIDE_WHEEL_INPUT_VERSION,clipboardTextVersion:this.callbacks.onClipboardText?2:undefined,fileTransferVersion:this.callbacks.onFileReceived?1:undefined,fileTransferBulkVersion:this.callbacks.onFileReceived?1:undefined,gameInputVersion:this.options.gameInput?1:undefined,qualityControlVersion:1,qualityMode:this.qualityMode,qualityModeAutomatic:this.qualityModeAutomatic,qualityProfileApplied:!!this.appliedProfile,voiceSource:this.voiceSource??"none",voiceMuted:this.voiceMuted,captureTiming,
              ...(sharedDisplayFrameRates.length?{sharedDisplayFrameRates}:{}),
              ...(senderEncoding?{senderEncoding:{targetFps:senderEncoding.targetFps,targetBitrateKbps:senderEncoding.targetBitrateKbps,appliedBitrateKbps:senderEncoding.appliedBitrateKbps,encoderTargetKbps:senderEncoding.encoderTargetKbps,encoderTargetRatioPercent:senderEncoding.encoderTargetRatioPercent,adaptiveBitratePressure:senderEncoding.adaptiveBitratePressure,sendQueueMs:senderEncoding.sendQueueMs,receiveJitterBufferMs:senderEncoding.receiveJitterBufferMs,receiveFreezeDelta:senderEncoding.receiveFreezeDelta,receiveDroppedFramePercent:senderEncoding.receiveDroppedFramePercent}}:{})});
          }
        }).catch(error=>{
          // A failed authenticated keepalive means the native authorization lease
          // cannot be maintained; do not leave a seemingly usable session running.
          if(msg.type==="ping"&&!this.closed)this.fail("input_authorization_lost");
          else this.reportInputRejection(error);
        });
      };
      this.fileChannel.onmessage=ev=>{this.manualFileTransfer?.handleMessage(ev.data);};
      this.installPeerHandlers();
      await this.applyVideoProfile();
      if(this.closed)return;
      const offer=await this.pc.createOffer();
      if(this.closed)return;
      await this.pc.setLocalDescription(offer);
      if(this.closed)return;
      await this.applyVideoProfile();
      if(this.closed)return;
      const localDescription=this.pc.localDescription;
      this.sendSignal("offer",{type:localDescription?.type??offer.type,sdp:localDescription?.sdp??offer.sdp});
    } catch {
      if(!this.closed)this.fail("negotiation_failed");
    }
  }
  private updateFileBulkSupport(value: unknown): void {
    const supported=value===1;
    if(supported===this.fileBulkSupported)return;
    this.fileBulkSupported=supported;
    this.manualFileTransfer?.setBulkChannel(supported?this.fileChannel:undefined);
  }
  protected async processSignal(msg:SignalMessage){
    if(msg.type==="answer"){
      if(!this.pc)return;
      const attempt=this.restartAttempt;
      const sharedDisplayAnswer=this.pendingSharedDisplayAnswer;
      const attemptPending=()=>!attempt||(this.isRecoveryPending(attempt.generation)&&this.restartAttempt===attempt);
      if(this.everConnected&&(!attempt||!this.isRecoveryPending(attempt.generation))&&!sharedDisplayAnswer)return;
      if(attempt&&this.pc.signalingState!=="have-local-offer")return;
      if(sharedDisplayAnswer&&!attempt&&this.pc.signalingState!=="have-local-offer")return;
      this.remoteIce.beginRemoteDescription(attempt!==undefined);
      await this.pc.setRemoteDescription(msg.payload as RTCSessionDescriptionInit);
      if(this.closed||!attemptPending())return;
      this.remoteIce.setRemoteDescription(this.pc.remoteDescription?.sdp ?? (msg.payload as RTCSessionDescriptionInit).sdp);
      await this.remoteIce.flush(this.pc);
      if(this.closed||!attemptPending())return;
      await this.applyVideoProfile();
      if(this.closed||!attemptPending())return;
      if(attempt){
        attempt.answerApplied=true;
        if(this.displaySwitch)this.displaySwitch.answerApplied=true;
        if((this.connectedDuringRecovery||this.displaySwitch)&&this.pc.connectionState==="connected")this.markTransportConnected();
        void this.completeDisplaySwitchIfReady();
      }else if(sharedDisplayAnswer&&this.pendingSharedDisplayAnswer===sharedDisplayAnswer){
        window.clearTimeout(sharedDisplayAnswer.timeout);
        this.pendingSharedDisplayAnswer=undefined;
        sharedDisplayAnswer.resolve();
        const recoveryGeneration=this.activeRecoveryGeneration();
        if(recoveryGeneration!==undefined)void this.onRecoveryWindowStarted(recoveryGeneration);
      }
    }else if(msg.type==="ice"&&validIceCandidate(msg.payload)){
      await this.remoteIce.accept(this.pc,msg.payload);
    }
  }
  protected override async onTransportSuspended(){
    this.manualFileTransfer?.suspend();
    this.qualityGeneration++;
    if(this.qualityTimer!=null)window.clearTimeout(this.qualityTimer);
    this.qualityTimer=undefined;
    this.statsSampler.reset();
    this.callbacks.onTelemetry?.(null);
    this.latestSenderEncoding=undefined;
    this.policy=new AdaptiveVideoPolicy(this.policy.current);
    this.encoderEfficiency.reset();
    this.encoderFramePacing.reset();
    this.remoteJitterBitrate.reset();
    this.remotePacketLossBitrate.reset();
    this.latestRemoteReceiveFeedback=undefined;
    this.bitrateCeiling.reset();
    this.appliedProfile="";
    this.forceKeyFrameOnNextProfile=true;
    this.lastKeyFrameRequestAt=undefined;
    this.capturePausedForTransport=true;
    this.presentationRecoveryPendingAt=undefined;
    this.callbacks.onCaptureFrameRate?.(5);
    this.appliedMaxBitrate=undefined;this.appliedMaxFramerate=undefined;
    this.remotePresentationRate.reset();
    if(this.heartbeatTimer!=null)window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer=undefined;
    if(this.inputGate&&this.inputSessionToken){
      await this.inputGate.suspend();
    }
  }
  protected override shouldDeferRecoveryCompletion(){
    return this.displaySwitchPreparing||this.pendingSharedDisplayAnswer!==undefined||
      this.restartAttempt?.localDescriptionApplied === true && !this.restartAttempt.answerApplied;
  }
  protected override async onRecoveryWindowStarted(generation:number){
    const pc=this.pc;
    if(this.displaySwitchPreparing||this.pendingSharedDisplayAnswer||!this.canContinueRecovery(generation)||!this.everConnected||!pc)return;
    let attempt=this.restartAttempt;
    if(attempt?.generation===generation){
      if(attempt.answerApplied)return;
      if(attempt.preparation){
        const preparation=attempt.preparation;
        await preparation;
        if(this.canContinueRecovery(generation)&&this.restartAttempt===attempt&&!attempt.offerSignaled&&!attempt.answerApplied){
          await this.onRecoveryWindowStarted(generation);
        }
        return;
      }
      if(attempt.localDescriptionApplied){
        const description=pc.localDescription;
        if(!description||description.type!=="offer"||attempt.offerSignaled||!this.canContinueRecovery(generation))return;
        if(this.sendSignal("offer",{type:description.type,sdp:description.sdp,...(this.displaySwitch?{displaySwitch:{cutoverId:this.displaySwitch.cutoverId,epoch:this.displaySwitch.epoch,streamId:this.displaySwitch.streamId}}:{})})){
          attempt.offerSignaled=true;
          this.prepareLocalCandidateBatch(description.sdp,true);
          this.flushLocalCandidateBatch();
        }
        return;
      }
    }
    if(pc.signalingState!=="stable")return;
    attempt={generation,localDescriptionApplied:false,offerSignaled:false,answerApplied:false};
    this.restartAttempt=attempt;
    const preparation=(async()=>{
      const servers=await this.freshIceServers();
      if(!this.canContinueRecovery(generation)||this.restartAttempt!==attempt)return;
      pc.setConfiguration({...pc.getConfiguration(),iceServers:servers});
      const offer=await pc.createOffer({iceRestart:true});
      if(!this.isRecoveryPending(generation)||this.restartAttempt!==attempt)return;
      this.beginLocalCandidateBatch();
      this.prepareLocalCandidateBatch(offer.sdp,true);
      // Claim this SDP before awaiting setLocalDescription so a readiness
      // transition cannot create a second ICE restart concurrently.
      attempt.localDescriptionApplied=true;
      await pc.setLocalDescription(offer);
      if(!this.isRecoveryPending(generation)||this.restartAttempt!==attempt){this.discardLocalCandidateBatch();return;}
      const localDescription=pc.localDescription;
      if(!this.canContinueRecovery(generation)||!localDescription)return;
      if(this.sendSignal("offer",{type:localDescription.type??offer.type,sdp:localDescription.sdp??offer.sdp,...(this.displaySwitch?{displaySwitch:{cutoverId:this.displaySwitch.cutoverId,epoch:this.displaySwitch.epoch,streamId:this.displaySwitch.streamId}}:{})})){
        attempt.offerSignaled=true;
        this.prepareLocalCandidateBatch(localDescription.sdp??offer.sdp,true);
        this.flushLocalCandidateBatch();
      }
    })();
    attempt.preparation=preparation;
    try { await preparation; }
    finally { if(attempt.preparation===preparation)attempt.preparation=undefined; }
  }
  protected override onTransportConnected(){
    this.startQualityMonitor();
    if(this.inputChannel?.readyState==="open")this.startHeartbeatMonitor();
  }
  protected override onTransportResumed(){
    this.restartAttempt=undefined;
    this.lastHeartbeat=performance.now();
    this.capturePausedForTransport=false;
    this.presentationRecoveryPendingAt=undefined;
    if(this.inputChannel?.readyState==="open"&&this.inputSessionToken){
      this.sendControl({type:"voice_source",sessionToken:this.inputSessionToken,source:this.voiceSource??"none",muted:this.voiceMuted});
    }
    this.manualFileTransfer?.resume();
    void this.applyVideoProfile();
    this.startQualityMonitor();
    this.startHeartbeatMonitor();
  }
  private startHeartbeatMonitor(){
    if(this.heartbeatTimer!=null)window.clearInterval(this.heartbeatTimer);
    this.lastHeartbeat=performance.now();
    this.heartbeatTimer=window.setInterval(()=>{
      if(this.transportReady&&performance.now()-this.lastHeartbeat>=HEARTBEAT_TIMEOUT_MS)this.fail("heartbeat_timeout");
    },HEARTBEAT_INTERVAL_MS);
  }
  private async acceptClipboardText(gate:InputEventGate,msg:Record<string,unknown>):Promise<void>{
    const onClipboardText=this.callbacks.onClipboardText;
    const payload=msg.payload as Record<string,unknown>|undefined;
    const requestId=payload?.requestId;
    if(!onClipboardText||payload?.requester!=="controller"||!Number.isSafeInteger(requestId)||(requestId as number)<1||(requestId as number)>MAX_CLIPBOARD_TRANSFER_REQUEST_ID)return;
    let deliveryAttempted=false;
    let delivered=false;
    try{
      await gate.accept(msg,(text,acceptedRequestId)=>{
        if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")throw new Error("clipboard_text_delivery_unavailable");
        if(this.pendingClipboardTextRequestId!==undefined){
          this.sendControl({type:"clipboard_text_status",sessionToken:this.pendingClipboardTextSessionToken,requestId:this.pendingClipboardTextRequestId,requester:"controller",delivered:false,decision:"superseded"});
        }
        this.pendingClipboardTextRequestId=acceptedRequestId;
        this.pendingClipboardTextSessionToken=msg.sessionToken as string;
        deliveryAttempted=true;
        onClipboardText(text,acceptedRequestId);
        delivered=true;
      });
    }catch(error){
      if(!deliveryAttempted)this.reportInputRejection(error);
    }
    if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return;
    this.sendControl({type:"clipboard_text_status",sessionToken:msg.sessionToken,requestId,requester:"controller",delivered});
  }
  respondToClipboardText(requestId:number,decision:ClipboardTextDecision):boolean{
    if(this.pendingClipboardTextRequestId!==requestId||!this.pendingClipboardTextSessionToken)return false;
    const sent=this.sendControl({type:"clipboard_text_status",sessionToken:this.pendingClipboardTextSessionToken,requestId,requester:"controller",delivered:decision==="copied",decision});
    if(sent&&(decision==="copied"||decision==="declined"||decision==="superseded"||decision==="expired")){
      this.pendingClipboardTextRequestId=undefined;
      this.pendingClipboardTextSessionToken=undefined;
    }
    return sent;
  }
  cancelClipboardTextRequest(requestId:number):boolean{
    if(!this.pendingClipboardTextRequests.delete(requestId))return false;
    return this.sendClipboardTextExpiration(this.options.inputSessionToken,requestId,"host");
  }
  setHostInputPaused(paused:boolean):boolean{
    if(this.closed||!this.transportReady||!this.inputSessionToken)return false;
    return this.sendControl({type:"input_status",sessionId:this.sessionId,sessionToken:this.inputSessionToken,reason:"paused",rejected:0,hostPaused:paused});
  }
  sendClipboardText(text:string):number|undefined{
    const token=this.options.inputSessionToken;
    if(!token||!validClipboardTransferText(text)||!this.clipboardTextSupported||this.closed||!this.transportReady||
        this.pc?.connectionState!=="connected"||this.inputChannel?.readyState!=="open")return;
    const now=performance.now();
    if(!Number.isFinite(now)||now<0||this.lastClipboardTextSentAt!==undefined&&
        (now<this.lastClipboardTextSentAt||now-this.lastClipboardTextSentAt<1_000))return;
    for(const [requestId,requestedAt] of this.pendingClipboardTextRequests){
      if(now<requestedAt||now-requestedAt>CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS)this.pendingClipboardTextRequests.delete(requestId);
    }
    if(this.pendingClipboardTextRequests.size>=MAX_CLIPBOARD_PENDING_REQUESTS||this.inputChannel.bufferedAmount>MAX_INPUT_BUFFER)return;
    let requestId=this.nextClipboardTextRequestId;
    while(this.pendingClipboardTextRequests.has(requestId))requestId=requestId===MAX_CLIPBOARD_TRANSFER_REQUEST_ID?1:requestId+1;
    this.nextClipboardTextRequestId=requestId===MAX_CLIPBOARD_TRANSFER_REQUEST_ID?1:requestId+1;
    this.pendingClipboardTextRequests.set(requestId,now);
    if(!this.sendControl({type:"clipboard_text",sessionToken:token,ts:Date.now(),payload:{requestId,requester:"host",text}})){
      this.pendingClipboardTextRequests.delete(requestId);
      return;
    }
    this.lastClipboardTextSentAt=now;
    return requestId;
  }
  sendFile(file:File):number|undefined{
    if(!this.fileTransferSupported||this.closed||!this.transportReady||this.pc?.connectionState!=="connected")return;
    return this.manualFileTransfer?.sendFile(file);
  }
  acceptFileTransfer(requestId:number):boolean{return this.manualFileTransfer?.accept(requestId)??false;}
  declineFileTransfer(requestId:number):boolean{return this.manualFileTransfer?.decline(requestId)??false;}
  cancelFileTransfer(requestId:number,requester?:ManualFileRole):boolean{return this.manualFileTransfer?.cancel(requestId,requester)??false;}
  requestFileResend(offer:ManualFileOffer):boolean{return this.manualFileTransfer?.requestResend(offer)??false;}
  private trackRemoteSessionToken(message:Record<string,unknown>){
    // The configured authorization token stays authoritative; inbound token text is never trusted.
    if(!this.inputSessionToken&&typeof message.sessionToken==="string")this.inputSessionToken=message.sessionToken;
  }
  override close(){
    if(this.voiceTrack||this.voiceOperationsPending>0){
      if(this.voiceClosing)return;
      this.voiceClosing=true;
      void this.stopVoiceShare().catch(()=>undefined).finally(()=>this.close());
      return;
    }
    if(this.displaySwitch){
      window.clearTimeout(this.displaySwitch.timeout);
      this.displaySwitch.reject(new Error("display_switch_cancelled"));
      this.displaySwitch=undefined;
    }
    if(this.pendingSharedDisplayAnswer){
      window.clearTimeout(this.pendingSharedDisplayAnswer.timeout);
      this.pendingSharedDisplayAnswer.reject(new Error("display_share_cancelled"));
      this.pendingSharedDisplayAnswer=undefined;
    }
    for(const shared of this.sharedDisplaySenders.values())shared.track.stop();
    this.sharedDisplaySenders.clear();
    this.pendingClipboardTextRequestId=undefined;
    this.pendingClipboardTextSessionToken=undefined;
    this.clipboardTextSupported=false;
    this.pendingClipboardTextRequests.clear();
    this.manualFileTransfer?.close();
    this.manualFileTransfer=undefined;
    if(this.qualityTimer!=null)window.clearTimeout(this.qualityTimer);
    if(this.heartbeatTimer!=null)window.clearInterval(this.heartbeatTimer);
    super.close();
  }
  private reportInputRejection(error:unknown){
    if(this.closed)return;
    const reason=typeof error==="string"?error:error instanceof Error?error.message:"";
    // Delayed unordered motion is expected at sequence barriers, not an input failure.
    if(reason==="stale_pointer_event")return;
    if(["input_not_authorized","input_authorization_lost","invalid_session_token","send_input_failed","input_delivery_backlogged"].includes(reason)){this.fail(reason==="send_input_failed"?"input_delivery_failed":reason==="input_delivery_backlogged"?"input_congested":"input_authorization_lost");return;}
    if(reason==="input_suspended"){
      if(performance.now()-this.lastInputWarning<1000)return;
      this.lastInputWarning=performance.now();
      const status={reason:"paused" as const,rejected:this.rejectedInputs};
      this.callbacks.onInputStatus?.(status);
      this.sendControl({type:"input_status",sessionId:this.sessionId,...status});
      return;
    }
    if(reason==="input_host_paused")return;
    this.rejectedInputs++;
    if(performance.now()-this.lastInputWarning<1000)return;
    this.lastInputWarning=performance.now();
    const status={reason:reason==="input_rate_limited"?"limited" as const:"rejected" as const,rejected:this.rejectedInputs};
    this.callbacks.onInputStatus?.(status);
    // No input payload, key, coordinate, token value, or native exception text is reported.
    this.sendControl({type:"input_status",sessionId:this.sessionId,...status});
  }
  private applyingProfile?:Promise<boolean>;
  private profileDirty=false;
  private requestVideoKeyFrame(){
    const now=performance.now();
    if(!this.transportReady||!this.videoSender||
      (this.lastKeyFrameRequestAt!=null&&now-this.lastKeyFrameRequestAt<KEYFRAME_REQUEST_COOLDOWN_MS))return;
    this.lastKeyFrameRequestAt=now;
    this.forceKeyFrameOnNextProfile=true;
    void this.applyVideoProfile();
  }
  private requestSharedDisplayKeyFrame(slotId:unknown):boolean {
    if(!validDisplaySlotId(slotId)||!this.transportReady)return false;
    const shared=this.sharedDisplaySenders.get(slotId);
    const now=performance.now();
    if(!shared||shared.track.readyState!=="live"||
      (shared.lastKeyFrameRequestAt!=null&&now-shared.lastKeyFrameRequestAt<KEYFRAME_REQUEST_COOLDOWN_MS))return false;
    shared.lastKeyFrameRequestAt=now;
    shared.keyFrameRequestRevision=(shared.keyFrameRequestRevision??0)+1;
    void this.applySharedDisplayProfiles(this.appliedMaxBitrate??0,this.appliedMaxFramerate??DEFAULT_CAPTURE_FPS);
    return true;
  }
  private setCaptureFrameRate(fps:number){
    if(!this.capturePausedForTransport)this.callbacks.onCaptureFrameRate?.(fps);
  }
  private applyVideoProfile():Promise<boolean>{
    this.profileDirty=true;
    if(this.applyingProfile)return this.applyingProfile;
    const drain=async()=>{
      let applied=false;
      try {
        while(this.profileDirty&&!this.closed){this.profileDirty=false;applied=await this.updateVideoProfile();}
        return applied&&!this.closed;
      } finally {this.applyingProfile=undefined;}
    };
    this.applyingProfile=drain();
    return this.applyingProfile;
  }
  private async applyProjectedSharedDisplayBudget(streamCount:number):Promise<boolean>{
    this.sharedDisplayBudgetOverride=streamCount;
    this.sharedDisplayBudgetApplied=undefined;
    try{
      const primaryApplied=await this.applyVideoProfile();
      return primaryApplied&&this.sharedDisplayBudgetApplied===true;
    }finally{
      this.sharedDisplayBudgetOverride=undefined;
      this.sharedDisplayBudgetApplied=undefined;
    }
  }
  private limitSenderBitrate(requested:number,now:number):number{
    if(!Number.isFinite(requested)||requested<=0)return requested;
    const minimum=Math.min(MIN_VIDEO_SENDER_BITRATE,requested);
    const { bandwidth, remoteJitter, packetLoss }=this.senderBitrateCeilings(requested,now);
    const bandwidthCeiling=bandwidth??requested;
    const jitterCeiling=remoteJitter??requested;
    const packetLossCeiling=packetLoss??requested;
    return Math.max(minimum,Math.min(requested,bandwidthCeiling,jitterCeiling,packetLossCeiling));
  }
  private senderBitrateCeilings(requested:number,now:number):BitrateCeilings {
    return {
      bandwidth:this.bitrateCeiling.current,
      remoteJitter:this.remoteJitterBitrate.limit(requested,now),
      packetLoss:this.remotePacketLossBitrate.limit(requested,now),
    };
  }
  private async updateVideoProfile():Promise<boolean>{
    if(this.closed||!this.videoSender||!this.videoTrack)return false;
    const quality=this.effectiveVideoQuality();
    const settings=this.videoTrack.getSettings();
    const now=performance.now();
    this.clearStaleOutgoingBandwidth(now);
    const key=[quality,this.preference,this.qualityMode,settings.width,settings.height].join(":");
    try{
      const encoding=sessionEncoding(this.qualityMode,quality,settings,this.preference);
      encoding.maxBitrate=this.limitSenderBitrate(encoding.maxBitrate,now);
      encoding.maxFramerate=this.remotePresentationRate.limit(encoding.maxFramerate,now);
      encoding.maxFramerate=this.encoderFramePacing.limit(encoding.maxFramerate,now);
      const elapsedSinceLastBitrateUpdate=this.lastAppliedProfileBitrateAt==null?undefined:now-this.lastAppliedProfileBitrateAt;
      encoding.maxBitrate=rampVideoBitrateIncrease(this.lastAppliedProfileBitrate,encoding.maxBitrate,elapsedSinceLastBitrateUpdate);
      const parameters=this.videoSender.getParameters();
      if(!parameters.encodings?.length){this.appliedProfile="";this.setCaptureFrameRate(this.encoderFramePacing.limit(this.remotePresentationRate.limit(DEFAULT_CAPTURE_FPS,now),now));this.callbacks.onQuality?.("Browser managed");return false;}
      if(!this.forceKeyFrameOnNextProfile&&key===this.appliedProfile&&this.appliedMaxBitrate===encoding.maxBitrate&&this.appliedMaxFramerate===encoding.maxFramerate){
        await this.applySharedDisplayProfiles(encoding.maxBitrate,encoding.maxFramerate);
        return !this.closed;
      }
      if(!this.forceKeyFrameOnNextProfile&&key===this.appliedProfile&&this.appliedMaxBitrate!=null&&encoding.maxBitrate>this.appliedMaxBitrate&&
        this.appliedMaxFramerate===encoding.maxFramerate&&encoding.maxBitrate-this.appliedMaxBitrate<Math.max(250_000,this.appliedMaxBitrate*0.1)){
        await this.applySharedDisplayProfiles(encoding.maxBitrate,encoding.maxFramerate);
        return !this.closed;
      }
      Object.assign(parameters.encodings[0],encoding);
      parameters.degradationPreference=this.qualityMode==="smooth"||this.qualityMode==="game"||this.preference==="motion"?"maintain-framerate":"maintain-resolution";
      const requestKeyFrame=(key!==this.appliedProfile||this.forceKeyFrameOnNextProfile)&&this.transportReady;
      if(requestKeyFrame){
        const sender=this.videoSender as unknown as {
          getParameters:()=>RTCRtpSendParameters;
          setParameters:(parameters:RTCRtpSendParameters,options:KeyFrameSetParameterOptions)=>Promise<void>;
        };
        const encodingOptions=parameters.encodings.map(()=>({keyFrame:true}));
        try{
          await sender.setParameters(parameters,{encodingOptions});
        }catch(keyFrameOptionError){
          const fallbackParameters=this.videoSender.getParameters();
          if(!fallbackParameters.encodings?.length)throw keyFrameOptionError;
          Object.assign(fallbackParameters.encodings[0],encoding);
          fallbackParameters.degradationPreference=parameters.degradationPreference;
          await this.videoSender.setParameters(fallbackParameters);
        }
      }else await this.videoSender.setParameters(parameters);
      if(this.closed)return false;
      if(requestKeyFrame&&this.forceKeyFrameOnNextProfile)this.forceKeyFrameOnNextProfile=false;
      await this.applySharedDisplayProfiles(encoding.maxBitrate,encoding.maxFramerate);
      if(this.closed)return false;
      this.setCaptureFrameRate(encoding.maxFramerate);
      this.appliedProfile=key;this.appliedMaxBitrate=encoding.maxBitrate;this.appliedMaxFramerate=encoding.maxFramerate;this.lastAppliedProfileBitrate=encoding.maxBitrate;this.lastAppliedProfileBitrateAt=performance.now();this.callbacks.onQuality?.(quality);return true;
    }catch{this.appliedProfile="";if(!this.closed){const now=performance.now();this.setCaptureFrameRate(this.encoderFramePacing.limit(this.remotePresentationRate.limit(DEFAULT_CAPTURE_FPS,now),now));this.callbacks.onQuality?.("Browser managed");}return false;}
  }
  private async applySharedDisplayProfiles(primaryBitrate: number, primaryFramerate: number, streamCount=this.sharedDisplayBudgetOverride??this.sharedDisplaySenders.size): Promise<boolean> {
    const quality=this.effectiveVideoQuality();
    const liveSharedDisplayEntries=[...this.sharedDisplaySenders.entries()].filter(([,shared])=>shared.track.readyState==="live");
    const profileInputs=new Map<string,{settings:MediaTrackSettings;base:ReturnType<typeof sessionEncoding>}>();
    for(const [slotId,shared] of this.sharedDisplaySenders){
      if(this.closed||shared.track.readyState!=="live")continue;
      try{
        const settings=shared.track.getSettings();
        const base=sessionEncoding(this.qualityMode,quality,settings,this.preference);
        base.maxFramerate=Math.min(base.maxFramerate,primaryFramerate);
        base.maxFramerate=shared.presentationRate.limit(base.maxFramerate,performance.now());
        profileInputs.set(slotId,{settings,base});
      }catch{}
    }
    if(liveSharedDisplayEntries.some(([slotId])=>!profileInputs.has(slotId)))return false;
    const pausedStreamCount=liveSharedDisplayEntries
      .filter(([,shared])=>shared.manuallyPaused===true).length;
    const activeStreamCount=Math.max(0,streamCount-pausedStreamCount);
    const displayWeight=([slotId,shared]:typeof liveSharedDisplayEntries[number])=>{
      const input=profileInputs.get(slotId);
      return input?sharedDisplayEncodingWeight(input.settings,input.base.scaleResolutionDownBy,input.base.maxFramerate,
        shared.receiverDroppedFramePercent??0):1;
    };
    const activeSharedDisplayEntries=liveSharedDisplayEntries.filter(([,shared])=>shared.manuallyPaused!==true);
    const activeEncodingWeight=activeSharedDisplayEntries.reduce((total,entry)=>total+displayWeight(entry),0);
    const existingEncodingWeight=liveSharedDisplayEntries.reduce((total,entry)=>total+displayWeight(entry),0);
    const fallbackEncodingWeight=activeSharedDisplayEntries.length>0
      ? activeEncodingWeight/activeSharedDisplayEntries.length
      : liveSharedDisplayEntries.length>0?existingEncodingWeight/liveSharedDisplayEntries.length:1;
    const projectedActiveStreamCount=Math.max(0,activeStreamCount-activeSharedDisplayEntries.length);
    const activeTotalEncodingWeight=activeEncodingWeight+projectedActiveStreamCount*fallbackEncodingWeight;
    const averageDroppedFramePercent=activeSharedDisplayEntries.length>0
      ? activeSharedDisplayEntries.reduce((total,[,shared])=>total+(shared.receiverDroppedFramePercent??0),0)/activeSharedDisplayEntries.length
      : 0;
    const secondaryBudgetScale=sharedDisplayDropBudgetScale(averageDroppedFramePercent);
    let applied=true;
    await Promise.all([...this.sharedDisplaySenders.entries()].map(async ([slotId,shared])=>{
      if(this.closed||shared.track.readyState!=="live")return;
      try{
        const input=profileInputs.get(slotId);
        if(!input){applied=false;return;}
        const {settings,base}=input;
        const encoding=sharedDisplayEncoding(base,primaryBitrate,settings,streamCount,shared.manuallyPaused===true,
          activeStreamCount,activeTotalEncodingWeight,shared.receiverDroppedFramePercent??0,secondaryBudgetScale);
        const key=[encoding.maxBitrate,encoding.maxFramerate,encoding.scaleResolutionDownBy].join(":");
        if(shared.appliedEncoding===key&&(shared.keyFrameAppliedRevision??0)>=(shared.keyFrameRequestRevision??0))return;
        this.callbacks.onSharedDisplayCaptureFrameRate?.(slotId,encoding.maxFramerate);
        const existingUpdate=this.sharedDisplayParameterUpdates.get(slotId);
        if(existingUpdate&&!existingUpdate.settled){
          if(existingUpdate.desired.shared===shared){
            existingUpdate.desired={shared,key,encoding};
            existingUpdate.revision++;
            if(!await existingUpdate.promise)applied=false;
            return;
          }
          try{await existingUpdate.promise;}catch{}
        }
        if(existingUpdate)this.sharedDisplayParameterUpdates.delete(slotId);
        const update:SharedDisplayParameterUpdate={desired:{shared,key,encoding},revision:1,settled:false,promise:Promise.resolve(true)};
        this.sharedDisplayParameterUpdates.set(slotId,update);
        update.promise=(async()=>{
          let appliedRevision=0;
          while(appliedRevision!==update.revision){
            const revision=update.revision;
            const desired=update.desired;
            appliedRevision=revision;
            if(this.closed||this.sharedDisplaySenders.get(slotId)!==desired.shared||desired.shared.track.readyState!=="live")return false;
            const keyFrameRevision=desired.shared.keyFrameRequestRevision??0;
            const shouldRequestKeyFrame=keyFrameRevision>(desired.shared.keyFrameAppliedRevision??0);
            if(desired.key===desired.shared.appliedEncoding&&!shouldRequestKeyFrame)continue;
            const parameters=desired.shared.sender.getParameters();
            if(!parameters.encodings?.length)return false;
            Object.assign(parameters.encodings[0],desired.encoding);
            if(shouldRequestKeyFrame){
              const sender=desired.shared.sender as unknown as {setParameters:(value:RTCRtpSendParameters,options:KeyFrameSetParameterOptions)=>Promise<void>};
              await sender.setParameters(parameters,{encodingOptions:parameters.encodings.map(()=>({keyFrame:true}))});
            }else await desired.shared.sender.setParameters(parameters);
            if(this.sharedDisplaySenders.get(slotId)!==desired.shared||desired.shared.track.readyState!=="live")return false;
            desired.shared.appliedEncoding=desired.key;
            desired.shared.appliedMaxFramerate=desired.encoding.maxFramerate;
            desired.shared.appliedMaxBitrate=desired.encoding.maxBitrate;
            if(shouldRequestKeyFrame)desired.shared.keyFrameAppliedRevision=keyFrameRevision;
          }
          return true;
        })().finally(()=>{update.settled=true;});
        try{if(!await update.promise)applied=false;}finally{if(this.sharedDisplayParameterUpdates.get(slotId)===update)this.sharedDisplayParameterUpdates.delete(slotId);}
      }catch{applied=false;}
    }));
    if(this.sharedDisplayBudgetOverride===streamCount)this.sharedDisplayBudgetApplied=applied;
    return applied;
  }
  private clearStaleOutgoingBandwidth(now=performance.now()):boolean{
    if(this.availableOutgoingBitrateAt==null||now-this.availableOutgoingBitrateAt<=5_000)return false;
    this.availableOutgoingBitrateAt=undefined;
    this.bitrateCeiling.reset();
    this.appliedMaxBitrate=undefined;
    return true;
  }
  private effectiveVideoQuality(){
    return this.qualityMode === "auto" ? capVideoQuality(this.policy.current, this.encoderEfficiency.qualityCap) : this.policy.current;
  }
  private startQualityMonitor(){
    const pc=this.pc;
    if(this.closed||!this.transportReady||!pc||pc.connectionState!=="connected")return;
    const generation=this.qualityGeneration;
    const isCurrent=()=>!this.closed&&generation===this.qualityGeneration&&this.transportReady&&this.pc===pc&&pc.connectionState==="connected";
    let hasPublishedStats=false;
    const sample=async()=>{
      if(!isCurrent()||!this.videoSender)return;
      try {
        const stats=await readStatsWithTimeout(pc,()=>pc.getStats(),STATS_READ_TIMEOUT_MS);
        if(!isCurrent())return;
        const route=connectionRouteDetails(stats);
        this.callbacks.onRelayStatus?.(route.route);
        const network=connectionSample(stats);
        this.clearStaleOutgoingBandwidth();
        const measuredBandwidth=network.availableOutgoingBitrate;
        if(typeof measuredBandwidth==="number"&&Number.isFinite(measuredBandwidth)&&measuredBandwidth>=0){
          this.availableOutgoingBitrateAt=performance.now();
          this.bitrateCeiling.observe(measuredBandwidth);
        }else{
          this.bitrateCeiling.observe(undefined);
          this.clearStaleOutgoingBandwidth();
        }
        const telemetry=this.statsSampler.sample(stats,"send",network,route);
        const observedAt=performance.now();
        this.remoteJitterBitrate.observe(telemetry.remoteJitterMs,observedAt);
        this.remotePacketLossBitrate.observe(telemetry.remotePacketLossPercent,observedAt);
        const targetSettings=this.videoTrack?.getSettings();
        const preTarget=sessionEncoding(this.qualityMode,this.effectiveVideoQuality(),targetSettings,this.preference);
        preTarget.maxBitrate=this.limitSenderBitrate(preTarget.maxBitrate,observedAt);
        preTarget.maxFramerate=this.remotePresentationRate.limit(preTarget.maxFramerate,observedAt);
        const preProfileKey=[this.effectiveVideoQuality(),this.preference,this.qualityMode,targetSettings?.width,targetSettings?.height].join(":");
        if(preProfileKey===this.appliedProfile&&this.appliedMaxBitrate!=null)preTarget.maxBitrate=Math.min(preTarget.maxBitrate,this.appliedMaxBitrate);
        const targetRatio=telemetry.encoderTargetKbps!=null&&preTarget.maxBitrate>0
          ? telemetry.encoderTargetKbps*1000/preTarget.maxBitrate
          : undefined;
        this.encoderEfficiency.observe({powerEfficient:telemetry.encoderPowerEfficient,targetRatio});
        const target=sessionEncoding(this.qualityMode,this.effectiveVideoQuality(),targetSettings,this.preference);
        const requestedTargetBitrate=target.maxBitrate;
        telemetry.adaptiveBitratePressure=activeBitratePressure(requestedTargetBitrate,this.senderBitrateCeilings(requestedTargetBitrate,observedAt));
        target.maxBitrate=this.limitSenderBitrate(requestedTargetBitrate,observedAt);
        target.maxFramerate=this.remotePresentationRate.limit(target.maxFramerate,observedAt);
        this.encoderFramePacing.observe({targetFps:target.maxFramerate,encodeMs:telemetry.encodeMs,droppedFramePercent:telemetry.droppedFramePercent,sendQueueMs:telemetry.sendQueueMs},observedAt);
        target.maxFramerate=this.encoderFramePacing.limit(target.maxFramerate,observedAt);
        const profileKey=[this.effectiveVideoQuality(),this.preference,this.qualityMode,targetSettings?.width,targetSettings?.height].join(":");
        if(profileKey===this.appliedProfile&&this.appliedMaxBitrate!=null)target.maxBitrate=Math.min(target.maxBitrate,this.appliedMaxBitrate);
        telemetry.qualityMode=this.qualityMode;
        telemetry.targetFps=target.maxFramerate;telemetry.targetBitrateKbps=Math.round(target.maxBitrate/1000);
        const captureTiming=performance.now()-this.captureTimingAt<=5_000?this.captureTiming:undefined;
        const freshRemoteReceiveFeedback=this.latestRemoteReceiveFeedback&&observedAt-this.latestRemoteReceiveFeedback.observedAt<=5_000
          ? this.latestRemoteReceiveFeedback
          : undefined;
        const remoteReceiveFeedback=this.latestRemoteReceiveFeedback&&observedAt-this.latestRemoteReceiveFeedback.observedAt<=5_000
          ? this.latestRemoteReceiveFeedback
          : undefined;
        this.policy.observe({
          ...network,
          sendQueueMs:telemetry.sendQueueMs,
          remotePacketLossPercent:telemetry.remotePacketLossPercent,
          remoteJitterMs:telemetry.remoteJitterMs,
          remoteReceiveJitterBufferMs:remoteReceiveFeedback?.jitterBufferMs,
          remoteReceiveFreezeDelta:remoteReceiveFeedback?.freezeDelta,
          remoteReceiveDroppedFramePercent:remoteReceiveFeedback?.droppedFramePercent,
          encodeMs:telemetry.encodeMs,
          targetFramerate:target.maxFramerate,
          droppedFramePercent:telemetry.droppedFramePercent,
          captureTimingRevision:captureTiming?this.captureTimingRevision:undefined,
          captureReplyP95Ms:captureTiming?.replyP95Ms,
          renderSubmitP95Ms:captureTiming?.renderSubmitP95Ms,
          captureGpuP95Ms:captureTiming?.gpuImageTiming?.p95Ms,
        });
        await this.applyVideoProfile();
        if(!isCurrent())return;
        telemetry.appliedBitrateKbps=this.appliedProfile&&this.appliedMaxBitrate!=null?Math.round(this.appliedMaxBitrate/1000):undefined;
        const activeBitrateKbps=telemetry.appliedBitrateKbps??telemetry.targetBitrateKbps;
        if(telemetry.encoderTargetKbps!=null&&activeBitrateKbps!=null&&activeBitrateKbps>0){
          const ratioPercent=telemetry.encoderTargetKbps/activeBitrateKbps*100;
          if(Number.isFinite(ratioPercent)&&ratioPercent>=0)telemetry.encoderTargetRatioPercent=Math.round(ratioPercent*10)/10;
        }
        this.latestSenderEncoding={
          observedAt:performance.now(),
          targetFps:this.appliedProfile?this.appliedMaxFramerate:undefined,
          targetBitrateKbps:telemetry.targetBitrateKbps,
          appliedBitrateKbps:telemetry.appliedBitrateKbps,
          encoderTargetKbps:telemetry.encoderTargetKbps,
          encoderTargetRatioPercent:telemetry.encoderTargetRatioPercent,
          adaptiveBitratePressure:telemetry.adaptiveBitratePressure,
          sendQueueMs:typeof telemetry.sendQueueMs==="number"&&Number.isFinite(telemetry.sendQueueMs)&&telemetry.sendQueueMs>=0&&telemetry.sendQueueMs<=60_000?telemetry.sendQueueMs:undefined,
          receiveJitterBufferMs:freshRemoteReceiveFeedback?.jitterBufferMs,
          receiveFreezeDelta:freshRemoteReceiveFeedback?.freezeDelta,
          receiveDroppedFramePercent:freshRemoteReceiveFeedback?.droppedFramePercent,
        };
        hasPublishedStats=true;
        this.callbacks.onTelemetry?.(telemetry);
      }catch{
        if(isCurrent()){
          if(hasPublishedStats){
            hasPublishedStats=false;
            this.statsSampler.reset();
            this.latestSenderEncoding=undefined;
            this.callbacks.onTelemetry?.(null);
          }
          this.bitrateCeiling.observe(undefined);
          const jitterPressureExpired=this.remoteJitterBitrate.observe(undefined,performance.now());
          const packetLossPressureExpired=this.remotePacketLossBitrate.observe(undefined,performance.now());
          if(this.clearStaleOutgoingBandwidth()||jitterPressureExpired||packetLossPressureExpired)await this.applyVideoProfile();
          if(isCurrent())this.callbacks.onQuality?.("Browser managed");
        }
      }finally{
        if(isCurrent())this.qualityTimer=window.setTimeout(()=>void sample(),1_500);
      }
    };
    this.qualityTimer=window.setTimeout(()=>{this.qualityTimer=undefined;void sample();},1_500);
  }
}

export class ControllerPeer extends SessionPeer {
  private displayEpoch=0;
  private lastDisplayCutoverId=0;
  private displayCutoverPendingId?:number;
  private expectedDisplay?:DisplaySwitchPresentation&{track?:MediaStreamTrack;acknowledged:boolean};
  private manualFileTransfer?: ManualFileTransfer;
  private fileChannel?: RTCDataChannel;
  private fileBulkSupported = false;
  private fileTransferSupported = false;
  private remoteVoiceSource: VoiceSource | null | undefined;
  private remoteVoiceMuted = false;
  private pendingIncomingClipboardTextRequestId?: number;
  private lastIncomingClipboardTextAt?: number;
  private remoteRestartGeneration?: number;
  private remoteRestartOfferHandledGeneration?: number;
  private inputSequence=0;
  private pingTimer?:number;
  private telemetryTimer?:number;
  private telemetryGeneration=0;
  private heartbeat?:HeartbeatTracker;
  private readonly pointerRateLimitBackoff=new PointerPacingBackoff();
  private readonly pointer=new LatestPointer<RemoteInputEvent>((event)=>this.deliverInput(event));
  private pendingReliablePointerTail?:RemoteInputEvent;
  private reliablePointerTailTimer?:ReturnType<typeof setTimeout>;
  private reliablePointerTailGeneration=0;
  private readonly relativePointer=new LatestPointer<RemoteInputEvent>(
    event=>this.deliverInput(event), RELATIVE_POINTER_INTERVAL_MS, undefined, undefined, undefined,
    (older, newer)=>({...newer,payload:{
      dx:clampGameDelta(Number(older.payload?.dx)+Number(newer.payload?.dx)),
      dy:clampGameDelta(Number(older.payload?.dy)+Number(newer.payload?.dy)),
    }}), 45
  );
  private gameSupported=false;
  private wideWheelInputSupported=false;
  private clipboardTextSupported=false;
  private nextClipboardTextRequestId=1;
  private lastClipboardTextSentAt?:number;
  private readonly pendingClipboardTextRequests=new Map<number,number>();
  private videoReceiver?: RTCRtpReceiver;
  private remoteVideoStream?: MediaStream;
  private remoteVideoTrack?: MediaStreamTrack;
  private remoteStreamlessTrack?: MediaStreamTrack;
  private readonly remoteDisplaySlots = new Map<string, { displayEpoch: number; streamId: string; stream?: MediaStream; displayDimensions?: SharedDisplayDimensions; hostMaxFramerate?: number; hostMaxBitrateKbps?: number }>();
  private readonly remoteDisplaySlotsByStream = new Map<string, { slotId: string; displayEpoch: number }>();
  private readonly lastSharedDisplayKeyFrameRequestAt=new Map<string,number>();
  private readonly sharedDisplayPresentation=new Map<string,{streamId:string;displayEpoch:number;sequence:number;fps:number;visible?:boolean;droppedFramePercent?:number;observedAt:number}>();
  private remoteVideoUnavailable=true;
  private remoteVideoAwaitingFreshFrame=true;
  private presentedStreamRevision?:number;
  private latestPresentedFrameCount?:number;
  private requiredFrameCountAfter?:number;
  private latestPlaybackFrameCount?:number;
  private requiredPlaybackFrameCountAfter?:number;
  private readonly receiveBufferPolicy=new ReceiveBufferPolicy();
  private readonly receiveQualityPolicy=new ReceiveQualityPolicy();
  private appliedAutomaticReceiveQuality?:"auto"|"economy";
  private pendingAutomaticReceiveQuality?:{mode:"auto"|"economy";requestedAt:number};
  private automaticQualityRetryTimer?:number;
  private latestCaptureTiming?: CaptureTimingSummary;
  private latestRemoteSenderEncoding?: SenderEncodingSummary;
  private latestRemoteSenderEncodingAt=0;
  private latestSharedDisplayFrameRateProbeId?:number;
  private latestReceiveFeedback?:FreshRemoteReceiveFeedback;
  private latestPresentationFps?:number;
  private latestPresentationFpsAt=0;
  private lastPresentationFeedbackAt=0;
  private releaseReserveSentDuringBackpressure=false;
  private lastKeyFrameRequestAt?:number;
  private lastManualKeyFrameRequestAt?:number;
  private pendingKeyFrameRequest?:{expiresAt:number;timer?:number};
  private pendingPresentationProbe=false;
  private pendingPresentationStallHint=false;
  private pendingQualityModeRequest?:{mode:QualityMode;automatic:boolean};
  private interactiveInputUntil=0;
  private interactiveInputTimer?:number;
  private presentationVisible=true;
  private confirmedGameVideo=false;
  private desiredQuality?:QualityMode;
  private qualitySupported=false;
  setQualityMode(mode:QualityMode):boolean {
    if(!isQualityMode(mode))return false;
    this.desiredQuality=mode;
    this.receiveQualityPolicy.reset();
    this.clearAutomaticQualityRetry();
    this.pendingAutomaticReceiveQuality=undefined;
    this.appliedAutomaticReceiveQuality=mode==="auto"?"auto":undefined;
    if(!this.qualitySupported)return false;
    return this.sendQualityMode(mode);
  }
  private observeAutomaticQualityRequest(mode:"auto"|"economy"|undefined,now:number):void {
    if(this.closed||!this.presentationVisible||this.desiredQuality!=="auto"||!this.qualitySupported)return;
    const pending=this.pendingAutomaticReceiveQuality;
    const retryDue=!!pending&&now>=pending.requestedAt&&now-pending.requestedAt>=AUTOMATIC_QUALITY_ACK_TIMEOUT_MS;
    const target=mode??(retryDue?pending?.mode:undefined);
    if(!target)return;
    if(!retryDue&&target===this.appliedAutomaticReceiveQuality&&(!pending||pending.mode===target))return;
    if(!this.sendQualityMode(target,true))return;
    this.appliedAutomaticReceiveQuality=target;
    this.pendingAutomaticReceiveQuality={mode:target,requestedAt:now};
    this.scheduleAutomaticQualityRetry(target,now);
  }
  private scheduleAutomaticQualityRetry(mode:"auto"|"economy",requestedAt:number):void {
    this.clearAutomaticQualityRetry();
    const delay=Math.max(0,AUTOMATIC_QUALITY_ACK_TIMEOUT_MS-(performance.now()-requestedAt));
    this.automaticQualityRetryTimer=window.setTimeout(()=>{
      this.automaticQualityRetryTimer=undefined;
      const pending=this.pendingAutomaticReceiveQuality;
      if(!pending||pending.mode!==mode||this.desiredQuality!=="auto"||!this.presentationVisible||!this.qualitySupported)return;
      this.observeAutomaticQualityRequest(undefined,performance.now());
    },delay);
  }
  private clearAutomaticQualityRetry():void {
    if(this.automaticQualityRetryTimer!=null)window.clearTimeout(this.automaticQualityRetryTimer);
    this.automaticQualityRetryTimer=undefined;
  }
  private confirmAutomaticQuality(mode:QualityMode,automatic:boolean):void {
    const pending=this.pendingAutomaticReceiveQuality;
    if(!automatic||!pending||pending.mode!==mode)return;
    this.clearAutomaticQualityRetry();
    this.pendingAutomaticReceiveQuality=undefined;
    this.appliedAutomaticReceiveQuality=pending.mode;
  }
  private qualityModeMatchesDesired(mode:QualityMode,automatic:boolean):boolean {
    const desired=this.desiredQuality;
    if(desired===undefined)return true;
    const normalizedDesired=desired==="game"&&!this.gameSupported?"auto":desired;
    return automatic?normalizedDesired==="auto":mode===normalizedDesired;
  }
  setPresentationVisible(visible:boolean):void {
    if(this.closed||this.presentationVisible===visible)return;
    this.presentationVisible=visible;
    this.latestPresentationFps=undefined;
    this.latestPresentationFpsAt=0;
    this.lastPresentationFeedbackAt=0;
    this.statsSampler.reset();
    if(!visible){
      this.clearAutomaticQualityRetry();
      this.clearInteractiveInputHint();
      for(const [slotId,sample] of this.sharedDisplayPresentation)this.clearSharedDisplayPresentation(slotId,sample.streamId);
      this.latestReceiveFeedback=undefined;
      if(this.remoteVideoTrack)this.setRemoteVideoAvailability(this.remoteVideoTrack,false);
    }
    this.receiveBufferPolicy.reset();
    this.updateReceiveBuffer(this.confirmedGameVideo);
    this.receiveQualityPolicy.reset();
    if(!visible){
      this.pendingPresentationStallHint=false;
      this.clearPendingKeyFrameRequest();
      this.telemetryGeneration++;
      if(this.telemetryTimer!=null)window.clearTimeout(this.telemetryTimer);
      this.telemetryTimer=undefined;
      this.callbacks.onTelemetry?.(null);
      this.callbacks.onLatency?.(null);
    }
    if(visible&&this.desiredQuality==="auto"&&this.qualitySupported&&
      (this.appliedAutomaticReceiveQuality==="economy"||this.pendingAutomaticReceiveQuality?.mode==="economy")){
      this.pendingAutomaticReceiveQuality=undefined;
      this.observeAutomaticQualityRequest("auto",performance.now());
    }
    this.sendPresentationProbe(performance.now());
    if(visible)this.startTelemetry();
  }

  requestVideoRecoveryKeyFrame():boolean {
    if(this.closed)return false;
    return this.requestKeyFrameForReceiveStall(true);
  }

  requestSharedDisplayKeyFrame(slotId:string):boolean {
    const slot=this.remoteDisplaySlots.get(slotId);
    const now=performance.now();
    const previous=this.lastSharedDisplayKeyFrameRequestAt.get(slotId);
    if(this.closed||!validDisplaySlotId(slotId)||!this.presentationVisible||!this.transportReady||!this.heartbeat||
      this.inputChannel?.readyState!=="open"||!slot?.stream||slot.stream.active===false||
      !slot.stream.getVideoTracks().some(track=>track.readyState==="live")||
      (previous!=null&&now-previous<KEYFRAME_REQUEST_COOLDOWN_MS))return false;
    const sent=this.sendControl({type:"ping",sessionToken:this.sessionToken,ts:Date.now(),
      probeId:this.heartbeat.probe(now),requestKeyFrame:true,sharedDisplaySlotId:slotId});
    if(sent)this.lastSharedDisplayKeyFrameRequestAt.set(slotId,now);
    return sent;
  }

  reportSharedDisplayPresentation(slotId:string,streamId:string,fps:number,visible?:boolean,droppedFramePercent?:number):void {
    const slot=this.remoteDisplaySlots.get(slotId);
    if(this.closed||!validDisplaySlotId(slotId)||!streamId||streamId.length>128||!this.presentationVisible||!slot?.stream||slot.stream.id!==streamId||slot.stream.active===false||
      !Number.isSafeInteger(slot.displayEpoch)||slot.displayEpoch<1||slot.displayEpoch>0xffff_ffff||
      !Number.isFinite(fps)||fps<0||fps>120||visible!==undefined&&typeof visible!=="boolean"||
      droppedFramePercent!==undefined&&(!Number.isFinite(droppedFramePercent)||droppedFramePercent<0||droppedFramePercent>100)||
      !slot.stream.getVideoTracks().some(track=>track.readyState==="live"))return;
    const previous=this.sharedDisplayPresentation.get(slotId);
    const previousForCurrentStream=previous?.streamId===streamId&&previous.displayEpoch===slot.displayEpoch?previous:undefined;
    if(!previous&&this.sharedDisplayPresentation.size>=MAX_SHARED_DISPLAY_STREAMS)return;
    const sequence=previousForCurrentStream?previousForCurrentStream.sequence+1:1;
    if(!Number.isSafeInteger(sequence))return;
    const presentationVisible=visible??previousForCurrentStream?.visible;
    this.sharedDisplayPresentation.set(slotId,{streamId,displayEpoch:slot.displayEpoch,sequence,fps,
      ...(presentationVisible!==undefined?{visible:presentationVisible}:{}),
      ...(droppedFramePercent!==undefined?{droppedFramePercent}:{}),observedAt:performance.now()});
  }

  clearSharedDisplayPresentation(slotId:string,streamId:string):void {
    const current=this.sharedDisplayPresentation.get(slotId);
    if(current?.streamId===streamId)this.sharedDisplayPresentation.set(slotId,{...current,observedAt:Number.NEGATIVE_INFINITY});
  }

  reportVideoPresentationStall():void {
    const track=this.remoteVideoTrack;
    if(this.closed||!track||track.readyState!=="live"||track.muted)return;
    this.setRemoteVideoAvailability(track,false);
    this.requestKeyFrameForReceiveStall();
  }

  observePresentedVideoFrame(frameCount:number,streamRevision:number):boolean {
    if(this.closed||!Number.isSafeInteger(frameCount)||frameCount<1||!Number.isSafeInteger(streamRevision)||streamRevision<0)return false;
    if(!this.presentationVisible)return false;
    if(this.presentedStreamRevision!==streamRevision)return false;
    const track=this.remoteVideoTrack;
    if(!track)return false;
    if(track.readyState!=="live"||track.muted){this.setRemoteVideoAvailability(track,false);return false;}
    if(this.latestPresentedFrameCount!==undefined&&frameCount<=this.latestPresentedFrameCount)return false;
    this.latestPresentedFrameCount=frameCount;
    if(this.transportReady&&this.hasRequiredPresentedFrame()){
      this.clearPendingKeyFrameRequest();
      this.setRemoteVideoAvailability(track,true,true);
      const usable=this.isRemoteVideoUsable(track);
      if(usable)this.maybeAcknowledgeDisplaySwitch();
      return usable;
    }
    return false;
  }

  observePlaybackFrameCount(displayedFrames:number,streamRevision:number):boolean {
    if(this.closed||!Number.isSafeInteger(displayedFrames)||displayedFrames<0||!Number.isSafeInteger(streamRevision)||streamRevision<0||this.presentedStreamRevision!==streamRevision)return false;
    if(!this.presentationVisible)return false;
    const track=this.remoteVideoTrack;
    if(!track)return false;
    if(track.readyState!=="live"||track.muted){this.setRemoteVideoAvailability(track,false);return false;}
    const previous=this.latestPlaybackFrameCount;
    this.latestPlaybackFrameCount=displayedFrames;
    if(previous===undefined||displayedFrames<previous){
      if(previous!==undefined)this.resetReceiveMediaPolicies();
      this.requiredPlaybackFrameCountAfter=displayedFrames;
      this.setRemoteVideoAvailability(track,false);
      return false;
    }
    if(displayedFrames===previous||!this.transportReady)return false;
    if(this.hasRequiredVideoProgress()){
      this.clearPendingKeyFrameRequest();
      this.setRemoteVideoAvailability(track,true,true);
      this.maybeAcknowledgeDisplaySwitch();
    }
    return this.isRemoteVideoUsable(track);
  }

  setPresentationStreamRevision(streamRevision:number):void {
    if(this.closed||!Number.isSafeInteger(streamRevision)||streamRevision<0||this.presentedStreamRevision===streamRevision)return;
    this.clearPendingKeyFrameRequest();
    this.presentedStreamRevision=streamRevision;
    this.latestPresentedFrameCount=undefined;
    this.requiredFrameCountAfter=undefined;
    this.latestPlaybackFrameCount=undefined;
    this.requiredPlaybackFrameCountAfter=undefined;
    if(this.remoteVideoTrack)this.setRemoteVideoAvailability(this.remoteVideoTrack,false);
  }

  observeFirstFramePresented():boolean {
    const track=this.remoteVideoTrack;
    if(!this.presentationVisible||!this.transportReady||!track||!this.hasRequiredPresentedFrame())return false;
    if(track.readyState!=="live"||track.muted){this.setRemoteVideoAvailability(track,false);return false;}
    this.clearPendingKeyFrameRequest();
    this.setRemoteVideoAvailability(track,true,true);
    return this.isRemoteVideoUsable(track);
  }

  private hasRequiredPresentedFrame(){
    return this.latestPresentedFrameCount!==undefined&&
      (this.requiredFrameCountAfter===undefined||this.latestPresentedFrameCount>this.requiredFrameCountAfter);
  }

  private maybeAcknowledgeDisplaySwitch():void {
    const expected=this.expectedDisplay;
    if(!expected||expected.acknowledged||this.displayCutoverPendingId!==expected.cutoverId||
        !this.transportReady||!expected.track||expected.track!==this.remoteVideoTrack||
        this.remoteVideoUnavailable||!this.hasRequiredPresentedFrame())return;
    if(this.sendControl({type:"display_presented",sessionToken:this.sessionToken,cutoverId:expected.cutoverId,
        epoch:expected.epoch,streamId:expected.streamId}))expected.acknowledged=true;
  }

  private hasRequiredVideoProgress(){
    return this.hasRequiredPresentedFrame()||(this.latestPlaybackFrameCount!==undefined&&
      this.requiredPlaybackFrameCountAfter!==undefined&&this.latestPlaybackFrameCount>this.requiredPlaybackFrameCountAfter);
  }

  private isRemoteVideoUsable(track:MediaStreamTrack){
    return !this.closed&&this.remoteVideoTrack===track&&track.readyState==="live"&&!track.muted&&!this.remoteVideoUnavailable;
  }

  observePresentation(summary: Pick<VideoPresentationSummary,"fps"|"intervalP95Ms"|"intervalP99Ms"|"intervalMaxMs">): void {
    if(this.closed||!this.presentationVisible)return;
    const now=performance.now();
    if(Number.isFinite(summary.fps)&&summary.fps>0&&summary.fps<=120){
      this.latestPresentationFps=summary.fps;
      this.latestPresentationFpsAt=now;
      const targetFps=this.latestRemoteSenderEncoding?.targetFps;
      if(this.transportReady&&this.inputChannel?.readyState==="open"&&this.heartbeat&&targetFps!=null&&now-this.lastPresentationFeedbackAt>=500){
        this.lastPresentationFeedbackAt=now;
        this.sendControl({type:"ping",sessionToken:this.sessionToken,ts:Date.now(),probeId:this.heartbeat.probe(now),clipboardTextVersion:this.callbacks.onClipboardText?2:undefined,fileTransferVersion:this.callbacks.onFileReceived?1:undefined,fileTransferBulkVersion:this.callbacks.onFileReceived?1:undefined,presentationFps:summary.fps,presentationTargetFps:targetFps,presentationIntervalP95Ms:safePresentationInterval(summary.intervalP95Ms),presentationIntervalP99Ms:safePresentationInterval(summary.intervalP99Ms),presentationIntervalMaxMs:safePresentationInterval(summary.intervalMaxMs)});
      }
    }
    if(this.desiredQuality!=="auto"||!this.qualitySupported)return;
    const targetFps=this.latestRemoteSenderEncoding&&now-this.latestRemoteSenderEncodingAt<=5_000
      ?this.latestRemoteSenderEncoding.targetFps
      :undefined;
    const automaticMode=this.receiveQualityPolicy.observe({presentationFps:summary.fps,presentationTargetFps:targetFps,presentationIntervalP95Ms:summary.intervalP95Ms,presentationIntervalP99Ms:summary.intervalP99Ms,presentationIntervalMaxMs:summary.intervalMaxMs});
    this.observeAutomaticQualityRequest(automaticMode,now);
  }

  private sendQualityMode(mode:QualityMode,automatic=false):boolean {
    const requestedMode=mode==="game"&&!this.gameSupported?"auto":mode;
    if(!automatic)this.pendingAutomaticReceiveQuality=undefined;
    if(!automatic)this.clearAutomaticQualityRetry();
    if(this.sendControl({type:"quality_mode",sessionToken:this.sessionToken,ts:Date.now(),payload:{mode:requestedMode,automatic}})){
      this.pendingQualityModeRequest=undefined;
      return true;
    }
    const channel=this.inputChannel;
    if(!this.closed&&channel?.readyState==="open"&&(!this.transportReady||channel.bufferedAmount>MAX_INPUT_BUFFER)){
      this.pendingQualityModeRequest={mode:requestedMode,automatic};
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      return true;
    }
    return false;
  }

  private flushPendingQualityModeRequest():void {
    const pending=this.pendingQualityModeRequest;
    if(!pending)return;
    const channel=this.inputChannel;
    if(this.closed){this.pendingQualityModeRequest=undefined;return;}
    if(!this.transportReady||channel?.readyState!=="open"||channel.bufferedAmount>MAX_INPUT_BUFFER)return;
    if(this.sendControl({type:"quality_mode",sessionToken:this.sessionToken,ts:Date.now(),payload:{mode:pending.mode,automatic:pending.automatic}})){
      this.pendingQualityModeRequest=undefined;
      if(pending.automatic&&(pending.mode==="auto"||pending.mode==="economy")){
        this.appliedAutomaticReceiveQuality=pending.mode;
        this.pendingAutomaticReceiveQuality={mode:pending.mode,requestedAt:performance.now()};
        this.scheduleAutomaticQualityRetry(pending.mode,this.pendingAutomaticReceiveQuality.requestedAt);
      }
      channel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
    } else if(channel.bufferedAmount<=MAX_INPUT_BUFFER){
      this.pendingQualityModeRequest=undefined;
      channel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
    }
  }

  private updateReceiveBuffer(game: boolean):number|undefined {
    const receiver=this.videoReceiver;
    if(!receiver || !("jitterBufferTarget" in receiver)) return;
    const target=this.receiveBufferPolicy.target(game, this.presentationVisible && this.interactiveInputUntil > performance.now());
    try { if(receiver.jitterBufferTarget!==target)receiver.jitterBufferTarget=target;return target; } catch {return undefined;}
  }
  private noteInteractiveInput():void {
    if(this.closed||!this.presentationVisible)return;
    const now=performance.now();
    this.interactiveInputUntil=Math.max(this.interactiveInputUntil, now+500);
    this.updateReceiveBuffer(this.confirmedGameVideo);
    if(this.interactiveInputTimer==null)this.interactiveInputTimer=window.setTimeout(()=>this.refreshInteractiveInputHint(),500);
  }
  private refreshInteractiveInputHint():void {
    this.interactiveInputTimer=undefined;
    if(this.closed)return;
    const remaining=this.interactiveInputUntil-performance.now();
    this.updateReceiveBuffer(this.confirmedGameVideo);
    if(remaining>0)this.interactiveInputTimer=window.setTimeout(()=>this.refreshInteractiveInputHint(),Math.min(500,remaining));
    else this.interactiveInputUntil=0;
  }
  private clearInteractiveInputHint():void {
    this.interactiveInputUntil=0;
    if(this.interactiveInputTimer!=null)window.clearTimeout(this.interactiveInputTimer);
    this.interactiveInputTimer=undefined;
  }
  private endRemoteVideoTrack(track:MediaStreamTrack){
    if(this.closed||this.remoteVideoTrack!==track)return;
    this.clearPendingKeyFrameRequest();
    this.sendPresentationStallHint();
    this.sendInput({type:"release_all",sessionToken:this.sessionToken,ts:Date.now()});
    if(this.closed)return;
    this.clearReliablePointerTail();
    this.pointer.discard();
    this.relativePointer.discard();
    this.remoteVideoUnavailable=true;
    this.remoteVideoAwaitingFreshFrame=true;
    this.requiredFrameCountAfter=this.latestPresentedFrameCount;
    this.requiredPlaybackFrameCountAfter=this.latestPlaybackFrameCount;
    this.videoReceiver=undefined;
    this.remoteVideoTrack=undefined;
    this.remoteVideoStream=undefined;
    this.remoteStreamlessTrack=undefined;
    this.latestPresentationFps=undefined;
    this.latestPresentationFpsAt=0;
    this.lastPresentationFeedbackAt=0;
    this.statsSampler.reset();
    this.resetReceiveMediaPolicies();
    this.callbacks.onTelemetry?.(null);
    this.callbacks.onRemoteStream?.(new MediaStream([]));
  }
  private publishRemoteDisplayStreams(): void {
    this.callbacks.onRemoteDisplayStreams?.([...this.remoteDisplaySlots.entries()]
      .filter((entry): entry is [string, { displayEpoch: number; streamId: string; stream: MediaStream; displayDimensions?: SharedDisplayDimensions; hostMaxFramerate?: number; hostMaxBitrateKbps?: number }] => entry[1].stream !== undefined)
      .map(([slotId, value]) => ({ slotId, displayEpoch: value.displayEpoch, stream: value.stream,
        ...(value.displayDimensions?{displayDimensions:value.displayDimensions}:{}),
        ...(value.hostMaxFramerate!==undefined?{hostMaxFramerate:value.hostMaxFramerate}:{}),
        ...(value.hostMaxBitrateKbps!==undefined?{hostMaxBitrateKbps:value.hostMaxBitrateKbps}:{}) })));
  }
  private acceptSharedDisplayFrameRates(value:unknown):void {
    if(this.closed||!this.transportReady)return;
    const statuses=parseSharedDisplayFrameRateStatuses(value);
    if(!statuses)return;
    const statusBySlot=new Map(statuses.map(status=>[status.slotId,status]));
    let changed=false;
    for(const [slotId,slot] of this.remoteDisplaySlots){
      if(!slot.stream)continue;
      const status=statusBySlot.get(slotId);
      const valid=status?.displayEpoch===slot.displayEpoch;
      const maxFramerate=valid?status.maxFramerate:undefined;
      const maxBitrateKbps=valid?status.maxBitrateKbps:undefined;
      if(slot.hostMaxFramerate===maxFramerate&&slot.hostMaxBitrateKbps===maxBitrateKbps)continue;
      if(maxFramerate===undefined)delete slot.hostMaxFramerate;
      else slot.hostMaxFramerate=maxFramerate;
      if(maxBitrateKbps===undefined)delete slot.hostMaxBitrateKbps;
      else slot.hostMaxBitrateKbps=maxBitrateKbps;
      changed=true;
    }
    if(changed)this.publishRemoteDisplayStreams();
  }
  private acceptRemoteDisplayAdd(value: unknown): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const add = value as Record<string, unknown>;
    if (!validDisplaySlotId(add.slotId) || !Number.isSafeInteger(add.displayEpoch) ||
        (add.displayEpoch as number) < 1 || (add.displayEpoch as number) > 0xffff_ffff ||
        typeof add.streamId !== "string" || add.streamId.length === 0 || add.streamId.length > 128) return false;
    const displayDimensions=add.displayDimensions===undefined?undefined:normalizeSharedDisplayDimensions(add.displayDimensions);
    if(add.displayDimensions!==undefined&&!displayDimensions)return false;
    const slotId = add.slotId;
    const displayEpoch = add.displayEpoch as number;
    const streamId = add.streamId;
    const existing = this.remoteDisplaySlots.get(slotId);
    if (existing && existing.displayEpoch >= displayEpoch) return false;
    if (this.remoteVideoStream?.id === streamId) return false;
    if (this.remoteDisplaySlotsByStream.has(streamId)) return false;
    if (!existing && this.remoteDisplaySlots.size >= MAX_SHARED_DISPLAY_STREAMS) return false;
    if (existing) this.removeRemoteDisplay(slotId, existing.displayEpoch, existing.streamId);
    this.remoteDisplaySlots.set(slotId, { displayEpoch, streamId, ...(displayDimensions?{displayDimensions}:{}) });
    this.remoteDisplaySlotsByStream.set(streamId, { slotId, displayEpoch });
    return true;
  }
  private attachRemoteDisplayStream(slotId: string, displayEpoch: number, stream: MediaStream): void {
    const slot = this.remoteDisplaySlots.get(slotId);
    if (!slot || slot.displayEpoch !== displayEpoch || slot.streamId !== stream.id) return;
    slot.stream = stream;
    const track = stream.getVideoTracks()[0];
    track?.addEventListener("ended", () => { this.removeRemoteDisplay(slotId, displayEpoch, stream.id); }, { once: true });
    this.publishRemoteDisplayStreams();
  }
  private removeRemoteDisplay(slotId: string, displayEpoch: number, streamId: string): boolean {
    const slot = this.remoteDisplaySlots.get(slotId);
    if (!slot || slot.displayEpoch !== displayEpoch || slot.streamId !== streamId) return false;
    const mapped = this.remoteDisplaySlotsByStream.get(streamId);
    if (!mapped || mapped.slotId !== slotId || mapped.displayEpoch !== displayEpoch) return false;
    this.remoteDisplaySlots.delete(slotId);
    this.remoteDisplaySlotsByStream.delete(streamId);
    this.lastSharedDisplayKeyFrameRequestAt.delete(slotId);
    this.sharedDisplayPresentation.delete(slotId);
    slot.stream?.getTracks().forEach(track => { if (track.readyState !== "ended") track.stop(); });
    this.publishRemoteDisplayStreams();
    return true;
  }
  private setRemoteVideoAvailability(track:MediaStreamTrack,available:boolean,freshFrame=false){
    if(this.closed||this.remoteVideoTrack!==track)return;
    if(available){
      if(track.readyState==="ended"||track.muted)return;
      if(this.remoteVideoAwaitingFreshFrame&&!freshFrame){
        this.requiredFrameCountAfter=this.latestPresentedFrameCount;
        this.requiredPlaybackFrameCountAfter=this.latestPlaybackFrameCount;
        return;
      }
      this.remoteVideoUnavailable=false;
      this.remoteVideoAwaitingFreshFrame=false;
      return;
    }
    this.remoteVideoAwaitingFreshFrame=true;
    this.requiredFrameCountAfter=this.latestPresentedFrameCount;
    this.requiredPlaybackFrameCountAfter=this.latestPlaybackFrameCount;
    this.clearReliablePointerTail();
    this.pointer.discard();
    this.relativePointer.discard();
    if(this.remoteVideoUnavailable)return;
    this.sendPresentationStallHint();
    this.sendInput({type:"release_all",sessionToken:this.sessionToken,ts:Date.now()});
    if(this.closed)return;
    this.remoteVideoUnavailable=true;
    this.latestPresentationFps=undefined;
    this.latestPresentationFpsAt=0;
    this.lastPresentationFeedbackAt=0;
    this.statsSampler.reset();
    this.resetReceiveMediaPolicies();
    this.callbacks.onTelemetry?.(null);
  }
  private watchRemoteVideoTrack(track:MediaStreamTrack,requestRecoveryKeyFrame=false){
    this.clearPendingKeyFrameRequest();
    this.remoteVideoAwaitingFreshFrame=true;
    if(track.readyState==="ended"){
      this.endRemoteVideoTrack(track);
      return;
    }
    this.setRemoteVideoAvailability(track,false);
    if(!track.muted){
      this.setRemoteVideoAvailability(track,true);
      if(requestRecoveryKeyFrame||this.transportReady&&this.remoteVideoUnavailable){
        if(requestRecoveryKeyFrame)this.lastKeyFrameRequestAt=undefined;
        this.requestKeyFrameForReceiveStall();
      }
    }
    if(typeof track.addEventListener!=="function")return;
    track.addEventListener("ended",()=>this.endRemoteVideoTrack(track),{once:true});
    track.addEventListener("mute",()=>this.setRemoteVideoAvailability(track,false));
    track.addEventListener("unmute",()=>{
      if(this.remoteVideoTrack!==track)return;
      this.setRemoteVideoAvailability(track,true);
      this.requestKeyFrameForReceiveStall();
    });
  }
  private sendPresentationStallHint():boolean {
    const now=performance.now();
    const channel=this.inputChannel;
    if(!this.presentationVisible||!this.transportReady||!this.heartbeat||channel?.readyState!=="open")return false;
    if(channel.bufferedAmount>MAX_INPUT_BUFFER){
      this.pendingPresentationStallHint=true;
      this.pendingPresentationProbe=false;
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      return true;
    }
    const targetFps=this.latestRemoteSenderEncoding?.targetFps;
    const probeId=this.heartbeat.probe(now);
    const sent=this.sendControl({type:"ping",sessionToken:this.sessionToken,ts:Date.now(),probeId,presentationVisible:true,presentationFps:1,presentationStall:true,...(targetFps!=null?{presentationTargetFps:targetFps}:{})});
    if(sent){
      this.pendingPresentationStallHint=false;
      channel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
      return true;
    }
    if(!this.closed&&channel.readyState==="open"&&channel.bufferedAmount>MAX_INPUT_BUFFER){
      this.pendingPresentationStallHint=true;
      this.pendingPresentationProbe=false;
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      return true;
    }
    return false;
  }
  private flushPendingPresentationStallHint():void {
    if(!this.pendingPresentationStallHint)return;
    this.sendPresentationStallHint();
  }
  private resetReceiveMediaPolicies(){
    this.receiveBufferPolicy.reset();
    const restoreAutomaticQuality=this.receiveQualityPolicy.reset();
    this.clearAutomaticQualityRetry();
    this.pendingAutomaticReceiveQuality=undefined;
    this.appliedAutomaticReceiveQuality=undefined;
    this.updateReceiveBuffer(this.confirmedGameVideo);
    if(restoreAutomaticQuality&&this.desiredQuality==="auto"&&this.qualitySupported)
      this.observeAutomaticQualityRequest("auto",performance.now());
  }

  protected async processSignal(msg:SignalMessage){
    if(msg.type==="offer"){
      if(this.pc){
        const payload=msg.payload as Record<string,unknown>|undefined;
        if(payload?.displayAdd!==undefined){
          await this.answerSharedDisplayOffer(msg);
          return;
        }
        await this.answerRestartOffer(msg);
        return;
      }
      this.beginNegotiation();
      const servers=await this.freshIceServers();
      if(this.closed)return;
      this.pc=this.createPeerConnection({iceServers:servers,bundlePolicy:"max-bundle",iceCandidatePoolSize:1});
      this.installPeerHandlers();
      this.pc.ontrack=(ev)=>{
        // This is a preferred hold time, not a guaranteed playout delay. Unsupported browsers keep their default.
        if(ev.track.kind==="audio"){
          this.callbacks.onRemoteAudioTrack?.(ev.track);
          return;
        }
        if(ev.track.kind==="video"){
          const incomingStream=ev.streams[0];
          if(!this.expectedDisplay&&incomingStream){
            const displaySlot=this.remoteDisplaySlotsByStream.get(incomingStream.id);
            if(displaySlot){
              this.attachRemoteDisplayStream(displaySlot.slotId,displaySlot.displayEpoch,incomingStream);
              return;
            }
          }
          if(this.expectedDisplay){
            if(ev.streams[0]?.id!==this.expectedDisplay.streamId){
              ev.track.stop();
              return;
            }
            this.displayEpoch=this.expectedDisplay.epoch;
            this.expectedDisplay.track=ev.track;
          }
          this.videoReceiver=ev.receiver;
          const stream=ev.streams[0];
          if(stream){
            const hadRemoteVideoTrack=this.remoteVideoTrack!==undefined;
            const trackChanged=this.remoteVideoTrack!==ev.track;
            const telemetryClearedByGate=trackChanged&&!this.remoteVideoUnavailable;
            const streamChanged=this.remoteVideoStream!==stream;
            const duplicate=this.remoteVideoStream===stream&&!trackChanged;
            this.remoteVideoStream=stream;
            this.remoteVideoTrack=ev.track;
            this.remoteStreamlessTrack=undefined;
            if(duplicate)return;
            if(trackChanged)this.watchRemoteVideoTrack(ev.track,hadRemoteVideoTrack&&this.everConnected);
            if(this.remoteVideoUnavailable&&this.remoteVideoTrack!==ev.track)return;
            if(streamChanged&&!trackChanged)this.setRemoteVideoAvailability(ev.track,false);
            if(trackChanged||streamChanged){
              this.latestPresentationFps=undefined;
              this.latestPresentationFpsAt=0;
              this.statsSampler.reset();
              this.resetReceiveMediaPolicies();
              if(!telemetryClearedByGate)this.callbacks.onTelemetry?.(null);
            }
            this.callbacks.onRemoteStream?.(stream);
            if(streamChanged&&!trackChanged&&hadRemoteVideoTrack&&this.everConnected){
              this.lastKeyFrameRequestAt=undefined;
              this.requestKeyFrameForReceiveStall();
            }
          }else{
            const hadRemoteVideoTrack=this.remoteVideoTrack!==undefined;
            if(this.remoteStreamlessTrack===ev.track)return;
            const trackChanged=this.remoteVideoTrack!==ev.track;
            const telemetryClearedByGate=trackChanged&&!this.remoteVideoUnavailable;
            const streamChanged=this.remoteVideoStream!==undefined;
            this.remoteStreamlessTrack=ev.track;
            const streamless=new MediaStream([ev.track]);
            this.remoteVideoStream=streamless;
            this.remoteVideoTrack=ev.track;
            if(trackChanged)this.watchRemoteVideoTrack(ev.track,hadRemoteVideoTrack&&this.everConnected);
            if(this.remoteVideoUnavailable&&this.remoteVideoTrack!==ev.track)return;
            if(streamChanged&&!trackChanged)this.setRemoteVideoAvailability(ev.track,false);
            if(trackChanged||streamChanged){
              this.latestPresentationFps=undefined;
              this.latestPresentationFpsAt=0;
              this.statsSampler.reset();
              this.resetReceiveMediaPolicies();
              if(!telemetryClearedByGate)this.callbacks.onTelemetry?.(null);
            }
            this.callbacks.onRemoteStream?.(streamless);
            if(streamChanged&&!trackChanged&&hadRemoteVideoTrack&&this.everConnected){
              this.lastKeyFrameRequestAt=undefined;
              this.requestKeyFrameForReceiveStall();
            }
          }
        }
      };
      this.pc.ondatachannel=(ev)=>{
        if(ev.channel.label==="pointer"&&!this.pointerChannel){this.pointerChannel=ev.channel;this.watchPointerBuffer(ev.channel);return;}
        if(ev.channel.label==="file-transfer"&&!this.fileChannel){
          this.fileChannel=ev.channel;
          ev.channel.binaryType="arraybuffer";
          if(this.fileBulkSupported)this.manualFileTransfer?.setBulkChannel(ev.channel);
          ev.channel.onmessage=message=>{this.manualFileTransfer?.handleMessage(message.data);};
          return;
        }
        if(ev.channel.label!=="input"||this.inputChannel){ev.channel.close();return;}
        this.inputChannel=ev.channel;
        this.inputChannel.binaryType="arraybuffer";
        this.manualFileTransfer=new ManualFileTransfer(this.inputChannel,this.sessionToken,"controller",{
          onOffer:offer=>this.callbacks.onFileOffer?.(offer),
          onProgress:progress=>this.callbacks.onFileTransferProgress?.(progress),
          onReceived:file=>this.callbacks.onFileReceived?.(file),
          onResendRequest:offer=>this.callbacks.onFileResendRequest?.(offer),
        });
        this.installInputFailureHandlers();this.watchPointerBuffer(ev.channel);
        this.inputChannel.onmessage=(message)=>{
          if(this.manualFileTransfer?.handleMessage(message.data))return;
          const parsed=parseMessage(message.data);
          if(parsed?.type==="display_slot_removed"&&parsed.sessionToken===this.sessionToken&&
              validDisplaySlotId(parsed.slotId)&&Number.isSafeInteger(parsed.displayEpoch)&&
              typeof parsed.streamId==="string") {
            this.removeRemoteDisplay(parsed.slotId,parsed.displayEpoch as number,parsed.streamId);
            return;
          }
          if(parsed?.type === "voice_source" && parsed.sessionToken === this.sessionToken){
            const source = parseVoiceSource(parsed.source);
            if(source !== undefined && source !== this.remoteVoiceSource){
              this.remoteVoiceSource = source;
              this.callbacks.onRemoteAudioSource?.(source);
            }
            const muted = parseVoiceMuted(parsed.muted);
            if(muted !== undefined && muted !== this.remoteVoiceMuted){
              this.remoteVoiceMuted = muted;
              this.callbacks.onRemoteAudioMuted?.(muted);
            }
            return;
          }
          if(parsed?.sessionToken===this.sessionToken&&parsed.type==="display_switch_pending"&&
              Number.isSafeInteger(parsed.cutoverId)&&(parsed.cutoverId as number)>0&&
              (parsed.cutoverId as number)>this.lastDisplayCutoverId){
            const cutoverId=parsed.cutoverId as number;
            this.lastDisplayCutoverId=cutoverId;
            this.displayCutoverPendingId=cutoverId;
            this.callbacks.onDisplaySwitchStatus?.("switching");
            this.clearReliablePointerTail();
            this.pointer.discard();
            this.relativePointer.discard();
            this.sendReleaseAll(true);
            return;
          }
          if(parsed?.sessionToken===this.sessionToken&&parsed.type==="display_switch_pending"&&
              parsed.cutoverId===this.displayCutoverPendingId)return;
          if(parsed?.sessionToken===this.sessionToken&&parsed.type==="display_switch_cancelled"&&
              parsed.cutoverId===this.displayCutoverPendingId){
            this.displayCutoverPendingId=undefined;
            this.callbacks.onDisplaySwitchStatus?.("cancelled");
            return;
          }
          if(parsed?.sessionToken===this.sessionToken&&parsed.type==="display_switch_resumed"&&
              parsed.cutoverId===this.displayCutoverPendingId&&parsed.epoch===this.displayEpoch&&
          this.expectedDisplay?.cutoverId===parsed.cutoverId&&this.expectedDisplay?.streamId===parsed.streamId){
            this.displayCutoverPendingId=undefined;
            this.expectedDisplay=undefined;
            const sharedDisplay=normalizeSharedDisplaySummary(parsed.sharedDisplay);
            if(sharedDisplay)this.callbacks.onSharedDisplay?.(sharedDisplay);
            this.callbacks.onDisplaySwitchStatus?.("resumed");
            return;
          }
          if(!this.transportReady)return;
          if(parsed?.type==="clipboard_text"){
            this.acceptClipboardText(parsed);
            return;
          }
          if(parsed?.type==="clipboard_text_status"){
            if(parsed.sessionToken!==this.sessionToken||!Number.isSafeInteger(parsed.requestId)||
                (parsed.requestId as number)<1||(parsed.requestId as number)>MAX_CLIPBOARD_TRANSFER_REQUEST_ID||typeof parsed.delivered!=="boolean"||
                !(parsed.requester==="host"||parsed.requester==="controller")||
                parsed.decision!==undefined&&!(parsed.decision==="copied"||parsed.decision==="declined"||parsed.decision==="copy_failed"||parsed.decision==="superseded"||parsed.decision==="expired"))return;
            const requestId=parsed.requestId as number;
            if(parsed.requester==="host"){
              if(parsed.decision!=="expired"||this.pendingIncomingClipboardTextRequestId!==requestId)return;
              this.pendingIncomingClipboardTextRequestId=undefined;
              this.callbacks.onClipboardTextStatus?.({requestId,requester:"host",delivered:false,decision:"expired"});
              return;
            }
            const requestedAt=this.pendingClipboardTextRequests.get(requestId);
            if(requestedAt===undefined)return;
            const now=performance.now();
            if(!Number.isFinite(now)||now<requestedAt||now-requestedAt>CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS)return;
            const decision=parsed.decision as ClipboardTextDecision|undefined;
            if(decision==="copied"||decision==="declined"||decision==="superseded"||decision==="expired"||decision===undefined&&!parsed.delivered)
              this.pendingClipboardTextRequests.delete(requestId);
            this.callbacks.onClipboardTextStatus?.({requestId,requester:"controller",delivered:parsed.delivered,decision});
            return;
          }
          if(parsed?.type==="quality_mode_status"&&parsed.sessionId===this.sessionId&&isQualityMode(parsed.mode)){
            const automatic=parsed.automatic===true;
            if(!this.qualityModeMatchesDesired(parsed.mode,automatic))return;
            this.confirmAutomaticQuality(parsed.mode,automatic);
            this.confirmedGameVideo=parsed.mode==="game"&&parsed.applied===true;
            this.updateReceiveBuffer(this.confirmedGameVideo);
            this.callbacks.onQualityControl?.({supported:true,mode:parsed.mode,applied:parsed.applied===true,automatic:automatic&&(parsed.mode==="auto"||parsed.mode==="economy")});return;
          }
          if(parsed?.type==="input_status"&&parsed.sessionId===this.sessionId){
            if(parsed.hostPaused!==undefined&&typeof parsed.hostPaused!=="boolean")return;
            if(parsed.hostPaused!==undefined&&parsed.sessionToken!==this.sessionToken)return;
            if(parsed.reason==="limited"){this.pointerRateLimitBackoff.noteLimited(performance.now());this.applyPointerPacing();}
            if((parsed.reason==="limited"||parsed.reason==="rejected"||parsed.reason==="paused")&&Number.isSafeInteger(parsed.rejected)&&(parsed.rejected as number)>=0)this.callbacks.onInputStatus?.({reason:parsed.reason,rejected:parsed.rejected as number,hostPaused:parsed.hostPaused as boolean|undefined});
            return;
          }
          if(parsed?.type!=="pong"||parsed.sessionToken!==this.sessionToken||!this.heartbeat)return;
          this.latestCaptureTiming=parseCaptureTiming(parsed.captureTiming);
          const voiceSource=parseVoiceSource(parsed.voiceSource);
          if(voiceSource!==undefined&&voiceSource!==this.remoteVoiceSource){
            this.remoteVoiceSource=voiceSource;
            this.callbacks.onRemoteAudioSource?.(voiceSource);
          }
          const voiceMuted=parseVoiceMuted(parsed.voiceMuted);
          if(voiceMuted!==undefined&&voiceMuted!==this.remoteVoiceMuted){
            this.remoteVoiceMuted=voiceMuted;
            this.callbacks.onRemoteAudioMuted?.(voiceMuted);
          }
          const rtt=this.heartbeat.acknowledge(parsed.probeId,performance.now());
          if(rtt!=null){
            if(parsed.wheelInputVersion===WIDE_WHEEL_INPUT_VERSION)this.wideWheelInputSupported=true;
            if(Number.isSafeInteger(parsed.probeId)&&(this.latestSharedDisplayFrameRateProbeId===undefined||
                (parsed.probeId as number)>this.latestSharedDisplayFrameRateProbeId)){
              // A newer heartbeat response wins so delayed replies cannot restore an older cap.
              this.latestSharedDisplayFrameRateProbeId=parsed.probeId as number;
              this.acceptSharedDisplayFrameRates(parsed.sharedDisplayFrameRates);
            }
            const senderEncoding=parseSenderEncodingSummary(parsed.senderEncoding);
            if(senderEncoding?.targetFps!==this.latestRemoteSenderEncoding?.targetFps){
              this.latestPresentationFps=undefined;
              this.latestPresentationFpsAt=0;
              this.lastPresentationFeedbackAt=0;
            }
            this.latestRemoteSenderEncoding=senderEncoding;
            this.latestRemoteSenderEncodingAt=this.latestRemoteSenderEncoding?performance.now():0;
            if(this.presentationVisible)this.callbacks.onLatency?.(rtt);
          }
          const supported=parsed.qualityControlVersion===1;
          this.gameSupported=parsed.gameInputVersion===1;
          this.callbacks.onGameSupport?.(this.gameSupported);
          const mode=isQualityMode(parsed.qualityMode)?parsed.qualityMode:"auto";
          const negotiatedMode=compatibleQualityMode(mode,this.gameSupported);
          const first=supported&&!this.qualitySupported;this.qualitySupported=supported;
          const automatic=parsed.qualityModeAutomatic===true&&(negotiatedMode==="auto"||negotiatedMode==="economy");
          if(this.qualityModeMatchesDesired(negotiatedMode,automatic)){
            this.confirmAutomaticQuality(negotiatedMode,automatic);
            this.confirmedGameVideo=negotiatedMode==="game"&&parsed.qualityProfileApplied===true;
            this.updateReceiveBuffer(this.confirmedGameVideo);
            this.callbacks.onQualityControl?.({supported,mode:negotiatedMode,applied:parsed.qualityProfileApplied===true,automatic});
          }
          if(first)this.setQualityMode(this.desiredQuality??this.options.qualityMode??"auto");
          this.callbacks.onTextSupport?.(parsed.textInputVersion===1);
          this.clipboardTextSupported=parsed.clipboardTextVersion===2;
          this.callbacks.onClipboardTextSupport?.(this.clipboardTextSupported);
          this.fileTransferSupported=parsed.fileTransferVersion===1;
          this.updateFileBulkSupport(parsed.fileTransferBulkVersion);
          this.callbacks.onFileTransferSupport?.(this.fileTransferSupported);
        };
        const open=()=>{this.inputOpened();};
        this.inputChannel.onopen=open;
        if(this.inputChannel.readyState==="open")open();
      };
      this.remoteIce.beginRemoteDescription();
      await this.pc.setRemoteDescription(msg.payload as RTCSessionDescriptionInit);
      if(this.closed)return;
      this.remoteIce.setRemoteDescription(this.pc.remoteDescription?.sdp ?? (msg.payload as RTCSessionDescriptionInit).sdp);
      await this.remoteIce.flush(this.pc);
      const answer=await this.pc.createAnswer();
      if(this.closed)return;
      await this.pc.setLocalDescription(answer);
      if(this.closed)return;
      this.sendSignal("answer",answer);
    }else if(msg.type==="ice"&&validIceCandidate(msg.payload)){
      await this.remoteIce.accept(this.pc,msg.payload);
    }
  }
  private async answerSharedDisplayOffer(msg: SignalMessage): Promise<void> {
    const pc=this.pc;
    const payload=msg.payload as Record<string,unknown>|undefined;
    const description=payload as RTCSessionDescriptionInit|undefined;
    if(!pc||!this.everConnected||pc.signalingState!=="stable"||description?.type!=="offer"||typeof description.sdp!=="string")
      throw new Error("invalid_display_offer");
    if(!this.acceptRemoteDisplayAdd(payload?.displayAdd))throw new Error("invalid_display_slot");
    this.remoteIce.beginRemoteDescription(false);
    await pc.setRemoteDescription({type:"offer",sdp:description.sdp});
    if(this.closed)return;
    this.remoteIce.setRemoteDescription(pc.remoteDescription?.sdp??description.sdp);
    await this.remoteIce.flush(pc);
    if(this.closed)return;
    const answer=await pc.createAnswer();
    if(this.closed)return;
    await pc.setLocalDescription(answer);
    if(this.closed)return;
    const localDescription=pc.localDescription;
    if(!localDescription||!this.sendSignal("answer",{type:localDescription.type??answer.type,sdp:localDescription.sdp??answer.sdp}))
      throw new Error("display_answer_failed");
  }
  private async answerRestartOffer(msg:SignalMessage){
    const pc=this.pc;
    const description=msg.payload as RTCSessionDescriptionInit;
    if(!this.everConnected||!pc||pc.signalingState!=="stable"||!this.remoteIce.hasNewIceUfrags(description.sdp))return;
    const displaySwitch=(msg.payload as {displaySwitch?:{cutoverId?:unknown;epoch?:unknown;streamId?:unknown}}).displaySwitch;
    if(displaySwitch!==undefined){
      if(!Number.isSafeInteger(displaySwitch?.cutoverId)||(displaySwitch.cutoverId as number)<1||
          !Number.isSafeInteger(displaySwitch.epoch)||(displaySwitch.epoch as number)<1||(displaySwitch.epoch as number)>0xffff_ffff||
          (displaySwitch.epoch as number)<this.displayEpoch||typeof displaySwitch.streamId!=="string"||
          !displaySwitch.streamId||displaySwitch.streamId.length>128)throw new Error("invalid_display_switch");
      const cutoverId=displaySwitch.cutoverId as number;
      const previousDisplay=this.expectedDisplay;
      const sameExpected=previousDisplay?.cutoverId===cutoverId&&previousDisplay.epoch===displaySwitch.epoch&&
        previousDisplay.streamId===displaySwitch.streamId;
      if((displaySwitch.epoch as number)===this.displayEpoch&&!sameExpected||cutoverId<this.lastDisplayCutoverId||
          cutoverId===this.lastDisplayCutoverId&&this.expectedDisplay&&!sameExpected)
        throw new Error("stale_display_switch");
      this.lastDisplayCutoverId=Math.max(this.lastDisplayCutoverId,cutoverId);
      this.displayCutoverPendingId=cutoverId;
      if(!sameExpected)this.expectedDisplay={cutoverId,epoch:displaySwitch.epoch as number,streamId:displaySwitch.streamId,acknowledged:false};
    }
    const generation=this.enterRecoveryWindow(true);
    if(generation===undefined||!this.canContinueRecovery(generation)||this.remoteRestartOfferHandledGeneration===generation)return;
    this.remoteRestartOfferHandledGeneration=generation;
    this.remoteRestartGeneration=generation;
    this.remoteRestartAnswerApplied=false;
    if(!await this.waitForRecoverySuspension(generation)||!this.canContinueRecovery(generation))return;
    if(pc.signalingState!=="stable")return;
    this.remoteIce.beginRemoteDescription(true);
    await pc.setRemoteDescription(description);
    if(!this.canContinueRecovery(generation))return;
    this.remoteIce.setRemoteDescription(pc.remoteDescription?.sdp ?? description.sdp);
    await this.remoteIce.flush(pc);
    if(!this.canContinueRecovery(generation))return;
    const answer=await pc.createAnswer();
    if(!this.canContinueRecovery(generation))return;
    this.beginLocalCandidateBatch();
    this.prepareLocalCandidateBatch(answer.sdp,true);
    await pc.setLocalDescription(answer);
    if(!this.canContinueRecovery(generation)){this.discardLocalCandidateBatch();return;}
    this.prepareLocalCandidateBatch(pc.localDescription?.sdp ?? answer.sdp,true);
    const localDescription=pc.localDescription;
    if(this.canContinueRecovery(generation)&&this.sendSignal("answer",{type:localDescription?.type??answer.type,sdp:localDescription?.sdp??answer.sdp})){
      this.flushLocalCandidateBatch();
      this.remoteRestartAnswerApplied=true;
      if((this.connectedDuringRecovery||displaySwitch)&&pc.connectionState==="connected")this.markTransportConnected();
    }
  }
  private remoteRestartAnswerApplied=false;
  protected override shouldDeferRecoveryCompletion(){ return this.remoteRestartGeneration!==undefined&&!this.remoteRestartAnswerApplied; }
  private canSendRemoteInput(event:RemoteInputEvent):boolean{
    if(event.type==="release_all"||event.type==="disconnect")return true;
    if(this.displayCutoverPendingId!==undefined)return false;
    const track=this.remoteVideoTrack;
    if(track&&(track.readyState!=="live"||track.muted))this.setRemoteVideoAvailability(track,false);
    if(this.remoteVideoUnavailable){
      this.pointer.discard();
      this.relativePointer.discard();
      return false;
    }
    return true;
  }
  sendInput(event:RemoteInputEvent){
    if(event.type!=="mouse_move")this.clearReliablePointerTail();
    if(event.type==="mouse_move"&&this.pointerChannel?.readyState!=="open")this.clearReliablePointerTail();
    if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return false;
    if(!this.canSendRemoteInput(event))return false;
    if(gameMouse(event) && !this.gameSupported)return false;
    if(event.type==="mouse_wheel"){
      const {deltaX,deltaY}=event.payload??{};
      if(typeof deltaX!=="number"||typeof deltaY!=="number"||!Number.isFinite(deltaX)||!Number.isFinite(deltaY))return false;
      const limit=this.wideWheelInputSupported?MAX_WHEEL_DELTA:LEGACY_WHEEL_DELTA_LIMIT;
      const clampDelta=(value:number)=>Math.max(-limit,Math.min(limit,value));
      event={...event,payload:{...event.payload,deltaX:clampDelta(deltaX),deltaY:clampDelta(deltaY)}};
    }
    if(["mouse_move","mouse_relative","mouse_down","mouse_up","mouse_wheel","key_down","key_up","text_input"].includes(event.type))this.noteInteractiveInput();
    if(event.type==="key_down"||event.type==="key_up"||event.type==="text_input"||event.type==="mouse_wheel"||event.type==="mouse_down"||event.type==="mouse_up"){
      this.pointerRateLimitBackoff.noteInteractiveInput(performance.now());
      this.applyPointerPacing();
    }
    if(event.type==="mouse_move"||event.type==="mouse_relative")this.applyPointerPacing();
    if((event.type==="key_up"||event.type==="mouse_up")&&this.inputChannel.bufferedAmount>MAX_INPUT_BUFFER){
      this.pointer.discard();this.relativePointer.discard();
      return this.sendReleaseAll();
    }
    if(event.type==="mouse_relative"){
      if(!validGameDelta(event.payload?.dx)||!validGameDelta(event.payload?.dy))return false;
      this.pointer.discard();this.relativePointer.push(event);return true;
    }
    if(event.type==="mouse_move"){this.relativePointer.discard();this.pointer.push(event);return true;}
    // A key/wheel/quality message is independent of camera displacement. Clearing
    // on every key edge discarded pending motion while moving and aiming together.
    if((event.type==="mouse_down"||event.type==="mouse_up")&&event.payload?.relative===true){
      const flushed=this.relativePointer.flushWith(motion=>this.sendReliable({...motion,sequence:++this.inputSequence}));
      if(!flushed)this.relativePointer.discard();
    }else if(event.type==="mouse_down"||event.type==="mouse_up"||event.type==="release_all"||event.type==="disconnect"||event.type==="text_input")this.relativePointer.discard();
    if(event.type==="mouse_down"||event.type==="mouse_up"||event.type==="release_all"||event.type==="disconnect"||event.type==="text_input")this.pointer.discard();
    return this.deliverInput(event);
  }
  sendClipboardText(text:string):number|undefined {
    if(!validClipboardTransferText(text)||!this.clipboardTextSupported||this.closed||!this.transportReady||
        this.pc?.connectionState!=="connected"||this.inputChannel?.readyState!=="open")return;
    const now=performance.now();
    if(!Number.isFinite(now)||now<0||this.lastClipboardTextSentAt!==undefined&&
        (now<this.lastClipboardTextSentAt||now-this.lastClipboardTextSentAt<1_000))return;
    for(const [requestId,requestedAt] of this.pendingClipboardTextRequests){
      if(now<requestedAt||now-requestedAt>CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS)this.pendingClipboardTextRequests.delete(requestId);
    }
    if(this.pendingClipboardTextRequests.size>=MAX_CLIPBOARD_PENDING_REQUESTS||this.inputChannel.bufferedAmount>MAX_INPUT_BUFFER)return;
    let requestId=this.nextClipboardTextRequestId;
    while(this.pendingClipboardTextRequests.has(requestId))requestId=requestId===MAX_CLIPBOARD_TRANSFER_REQUEST_ID?1:requestId+1;
    this.nextClipboardTextRequestId=requestId===MAX_CLIPBOARD_TRANSFER_REQUEST_ID?1:requestId+1;
    this.pendingClipboardTextRequests.set(requestId,now);
    if(!this.sendControl({type:"clipboard_text",sessionToken:this.sessionToken,ts:Date.now(),payload:{requestId,requester:"controller",text}})){
      this.pendingClipboardTextRequests.delete(requestId);
      return;
    }
    this.lastClipboardTextSentAt=now;
    return requestId;
  }
  sendFile(file:File):number|undefined{
    if(!this.fileTransferSupported||this.closed||!this.transportReady||this.pc?.connectionState!=="connected")return;
    return this.manualFileTransfer?.sendFile(file);
  }
  acceptFileTransfer(requestId:number):boolean{return this.manualFileTransfer?.accept(requestId)??false;}
  declineFileTransfer(requestId:number):boolean{return this.manualFileTransfer?.decline(requestId)??false;}
  cancelFileTransfer(requestId:number,requester?:ManualFileRole):boolean{return this.manualFileTransfer?.cancel(requestId,requester)??false;}
  requestFileResend(offer:ManualFileOffer):boolean{return this.manualFileTransfer?.requestResend(offer)??false;}
  private acceptClipboardText(msg:Record<string,unknown>):void{
    if(msg.sessionToken!==this.sessionToken)return;
    const payload=msg.payload as Record<string,unknown>|undefined;
    const requestId=payload?.requestId;
    const text=payload?.text;
    if(payload?.requester!=="host"||!Number.isSafeInteger(requestId)||(requestId as number)<1||(requestId as number)>MAX_CLIPBOARD_TRANSFER_REQUEST_ID||!validClipboardTransferText(text))return;
    const now=performance.now();
    if(!Number.isFinite(now)||now<0||this.lastIncomingClipboardTextAt!==undefined&&
        (now<this.lastIncomingClipboardTextAt||now-this.lastIncomingClipboardTextAt<1_000))return;
    this.lastIncomingClipboardTextAt=now;
    if(!this.callbacks.onClipboardText){
      this.sendControl({type:"clipboard_text_status",sessionToken:this.sessionToken,requestId,requester:"host",delivered:false});
      return;
    }
    if(this.pendingIncomingClipboardTextRequestId!==undefined){
      this.sendControl({type:"clipboard_text_status",sessionToken:this.sessionToken,requestId:this.pendingIncomingClipboardTextRequestId,requester:"host",delivered:false,decision:"superseded"});
    }
    this.pendingIncomingClipboardTextRequestId=requestId as number;
    try{
      this.callbacks.onClipboardText(text,requestId as number);
      this.sendControl({type:"clipboard_text_status",sessionToken:this.sessionToken,requestId,requester:"host",delivered:true});
    }catch{
      this.pendingIncomingClipboardTextRequestId=undefined;
      this.sendControl({type:"clipboard_text_status",sessionToken:this.sessionToken,requestId,requester:"host",delivered:false});
    }
  }
  respondToClipboardText(requestId:number,decision:ClipboardTextDecision):boolean{
    if(this.pendingIncomingClipboardTextRequestId!==requestId)return false;
    const sent=this.sendControl({type:"clipboard_text_status",sessionToken:this.sessionToken,requestId,requester:"host",delivered:decision==="copied",decision});
    if(sent&&(decision==="copied"||decision==="declined"||decision==="superseded"||decision==="expired"))this.pendingIncomingClipboardTextRequestId=undefined;
    return sent;
  }
  cancelClipboardTextRequest(requestId:number):boolean{
    if(!this.pendingClipboardTextRequests.delete(requestId))return false;
    return this.sendClipboardTextExpiration(this.sessionToken,requestId,"controller");
  }
  private applyPointerPacing(){
    const now=performance.now();
    this.pointer.setIntervalMs(this.pointerRateLimitBackoff.interval(POINTER_INTERVAL_MS,now));
    this.relativePointer.setIntervalMs(this.pointerRateLimitBackoff.interval(RELATIVE_POINTER_INTERVAL_MS,now));
  }
  private updateFileBulkSupport(value: unknown): void {
    const supported=value===1;
    if(supported===this.fileBulkSupported)return;
    this.fileBulkSupported=supported;
    this.manualFileTransfer?.setBulkChannel(supported?this.fileChannel:undefined);
  }
  private queueReliablePointerTail(event:RemoteInputEvent):void{
    this.clearReliablePointerTail();
    const generation=this.reliablePointerTailGeneration;
    this.pendingReliablePointerTail=event;
    this.reliablePointerTailTimer=setTimeout(()=>{
      if(generation!==this.reliablePointerTailGeneration||this.pendingReliablePointerTail!==event)return;
      this.reliablePointerTailTimer=undefined;
      this.flushReliablePointerTail();
    },POINTER_IDLE_RECONCILIATION_MS);
  }
  private flushReliablePointerTail():void{
    const event=this.pendingReliablePointerTail;
    if(!event)return;
      const channel=this.inputChannel;
    if(this.closed||!this.transportReady||!channel||channel.readyState!=="open"||!this.canSendRemoteInput(event)){
      this.clearReliablePointerTail();
      return;
    }
    if(channel.bufferedAmount>MAX_INPUT_BUFFER){
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      return;
    }
    if(this.sendControl({...event,ts:Date.now(),sequence:++this.inputSequence}))this.clearReliablePointerTail();
  }
  private clearReliablePointerTail():void{
    this.reliablePointerTailGeneration++;
    if(this.reliablePointerTailTimer!==undefined)clearTimeout(this.reliablePointerTailTimer);
    this.reliablePointerTailTimer=undefined;
    this.pendingReliablePointerTail=undefined;
  }
  private watchPointerBuffer(channel:RTCDataChannel){
    channel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
    const source=channel.label==="pointer"?"pointer":"input";
    channel.onbufferedamountlow=()=>{if(!this.closed){
      if(source==="input"&&channel.bufferedAmount<=MAX_INPUT_BUFFER)this.releaseReserveSentDuringBackpressure=false;
      if(source==="input"){
        this.flushReliablePointerTail();
        if(this.pendingReliablePointerTail)return;
        this.flushPendingPresentationStallHint();
        if(this.pendingPresentationStallHint)return;
        this.flushPendingPresentationProbe();
        this.flushPendingKeyFrameRequest();
        this.flushPendingQualityModeRequest();
      }
      if(channel.bufferedAmount>MAX_POINTER_BUFFER){
        channel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
        return;
      }
      this.pointerRateLimitBackoff.clearBackpressure(source);
      if(source==="pointer")this.relativePointer.resume();
      if(!this.pointerRateLimitBackoff.isBackpressured("input")&&!this.pointerRateLimitBackoff.isBackpressured("pointer")){
        this.pointer.resume();
        this.relativePointer.resume();
      }
      this.applyPointerPacing();this.pointer.flush();this.relativePointer.flush();
    }};
    if(source==="pointer")channel.onclose=()=>{if(!this.closed){this.clearReliablePointerTail();this.pointerRateLimitBackoff.clearBackpressure(source);this.relativePointer.discard();if(!this.pointerRateLimitBackoff.isBackpressured("input"))this.pointer.resume();this.applyPointerPacing();}};
  }
  private deliverInput(event:RemoteInputEvent):boolean{
    if(this.closed||!this.transportReady||this.inputChannel?.readyState!=="open")return false;
    if(!this.canSendRemoteInput(event))return false;
    if(this.displayEpoch>0)event={...event,payload:{...event.payload,displayEpoch:this.displayEpoch}};
    const pointerChannel=(event.type==="mouse_move"||event.type==="mouse_relative")&&this.pointerChannel?.readyState==="open"?this.pointerChannel:undefined;
    if(pointerChannel){
      if(pointerChannel.bufferedAmount>MAX_POINTER_BUFFER){
        this.pointerRateLimitBackoff.noteBackpressure("pointer");
        this.pointer.pause();this.relativePointer.pause();
        this.applyPointerPacing();
        return false;
      }
      try{
        pointerChannel.send(JSON.stringify({...event,sequence:++this.inputSequence}));
        if(event.type==="mouse_move")this.queueReliablePointerTail(event);
        return true;
      }
      catch{
        if(this.pointerChannel===pointerChannel){
          this.pointerChannel=undefined;
          try{pointerChannel.close();}catch{}
        }
        this.pointerRateLimitBackoff.clearBackpressure("pointer");
        this.applyPointerPacing();
        return this.deliverInput(event);
      }
    }else{
      if((event.type==="mouse_move"||event.type==="mouse_relative")&&this.inputChannel.bufferedAmount>MAX_POINTER_BUFFER){
        this.pointerRateLimitBackoff.noteBackpressure("input");
        if(event.type==="mouse_move")this.pointer.pause();
        else this.relativePointer.pause();
        this.applyPointerPacing();
        return false;
      }
      if(event.type==="release_all")return this.sendReleaseAll();
      return this.sendReliable({...event,sequence:++this.inputSequence});
    }
  }
  private sendReleaseAll(allowSuspended=false,reportFailure=true):boolean{
    const channel=this.inputChannel;
    if(this.closed||(!allowSuspended&&!this.transportReady)||channel?.readyState!=="open")return false;
    const congested=channel.bufferedAmount>MAX_INPUT_BUFFER;
    if(congested&&this.releaseReserveSentDuringBackpressure)return true;
    try{
      channel.send(JSON.stringify({type:"release_all",sessionToken:this.sessionToken,ts:Date.now(),sequence:++this.inputSequence}));
      this.releaseReserveSentDuringBackpressure=congested;
      if(congested)channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      return true;
    }catch{if(reportFailure)this.fail("input_channel_failed");return false;}
  }
  override close(){
    this.sendReleaseAll(true,false);
    this.pendingClipboardTextRequests.clear();
    this.manualFileTransfer?.close();
    this.manualFileTransfer=undefined;
    this.clipboardTextSupported=false;
    this.clearPendingKeyFrameRequest();
    this.pendingPresentationProbe=false;
    this.pendingPresentationStallHint=false;
    this.pendingQualityModeRequest=undefined;
    this.clearAutomaticQualityRetry();
    this.pendingAutomaticReceiveQuality=undefined;
    this.clearInteractiveInputHint();
    for(const display of this.remoteDisplaySlots.values())display.stream?.getTracks().forEach(track=>{if(track.readyState!=="ended")track.stop();});
    this.remoteDisplaySlots.clear();
    this.remoteDisplaySlotsByStream.clear();
    this.sharedDisplayPresentation.clear();
    this.latestSharedDisplayFrameRateProbeId=undefined;
    this.publishRemoteDisplayStreams();
    this.remoteVideoStream=undefined;
    this.remoteVideoTrack=undefined;
    this.remoteStreamlessTrack=undefined;
    this.pointerRateLimitBackoff.reset();
    this.clearReliablePointerTail();
    this.pointer.close();
    this.relativePointer.close();
    if(this.pingTimer!=null)window.clearInterval(this.pingTimer);
    if(this.telemetryTimer!=null)window.clearTimeout(this.telemetryTimer);
    super.close();
  }
  protected override onTransportSuspended(){
    this.manualFileTransfer?.suspend();
    this.clearPendingKeyFrameRequest();
    this.pendingPresentationProbe=false;
    this.pendingPresentationStallHint=false;
    this.clearAutomaticQualityRetry();
    this.pendingAutomaticReceiveQuality=undefined;
    this.clearInteractiveInputHint();
    this.remoteVideoUnavailable=true;
    this.remoteVideoAwaitingFreshFrame=true;
    this.requiredFrameCountAfter=this.latestPresentedFrameCount;
    this.requiredPlaybackFrameCountAfter=this.latestPlaybackFrameCount;
    this.telemetryGeneration++;
    if(this.telemetryTimer!=null)window.clearTimeout(this.telemetryTimer);
    this.telemetryTimer=undefined;
    this.statsSampler.reset();
    this.clearReliablePointerTail();
    this.pointerRateLimitBackoff.reset();
    this.pointer.discard();
    this.relativePointer.discard();
    this.pointer.resume();
    this.relativePointer.resume();
    this.applyPointerPacing();
    if(this.pingTimer!=null)window.clearInterval(this.pingTimer);
    this.pingTimer=undefined;
    this.heartbeat=undefined;
    this.callbacks.onRemoteAudioSource?.(null);
    this.callbacks.onRemoteAudioMuted?.(false);
    this.remoteVoiceSource=undefined;
    this.remoteVoiceMuted=false;
    this.lastKeyFrameRequestAt=undefined;
    this.lastManualKeyFrameRequestAt=undefined;
    this.latestCaptureTiming=undefined;
    this.latestRemoteSenderEncoding=undefined;
    this.latestRemoteSenderEncodingAt=0;
    this.latestReceiveFeedback=undefined;
    this.latestPresentationFps=undefined;
    this.latestPresentationFpsAt=0;
    this.lastPresentationFeedbackAt=0;
    this.receiveBufferPolicy.reset();
    const restoreAutomaticQuality=this.receiveQualityPolicy.reset();
    if(restoreAutomaticQuality)this.appliedAutomaticReceiveQuality=undefined;
    this.updateReceiveBuffer(this.confirmedGameVideo);
    this.callbacks.onRelayStatus?.("Unknown");
    this.callbacks.onLatency?.(null);
    this.callbacks.onTelemetry?.(null);
    if(this.inputChannel?.readyState==="open"){
      this.sendReleaseAll(true);
    }
  }
  protected override onTransportConnected(){
    if(this.inputChannel?.readyState==="open")this.startLatencyProbe();
    if(this.remoteVideoTrack&&this.remoteVideoUnavailable)this.requestKeyFrameForReceiveStall();
    this.startTelemetry();
  }
  protected override onInputChannelOpened(){
    if(!this.transportReady)return;
    if(!this.heartbeat)this.startLatencyProbe();
    if(this.remoteVideoTrack&&this.remoteVideoUnavailable)this.requestKeyFrameForReceiveStall();
  }
  protected override onTransportResumed(){
    this.remoteRestartGeneration=undefined;
    this.remoteRestartAnswerApplied=false;
    this.manualFileTransfer?.resume();
    this.clearReliablePointerTail();
    this.pointer.discard();
    this.relativePointer.discard();
    this.pointer.resume();
    this.relativePointer.resume();
    this.sendInput({type:"release_all",sessionToken:this.sessionToken,ts:Date.now()});
    if(this.presentationVisible&&this.remoteVideoTrack&&this.hasRequiredVideoProgress())
      this.setRemoteVideoAvailability(this.remoteVideoTrack,true,true);
    this.maybeAcknowledgeDisplaySwitch();
    if(this.desiredQuality&&this.qualitySupported){
      const restoreAutomaticQuality=this.desiredQuality==="auto"&&this.appliedAutomaticReceiveQuality==="economy";
      if(restoreAutomaticQuality){
        this.appliedAutomaticReceiveQuality=undefined;
        this.observeAutomaticQualityRequest("auto",performance.now());
      }else{
        const applied=this.sendQualityMode(this.desiredQuality);
        this.appliedAutomaticReceiveQuality=this.desiredQuality==="auto"&&applied?"auto":undefined;
      }
    }
    this.flushPendingQualityModeRequest();
    this.startLatencyProbe();
    this.requestKeyFrameForReceiveStall();
    this.startTelemetry();
  }
  private startLatencyProbe(){
    if(!this.transportReady||this.closed)return;
    if(this.pingTimer!=null)window.clearInterval(this.pingTimer);
    this.heartbeat=new HeartbeatTracker(performance.now());
    this.latestSharedDisplayFrameRateProbeId=undefined;
    const probe=()=>{
      if(this.closed)return;
      const now=performance.now();
      if(this.heartbeat!.expired(now)){this.fail("heartbeat_timeout");return;}
      this.sendPresentationProbe(now);
    };
    probe();
    this.pingTimer=window.setInterval(probe,HEARTBEAT_INTERVAL_MS);
  }
  private sendPresentationProbe(now:number){
    if(this.closed||!this.transportReady||!this.heartbeat)return;
    if(this.heartbeat.expired(now)){this.fail("heartbeat_timeout");return;}
    const channel=this.inputChannel;
    if(!channel||channel.readyState!=="open")return;
    if(channel.bufferedAmount>MAX_INPUT_BUFFER){
      this.pendingPresentationProbe=true;
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      return;
    }
    const presentationFps=this.presentationVisible&&this.latestPresentationFps!=null&&now-this.latestPresentationFpsAt<=REMOTE_PRESENTATION_RATE_MAX_AGE_MS?this.latestPresentationFps:undefined;
    const sharedDisplayPresentation=[...this.sharedDisplayPresentation.entries()]
      .filter(([slotId,sample])=>{
        const slot=this.remoteDisplaySlots.get(slotId);
        return slot?.stream?.id===sample.streamId&&(sample.displayEpoch===undefined||slot.displayEpoch===sample.displayEpoch)&&slot.stream.active!==false&&
          slot.stream.getVideoTracks().some(track=>track.readyState==="live")&&
          (sample.visible!==undefined||this.presentationVisible&&now>=sample.observedAt&&now-sample.observedAt<=REMOTE_PRESENTATION_RATE_MAX_AGE_MS);
      })
      .map(([slotId,sample])=>({slotId,sequence:sample.sequence,fps:sample.fps,
        ...(sample.visible!==undefined?{displayEpoch:sample.displayEpoch,visible:sample.visible}:{}),
        ...(sample.droppedFramePercent!==undefined?{droppedFramePercent:sample.droppedFramePercent}:{})}));
    const presentationTargetFps=presentationFps!=null?this.latestRemoteSenderEncoding?.targetFps:undefined;
    const receiveFeedback=this.latestReceiveFeedback&&now-this.latestReceiveFeedback.observedAt<=5_000?this.latestReceiveFeedback:undefined;
    const probeId=this.heartbeat.probe(now);
    const sent=this.sendControl({type:"ping",sessionToken:this.sessionToken,ts:Date.now(),probeId,presentationVisible:this.presentationVisible,displaySwitchVersion:1,clipboardTextVersion:this.callbacks.onClipboardText?2:undefined,fileTransferVersion:this.callbacks.onFileReceived?1:undefined,fileTransferBulkVersion:this.callbacks.onFileReceived?1:undefined,...(sharedDisplayPresentation.length?{sharedDisplayPresentation}:{}),...(presentationFps!=null&&presentationTargetFps!=null?{presentationFps,presentationTargetFps}:{}),...(receiveFeedback?{receiveJitterBufferMs:receiveFeedback.jitterBufferMs,receiveFreezeDelta:receiveFeedback.freezeDelta,receiveDroppedFramePercent:receiveFeedback.droppedFramePercent}: {})});
    if(sent){
      this.pendingPresentationProbe=false;
      channel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
    }else if(!this.closed&&channel.readyState==="open"&&channel.bufferedAmount>MAX_INPUT_BUFFER){
      this.pendingPresentationProbe=true;
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
    }
  }
  private flushPendingPresentationProbe():void {
    if(!this.pendingPresentationProbe)return;
    this.sendPresentationProbe(performance.now());
  }
  private requestKeyFrameForReceiveStall(manualRecovery=false):boolean {
    const now=performance.now();
    const heartbeat=this.heartbeat;
    const channel=this.inputChannel;
    if(!this.presentationVisible||!this.transportReady||!heartbeat||channel?.readyState!=="open"||
      (manualRecovery
        ? this.lastManualKeyFrameRequestAt!=null&&now-this.lastManualKeyFrameRequestAt<KEYFRAME_REQUEST_COOLDOWN_MS
        : this.lastKeyFrameRequestAt!=null&&now-this.lastKeyFrameRequestAt<KEYFRAME_REQUEST_COOLDOWN_MS))return false;
    if(this.pendingKeyFrameRequest){
      if(now<this.pendingKeyFrameRequest.expiresAt)return false;
      this.clearPendingKeyFrameRequest();
    }
    if(channel.bufferedAmount>MAX_INPUT_BUFFER){
      const pending:{expiresAt:number;timer?:number}={expiresAt:now+KEYFRAME_REQUEST_PENDING_TIMEOUT_MS};
      this.pendingKeyFrameRequest=pending;
      channel.bufferedAmountLowThreshold=MAX_INPUT_BUFFER;
      pending.timer=window.setTimeout(()=>{
        if(this.pendingKeyFrameRequest===pending)this.clearPendingKeyFrameRequest();
      },KEYFRAME_REQUEST_PENDING_TIMEOUT_MS);
      if(manualRecovery)this.lastManualKeyFrameRequestAt=now;
      if(channel.bufferedAmount<=MAX_INPUT_BUFFER)this.flushPendingKeyFrameRequest();
      return true;
    }
    const sent=this.sendKeyFrameRequest(heartbeat,now);
    if(sent&&manualRecovery)this.lastManualKeyFrameRequestAt=now;
    return sent;
  }
  private sendKeyFrameRequest(heartbeat:HeartbeatTracker,now:number):boolean {
    const targetFps=this.latestRemoteSenderEncoding?.targetFps;
    const presentationRecovery=targetFps!=null
      ? {presentationVisible:true,presentationFps:1,presentationTargetFps:targetFps}
      : {presentationVisible:true,presentationFps:1};
    if(this.sendControl({type:"ping",sessionToken:this.sessionToken,ts:Date.now(),probeId:heartbeat.probe(now),requestKeyFrame:true,clipboardTextVersion:this.callbacks.onClipboardText?2:undefined,fileTransferVersion:this.callbacks.onFileReceived?1:undefined,fileTransferBulkVersion:this.callbacks.onFileReceived?1:undefined,...presentationRecovery})){
      this.lastKeyFrameRequestAt=now;
      return true;
    }
    return false;
  }
  private flushPendingKeyFrameRequest():void {
    const pending=this.pendingKeyFrameRequest;
    if(!pending)return;
    const now=performance.now();
    if(now>=pending.expiresAt){this.clearPendingKeyFrameRequest();return;}
    const heartbeat=this.heartbeat;
    const channel=this.inputChannel;
    if(!this.presentationVisible||!this.transportReady||!heartbeat||channel?.readyState!=="open"||channel.bufferedAmount>MAX_INPUT_BUFFER)return;
    if(this.lastKeyFrameRequestAt!=null&&now-this.lastKeyFrameRequestAt<KEYFRAME_REQUEST_COOLDOWN_MS)return;
    this.clearPendingKeyFrameRequest();
    this.sendKeyFrameRequest(heartbeat,now);
  }
  private clearPendingKeyFrameRequest():void {
    const pending=this.pendingKeyFrameRequest;
    this.pendingKeyFrameRequest=undefined;
    if(pending?.timer!=null)window.clearTimeout(pending.timer);
    if(pending&&this.inputChannel?.readyState==="open")this.inputChannel.bufferedAmountLowThreshold=MAX_POINTER_BUFFER/2;
  }
  private startTelemetry(){
    if(this.closed||!this.presentationVisible||!this.transportReady||!this.pc||this.pc.connectionState!=="connected")return;
    const generation=this.telemetryGeneration;
    const pc=this.pc;
    const isCurrent=()=>!this.closed&&generation===this.telemetryGeneration&&this.transportReady&&this.pc===pc&&pc.connectionState==="connected";
    let hasPublishedStats=false;
    const sample=async()=>{
      if(!isCurrent())return;
      const track=this.remoteVideoTrack;
      if(!track){
        this.telemetryTimer=window.setTimeout(()=>void sample(),2_000);
        return;
      }
      const receiver=this.videoReceiver;
      const matchesCurrentVideo=()=>isCurrent()&&track===this.remoteVideoTrack&&receiver===this.videoReceiver;
      let receiverScopedStats=false;
      try{
        let stats:RTCStatsReport;
        if(receiver&&typeof receiver.getStats==="function"){
          try{stats=await readStatsWithTimeout(receiver,()=>receiver.getStats(),STATS_READ_TIMEOUT_MS);receiverScopedStats=true;}
          catch{
            if(!matchesCurrentVideo())return;
            stats=await readStatsWithTimeout(pc,()=>pc.getStats(),STATS_READ_TIMEOUT_MS);
          }
        }else stats=await readStatsWithTimeout(pc,()=>pc.getStats(),STATS_READ_TIMEOUT_MS);
        if(!matchesCurrentVideo())return;
        if(!receiverScopedStats)this.statsSampler.reset();
        const telemetry=this.statsSampler.sample(stats,"receive");
        const receiveFeedback=normalizeRemoteReceiveFeedback(telemetry.jitterBufferMs,telemetry.freezeDelta,telemetry.droppedFramePercent);
        if(this.presentationVisible&&receiveFeedback)this.latestReceiveFeedback={...receiveFeedback,observedAt:performance.now()};
        telemetry.captureTiming=this.latestCaptureTiming;
        const streamArrivedWithoutDecode=receiverScopedStats&&!!track&&track===this.remoteVideoTrack&&
          telemetry.fps===0&&telemetry.bitrateKbps!=null&&telemetry.bitrateKbps>0;
        if(receiverScopedStats&&track&&track===this.remoteVideoTrack){
          if((telemetry.freezeDelta!=null&&telemetry.freezeDelta>0)||streamArrivedWithoutDecode){
            this.setRemoteVideoAvailability(track,false);
            this.requestKeyFrameForReceiveStall();
          }
        }
        if(this.latestRemoteSenderEncoding&&performance.now()-this.latestRemoteSenderEncodingAt<=5_000){
          telemetry.remoteTargetFps=this.latestRemoteSenderEncoding.targetFps;
          telemetry.remoteTargetBitrateKbps=this.latestRemoteSenderEncoding.targetBitrateKbps;
          telemetry.remoteAppliedBitrateKbps=this.latestRemoteSenderEncoding.appliedBitrateKbps;
          telemetry.remoteEncoderTargetKbps=this.latestRemoteSenderEncoding.encoderTargetKbps;
          telemetry.remoteEncoderTargetRatioPercent=this.latestRemoteSenderEncoding.encoderTargetRatioPercent;
          telemetry.remoteAdaptiveBitratePressure=this.latestRemoteSenderEncoding.adaptiveBitratePressure;
          if(this.latestRemoteSenderEncoding.sendQueueMs!==undefined)telemetry.remoteSendQueueMs=this.latestRemoteSenderEncoding.sendQueueMs;
          if(this.latestRemoteSenderEncoding.receiveJitterBufferMs!==undefined)telemetry.remoteReceiveJitterBufferMs=this.latestRemoteSenderEncoding.receiveJitterBufferMs;
          if(this.latestRemoteSenderEncoding.receiveFreezeDelta!==undefined)telemetry.remoteReceiveFreezeDelta=this.latestRemoteSenderEncoding.receiveFreezeDelta;
          if(this.latestRemoteSenderEncoding.receiveDroppedFramePercent!==undefined)telemetry.remoteReceiveDroppedFramePercent=this.latestRemoteSenderEncoding.receiveDroppedFramePercent;
        }
        if(this.presentationVisible)this.receiveBufferPolicy.observe(telemetry);
        telemetry.jitterBufferTargetMs=this.updateReceiveBuffer(this.confirmedGameVideo);
        if(this.presentationVisible&&this.desiredQuality==="auto"&&this.qualitySupported){
          const automaticMode=this.receiveQualityPolicy.observe({
            ...telemetry,
            presentationFps:this.presentationVisible&&streamArrivedWithoutDecode?0:undefined,
            presentationTargetFps:telemetry.remoteTargetFps,
            streamArrivedWithoutDecode,
          });
          this.observeAutomaticQualityRequest(automaticMode,performance.now());
        }
        hasPublishedStats=true;
        this.callbacks.onRelayStatus?.(telemetry.route);this.callbacks.onTelemetry?.(telemetry);
      }catch{
        if(matchesCurrentVideo()&&hasPublishedStats){
          hasPublishedStats=false;
          this.statsSampler.reset();
          this.latestReceiveFeedback=undefined;
          this.callbacks.onTelemetry?.(null);
        }
      }finally{if(isCurrent())this.telemetryTimer=window.setTimeout(()=>void sample(),2_000);}
    };
    this.telemetryTimer=window.setTimeout(()=>{this.telemetryTimer=undefined;void sample();},2_000);
  }
}
