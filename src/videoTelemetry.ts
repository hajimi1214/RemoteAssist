import { connectionRouteDetails, connectionSample } from "./connectionQuality.ts";
import type { ConnectionSample, IceCandidateType } from "./connectionQuality.ts";
import type { CaptureTimingSummary } from "./captureTiming.ts";
import type { VideoPresentationSummary } from "./videoPresentation.ts";
import type { AdaptiveBitratePressure } from "./adaptiveBitratePressure.ts";

export interface VideoTelemetry {
  direction: "send" | "receive";
  route: "P2P" | "TURN Relay" | "Unknown";
  localCandidateType?: IceCandidateType;
  remoteCandidateType?: IceCandidateType;
  localProtocol?: "udp" | "tcp";
  remoteProtocol?: "udp" | "tcp";
  relayProtocol?: "udp" | "tcp" | "tls";
  captureTiming?: CaptureTimingSummary;
  presentation?: VideoPresentationSummary;
  codec?: string;
  codecProfileLevel?: string;
  encoderImplementation?: string;
  encoderPowerEfficient?: boolean;
  encoderObservationChanged?: boolean;
  encoderObservationChanges?: number;
  decoderImplementation?: string;
  decoderPowerEfficient?: boolean;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  appliedBitrateKbps?: number;
  packetLossPercent?: number;
  remotePacketLossPercent?: number;
  remoteJitterMs?: number;
  jitterMs?: number;
  rttMs?: number;
  qualityLimitation?: string;
  freezes?: number;
  freezeDelta?: number;
  encodeMs?: number;
  decodeMs?: number;
  jitterBufferMs?: number;
  jitterBufferTargetMs?: number;
  framesDropped?: number;
  droppedFramePercent?: number;
  sendQueueMs?: number;
  /** Time from the controller's connect request to the first presented video frame. */
  connectToFirstPresentedFrameMs?: number;
  /** The first frame was observed through playback-progress fallback, not a frame callback. */
  firstFrameTimingFallback?: boolean;
  /** Configured upper bounds, distinct from observed FPS/throughput. */
  targetFps?: number;
  targetBitrateKbps?: number;
  /** Browser encoder's current target estimate, when exposed by getStats. */
  encoderTargetKbps?: number;
  /** Browser encoder target as a percentage of the active configured ceiling. */
  encoderTargetRatioPercent?: number;
  adaptiveBitratePressure?: AdaptiveBitratePressure;
  remoteTargetBitrateKbps?: number;
  remoteAppliedBitrateKbps?: number;
  remoteTargetFps?: number;
  remoteEncoderTargetKbps?: number;
  remoteEncoderTargetRatioPercent?: number;
  remoteAdaptiveBitratePressure?: AdaptiveBitratePressure;
  remoteSendQueueMs?: number;
  remoteReceiveJitterBufferMs?: number;
  remoteReceiveFreezeDelta?: number;
  remoteReceiveDroppedFramePercent?: number;
  qualityMode?: "auto" | "sharp" | "smooth" | "economy" | "game";
}

interface Counters { timestamp: number; bytes: number; frames?: number; received?: number; lost?: number; processingTime?: number; bufferDelay?: number; bufferCount?: number; dropped?: number; freezes?: number; sendDelay?: number; sent?: number }
interface RemoteInboundCounters { timestamp:number; packetsReceived:number; packetsLost:number }
type VideoDirection = VideoTelemetry["direction"];
function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function counter(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function dimension(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function h264ProfileLevel(fmtp: string): string | undefined {
  const values=fmtp.split(";").map(parameter=>{
    const separator=parameter.indexOf("=");
    return separator<0?undefined:{name:parameter.slice(0,separator).trim().toLowerCase(),value:parameter.slice(separator+1).trim().toLowerCase()};
  }).filter((parameter):parameter is {name:string;value:string}=>parameter?.name==="profile-level-id");
  if(values.length!==1||! /^[0-9a-f]{6}$/.test(values[0]!.value))return undefined;
  const value=values[0]!.value;
  return value+" · level_idc "+Number.parseInt(value.slice(4),16);
}

const MAX_STATS_INTERVAL_MS = 10_000;

// Store counters only, never addresses, SDP, video frames, or input contents.
export class VideoStatsSampler {
  private previous: Record<VideoDirection, Map<string, Counters>> = { send: new Map(), receive: new Map() };
  private next: Record<VideoDirection, Map<string, Counters>> = { send: new Map(), receive: new Map() };
  private previousRemoteInbound = new Map<string, RemoteInboundCounters>();
  private nextRemoteInbound = new Map<string, RemoteInboundCounters>();
  private previousEncoderObservation?: { codec?: string; codecProfileLevel?: string; implementation?: string; powerEfficient?: boolean };
  private encoderObservationChanges = 0;
  private lastSampleTimestamp = new Map<VideoDirection, number>();

  private clearBaseline(direction: VideoDirection): void {
    this.previous[direction].clear();
    this.next[direction].clear();
    if (direction === "send") {
      this.previousRemoteInbound.clear();
      this.nextRemoteInbound.clear();
      this.previousEncoderObservation = undefined;
      this.encoderObservationChanges = 0;
    }
  }

  reset(): void {
    this.clearBaseline("send");
    this.clearBaseline("receive");
    this.lastSampleTimestamp.clear();
  }

  sample(
    stats: RTCStatsReport,
    direction: "send" | "receive",
    network: ConnectionSample = connectionSample(stats),
    route: ReturnType<typeof connectionRouteDetails> = connectionRouteDetails(stats),
  ): VideoTelemetry {
    const result: VideoTelemetry = { direction, ...route };
    const previous = this.previous[direction];
    const next = this.next[direction];
    let latestRtpTimestamp: number | undefined;
    let rtpTimestampMovedBackwards = false;
    stats.forEach(report => {
      if (report.type !== (direction === "send" ? "outbound-rtp" : "inbound-rtp") &&
        !(direction === "send" && report.type === "remote-inbound-rtp")) return;
      if ((report.kind ?? report.mediaType) !== "video") return;
      const timestamp = numeric(report.timestamp);
      const before = previous.get(report.id);
      if (report.type !== "remote-inbound-rtp" && timestamp !== undefined && before && timestamp <= before.timestamp) rtpTimestampMovedBackwards = true;
      if (report.type !== "remote-inbound-rtp" && timestamp !== undefined &&
        (latestRtpTimestamp === undefined || timestamp > latestRtpTimestamp)) latestRtpTimestamp = timestamp;
    });
    const previousTimestamp = this.lastSampleTimestamp.get(direction);
    if (latestRtpTimestamp !== undefined) {
      const timelineMovedBackwards = previousTimestamp !== undefined && latestRtpTimestamp < previousTimestamp;
      const statsGapExceeded = previousTimestamp !== undefined && latestRtpTimestamp - previousTimestamp > MAX_STATS_INTERVAL_MS;
      if (rtpTimestampMovedBackwards || timelineMovedBackwards || statsGapExceeded) this.clearBaseline(direction);
      this.lastSampleTimestamp.set(direction, latestRtpTimestamp);
    }
    result.rttMs = numeric(network.rttMs);
    if(direction==="send")result.qualityLimitation=network.qualityLimitationReason;
    next.clear();
    const nextRemoteInbound = this.nextRemoteInbound;
    nextRemoteInbound.clear();
    let bitrate = 0; let measuredBitrate = false;
    let fps = 0; let measuredFps = false;
    let lost = 0; let received = 0; let measuredLoss = false;
    let processingTime=0; let processedFrames=0; let bufferDelay=0; let bufferCount=0; let dropped=0; let measuredDropped=false;
    let sendDelay=0;let sent=0;let sendQueueReportCount=0;let invalidSendQueue=false;let encoderTarget=0;let measuredTarget=false;
    let encodedFramesForDropRate=0;let droppedFramesForDropRate=0;let invalidDropRate=false;
    let videoReportCount=0;let dropRateReportCount=0;
    let receiveVideoReportCount=0;let freezeDeltaReports=0;let freezeDelta=0;let invalidFreezeDelta=false;
    let remoteInboundReportCount=0;let validRemoteInboundReports=0;let intervalRemoteReceived=0;let intervalRemoteLost=0;let invalidRemoteInbound=false;
    let remoteJitterMs:number|undefined;
    let encoderEfficiencyObservation: boolean | undefined;
    let decoderEfficiencyObservation: boolean | undefined;
    let encoderEfficiencyConflict = false;
    let decoderEfficiencyConflict = false;
    let codecObservation: string | undefined;
    let codecProfileLevelObservation: string | undefined;
    let codecProfileLevelConflict = false;
    let encoderImplementationObservation: string | undefined;
    let decoderImplementationObservation: string | undefined;
    let codecConflict = false;
    let encoderImplementationConflict = false;
    let decoderImplementationConflict = false;
    stats.forEach((report) => {
      if(direction==="send"&&report.type==="remote-inbound-rtp"&&(report.kind??report.mediaType)==="video") {
        remoteInboundReportCount++;
        const timestamp=numeric(report.timestamp),packetsReceived=counter(report.packetsReceived),packetsLost=report.packetsLost;
        if(typeof report.id!=="string"||report.id.length===0||timestamp==null||packetsReceived==null||!Number.isSafeInteger(packetsLost)||packetsLost<0){invalidRemoteInbound=true;return;}
        const current={timestamp,packetsReceived,packetsLost};
        const before=this.previousRemoteInbound.get(report.id);
        if(before&&timestamp<=before.timestamp){nextRemoteInbound.set(report.id,before);invalidRemoteInbound=true;return;}
        nextRemoteInbound.set(report.id,current);
        const remoteJitter=numeric(report.jitter);
        const monotonic=before===undefined||packetsReceived>=before.packetsReceived&&packetsLost>=before.packetsLost;
        if(monotonic&&remoteJitter!==undefined&&remoteJitter<=10)remoteJitterMs=Math.max(remoteJitterMs??0,remoteJitter*1000);
        if(!before)return;
        if(!monotonic){invalidRemoteInbound=true;return;}
        intervalRemoteReceived+=packetsReceived-before.packetsReceived;
        intervalRemoteLost+=packetsLost-before.packetsLost;
        validRemoteInboundReports++;
        return;
      }
      if (report.type !== (direction === "send" ? "outbound-rtp" : "inbound-rtp") || (report.kind ?? report.mediaType) !== "video") return;
      videoReportCount++;
      if(direction==="receive")receiveVideoReportCount++;
      const bytes = counter(direction === "send" ? report.bytesSent : report.bytesReceived);
      const timestamp = numeric(report.timestamp);
      if (bytes == null || timestamp == null) { if(direction==="send")invalidDropRate=true; return; }
      const current: Counters = {
        timestamp, bytes, frames: counter(direction === "send" ? report.framesEncoded : report.framesDecoded),
        received: counter(report.packetsReceived), lost: counter(report.packetsLost),
        processingTime: numeric(direction === "send" ? report.totalEncodeTime : report.totalDecodeTime),
        bufferDelay: numeric(report.jitterBufferDelay), bufferCount: counter(report.jitterBufferEmittedCount),
        dropped: counter(report.framesDropped),
        freezes: counter(report.freezeCount),
        sendDelay:numeric(report.totalPacketSendDelay),sent:counter(report.packetsSent)
      };
      next.set(report.id, current);
      const before = previous.get(report.id);
      const elapsed = before ? timestamp - before.timestamp : 0;
      if(direction==="send"){
        if(!before||elapsed<=0||current.sendDelay==null||before.sendDelay==null||current.sent==null||before.sent==null||
          current.sendDelay<before.sendDelay||current.sent<before.sent||(current.sent===before.sent&&current.sendDelay!==before.sendDelay)){
          invalidSendQueue=true;
        }else{
          sendQueueReportCount++;
          if(current.sent>before.sent){sendDelay+=current.sendDelay-before.sendDelay;sent+=current.sent-before.sent;}
        }
      }
      if (before && elapsed > 0 && bytes >= before.bytes) {
        if(direction==="receive") {
          if(current.freezes!=null&&before.freezes!=null&&current.freezes>=before.freezes) {
            freezeDelta+=current.freezes-before.freezes;
            freezeDeltaReports++;
          } else if(current.freezes!=null||before.freezes!=null) invalidFreezeDelta=true;
        }
        if(current.frames!=null&&before.frames!=null&&current.frames>=before.frames&&current.dropped!=null&&before.dropped!=null&&current.dropped>=before.dropped) {
          encodedFramesForDropRate+=current.frames-before.frames;
          droppedFramesForDropRate+=current.dropped-before.dropped;
          dropRateReportCount++;
        } else if(current.frames!=null||current.dropped!=null||before.frames!=null||before.dropped!=null) invalidDropRate=true;
        bitrate += (bytes-before.bytes)*8/elapsed;
        measuredBitrate = true;
        if (current.frames != null && before.frames != null && current.frames >= before.frames) {
          fps = Math.max(fps,(current.frames-before.frames)*1000/elapsed); measuredFps = true;
          if(current.processingTime!=null&&before.processingTime!=null&&current.processingTime>=before.processingTime&&current.frames>before.frames){
            processingTime+=current.processingTime-before.processingTime; processedFrames+=current.frames-before.frames;
          }
        }
        if (current.received != null && before.received != null && current.lost != null && before.lost != null && current.received >= before.received && current.lost >= before.lost) {
          received += current.received-before.received; lost += current.lost-before.lost; measuredLoss=true;
        }
        if(current.bufferDelay!=null&&before.bufferDelay!=null&&current.bufferCount!=null&&before.bufferCount!=null&&current.bufferDelay>=before.bufferDelay&&current.bufferCount>before.bufferCount){
          bufferDelay+=current.bufferDelay-before.bufferDelay;bufferCount+=current.bufferCount-before.bufferCount;
        }
        if(current.dropped!=null&&before.dropped!=null&&current.dropped>=before.dropped){dropped+=current.dropped-before.dropped;measuredDropped=true;}
      }
      const width = dimension(report.frameWidth); const height = dimension(report.frameHeight);
      if (width && height && width*height > (result.width??0)*(result.height??0)) { result.width=width; result.height=height; }
      const codec=report.codecId?stats.get(report.codecId):undefined;
      if (typeof codec?.mimeType === "string") {
        const name=codec.mimeType.replace(/^video\//i,"");
        if(/^[A-Za-z0-9._+-]{1,24}$/.test(name)) {
          if(codecObservation===undefined)codecObservation=name;
          else if(codecObservation!==name)codecConflict=true;
        }
        if(codec.mimeType.trim().toLowerCase()==="video/h264") {
          const profileLevel=typeof codec.sdpFmtpLine==="string"?h264ProfileLevel(codec.sdpFmtpLine):undefined;
          if(profileLevel===undefined)codecProfileLevelConflict=true;
          else if(codecProfileLevelObservation===undefined)codecProfileLevelObservation=profileLevel;
          else if(codecProfileLevelObservation!==profileLevel)codecProfileLevelConflict=true;
        }
      }
      const implementation=direction==="send"?report.encoderImplementation:report.decoderImplementation;
      if(typeof implementation==="string"&&implementation.length>0){
        const value=/^[A-Za-z0-9][A-Za-z0-9 .()_+/-]{0,79}$/.test(implementation)
          ? implementation
          : "browser-reported implementation (details omitted)";
        if(direction==="send") {
          if(encoderImplementationObservation===undefined)encoderImplementationObservation=value;
          else if(encoderImplementationObservation!==value)encoderImplementationConflict=true;
        } else {
          if(decoderImplementationObservation===undefined)decoderImplementationObservation=value;
          else if(decoderImplementationObservation!==value)decoderImplementationConflict=true;
        }
      }
      const powerEfficientEncoder=(report as RTCStats & { powerEfficientEncoder?: unknown }).powerEfficientEncoder;
      if(direction==="send"&&typeof powerEfficientEncoder==="boolean") {
        if(encoderEfficiencyObservation===undefined)encoderEfficiencyObservation=powerEfficientEncoder;
        else if(encoderEfficiencyObservation!==powerEfficientEncoder)encoderEfficiencyConflict=true;
      }
      const powerEfficientDecoder=(report as RTCStats & { powerEfficientDecoder?: unknown }).powerEfficientDecoder;
      if(direction==="receive"&&typeof powerEfficientDecoder==="boolean") {
        if(decoderEfficiencyObservation===undefined)decoderEfficiencyObservation=powerEfficientDecoder;
        else if(decoderEfficiencyObservation!==powerEfficientDecoder)decoderEfficiencyConflict=true;
      }
      const jitter=numeric(report.jitter); if(jitter!=null) result.jitterMs=jitter*1000;
      const freezes=numeric(report.freezeCount); if(freezes!=null) result.freezes=freezes;
      const target=numeric(report.targetBitrate);if(target!=null){encoderTarget+=target;measuredTarget=true;}
    });
    if(direction==="send"){
      const previousRemoteInbound=this.previousRemoteInbound;
      this.previousRemoteInbound=nextRemoteInbound;
      this.nextRemoteInbound=previousRemoteInbound;
    }
    if(direction==="send"){
      if(codecObservation!==undefined&&!codecConflict)result.codec=codecObservation;
      if(encoderImplementationObservation!==undefined&&!encoderImplementationConflict)result.encoderImplementation=encoderImplementationObservation;
      if(encoderEfficiencyObservation!==undefined&&!encoderEfficiencyConflict)result.encoderPowerEfficient=encoderEfficiencyObservation;
      if(remoteJitterMs!==undefined)result.remoteJitterMs=Math.round(remoteJitterMs*10)/10;
      const previous=this.previousEncoderObservation;
      if(codecProfileLevelObservation!==undefined&&!codecProfileLevelConflict)result.codecProfileLevel=codecProfileLevelObservation;
      const codec=result.codec,codecProfileLevel=result.codecProfileLevel,implementation=result.encoderImplementation,powerEfficient=result.encoderPowerEfficient;
      const hasObservation=codec!==undefined||codecProfileLevel!==undefined||implementation!==undefined||powerEfficient!==undefined;
      if(hasObservation){
        if(previous){
          result.encoderObservationChanged=
            (codec!==undefined&&previous.codec!==undefined&&codec!==previous.codec)||
            (codecProfileLevel!==undefined&&previous.codecProfileLevel!==undefined&&codecProfileLevel!==previous.codecProfileLevel)||
            (implementation!==undefined&&previous.implementation!==undefined&&implementation!==previous.implementation)||
            (powerEfficient!==undefined&&previous.powerEfficient!==undefined&&powerEfficient!==previous.powerEfficient);
          if(result.encoderObservationChanged)this.encoderObservationChanges++;
        }
        this.previousEncoderObservation={
          codec:codec??previous?.codec,
          codecProfileLevel:codecProfileLevel??previous?.codecProfileLevel,
          implementation:implementation??previous?.implementation,
          powerEfficient:powerEfficient??previous?.powerEfficient,
        };
        result.encoderObservationChanges=this.encoderObservationChanges;
      }
    }
    if(direction==="receive"){
      if(codecObservation!==undefined&&!codecConflict)result.codec=codecObservation;
      if(codecProfileLevelObservation!==undefined&&!codecProfileLevelConflict)result.codecProfileLevel=codecProfileLevelObservation;
      if(decoderImplementationObservation!==undefined&&!decoderImplementationConflict)result.decoderImplementation=decoderImplementationObservation;
    }
    if(direction==="receive"&&decoderEfficiencyObservation!==undefined&&!decoderEfficiencyConflict)result.decoderPowerEfficient=decoderEfficiencyObservation;
    this.previous[direction]=next;
    this.next[direction]=previous;
    if(measuredBitrate)result.bitrateKbps=Math.round(bitrate);
    if(measuredFps)result.fps=Math.round(fps*10)/10;
    if(measuredLoss && received+lost>0)result.packetLossPercent=Math.round(1000*lost/(received+lost))/10;
    if(direction==="send"&&!invalidRemoteInbound&&remoteInboundReportCount>0&&validRemoteInboundReports===remoteInboundReportCount&&intervalRemoteReceived+intervalRemoteLost>=10){
      result.remotePacketLossPercent=Math.round(1000*intervalRemoteLost/(intervalRemoteReceived+intervalRemoteLost))/10;
    }
    if(processedFrames>0)result[direction === "send" ? "encodeMs" : "decodeMs"]=Math.round(processingTime*10000/processedFrames)/10;
    if(bufferCount>0)result.jitterBufferMs=Math.round(bufferDelay*10000/bufferCount)/10;
    if(measuredDropped)result.framesDropped=dropped;
    if(sent>0&&!invalidSendQueue&&sendQueueReportCount===videoReportCount)result.sendQueueMs=Math.round(sendDelay*10000/sent)/10;
    if(measuredTarget)result.encoderTargetKbps=Math.round(encoderTarget/1000);
    if(direction==="receive"&&!invalidFreezeDelta&&receiveVideoReportCount>0&&freezeDeltaReports===receiveVideoReportCount)result.freezeDelta=freezeDelta;
    const dropRateAttempts=encodedFramesForDropRate+droppedFramesForDropRate;
    if(!invalidDropRate&&videoReportCount>0&&dropRateReportCount===videoReportCount&&dropRateAttempts>=10) {
      result.droppedFramePercent=Math.round(1000*droppedFramesForDropRate/dropRateAttempts)/10;
    }
    return result;
  }
}
