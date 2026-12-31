import assert from "node:assert/strict";
import test from "node:test";
import { VideoStatsSampler } from "./videoTelemetry.ts";

function report(timestamp: number, bytes: number, frames: number, received: number, lost: number, id="video") {
  return new Map([[id,{id,type:"inbound-rtp",kind:"video",timestamp,bytesReceived:bytes,framesDecoded:frames,packetsReceived:received,packetsLost:lost,frameWidth:1920,frameHeight:1080,codecId:"codec",jitter:.012,freezeCount:1}],
    ["codec",{id:"codec",type:"codec",mimeType:"video/VP8"}]]) as unknown as RTCStatsReport;
}
test("computes interval bitrate fps and loss instead of cumulative percentages",()=>{
  const sampler=new VideoStatsSampler();
  assert.equal(sampler.sample(report(1000,100000,30,100,0),"receive").bitrateKbps,undefined);
  const measured=sampler.sample(report(3000,600000,80,290,10),"receive");
  assert.equal(measured.bitrateKbps,2000); assert.equal(measured.fps,25); assert.equal(measured.packetLossPercent,5);
  assert.equal(measured.jitterMs,12);assert.equal(measured.codec,"VP8");assert.equal(measured.width,1920);
});
test("accepts previously computed network and route samples",()=>{
  const sampler=new VideoStatsSampler();
  const measured=sampler.sample(report(1000,100000,30,100,0),"receive",{rttMs:37},{route:"TURN Relay"});
  assert.equal(measured.rttMs,37);
  assert.equal(measured.route,"TURN Relay");
});
test("counter reset or source replacement does not produce negative bitrate/fps",()=>{
  const sampler=new VideoStatsSampler();sampler.sample(report(1000,90000,30,100,10),"receive");
  assert.equal(sampler.sample(report(2000,200,1,2,0),"receive").bitrateKbps,undefined);
  assert.equal(sampler.sample(report(3000,100,0,0,0,"new-video"),"receive").fps,undefined);
});
test("static desktop reports zero rate without inferring failure or loss",()=>{
  const sampler=new VideoStatsSampler();sampler.sample(report(1000,90000,30,100,10),"receive");
  const measured=sampler.sample(report(3000,90000,30,100,10),"receive");
  assert.equal(measured.bitrateKbps,0);assert.equal(measured.fps,0);assert.equal(measured.packetLossPercent,undefined);
});

test("derives decode and jitter-buffer time from matching interval counters",()=>{
  const sampler=new VideoStatsSampler();
  const first=report(1000,100,10,10,0);Object.assign(first.get("video")!,{totalDecodeTime:.1,jitterBufferDelay:.5,jitterBufferEmittedCount:10,framesDropped:2});
  sampler.sample(first,"receive");
  const second=report(3000,10000,30,30,0);Object.assign(second.get("video")!,{totalDecodeTime:.14,jitterBufferDelay:.9,jitterBufferEmittedCount:30,framesDropped:5,freezeCount:3});
  const sample=sampler.sample(second,"receive");assert.equal(sample.decodeMs,2);assert.equal(sample.jitterBufferMs,20);assert.equal(sample.framesDropped,3);assert.equal(sample.freezeDelta,2);
});

test("freeze counter resets and missing baselines remain unavailable",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,freezeCount?:number)=>new Map([["video",{id:"video",type:"inbound-rtp",kind:"video",timestamp,bytesReceived:timestamp,freezeCount}]]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1000,2),"receive").freezeDelta,undefined);
  assert.equal(sampler.sample(make(2000,1),"receive").freezeDelta,undefined,"a reset counter cannot become a negative or new freeze delta");
  assert.equal(sampler.sample(make(3000),"receive").freezeDelta,undefined,"a missing counter remains unknown");
});

test("derives receive dropped-frame percentage only from monotonic decoded and dropped counters",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,decoded:number,dropped:number)=>new Map([["video",{id:"video",type:"inbound-rtp",kind:"video",timestamp,bytesReceived:timestamp,framesDecoded:decoded,framesDropped:dropped}]]) as unknown as RTCStatsReport;
  sampler.sample(make(1000,30,0),"receive");
  assert.equal(sampler.sample(make(2500,42,6),"receive").droppedFramePercent,33.3);
  assert.equal(sampler.sample(make(4000,8,1),"receive").droppedFramePercent,undefined,"counter resets do not create a drop ratio");
});

test("derives sender packet-queue time separately from encode time",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,bytes:number,frames:number,time:number,packets:number,delay:number)=>new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp,bytesSent:bytes,framesEncoded:frames,totalEncodeTime:time,packetsSent:packets,totalPacketSendDelay:delay}]]) as unknown as RTCStatsReport;
  sampler.sample(make(1000,10000,10,.03,100,.4),"send");
  const result=sampler.sample(make(3000,40000,30,.11,300,1.4),"send");
  assert.equal(result.encodeMs,4);assert.equal(result.sendQueueMs,5);
});

test("derives a bounded dropped-frame rate from matching sender counter windows",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,encoded:number,dropped:number)=>new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded:encoded,framesDropped:dropped}]]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1000,30,0),"send").droppedFramePercent,undefined);
  assert.equal(sampler.sample(make(2500,48,12),"send").droppedFramePercent,40);
  assert.equal(sampler.sample(make(4000,10,1),"send").droppedFramePercent,undefined,"counter resets do not produce a pressure ratio");
  const missing=new VideoStatsSampler();
  missing.sample(make(1000,30,0),"send");
  const withoutDropped=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:2500,bytesSent:2500,framesEncoded:48}]]) as unknown as RTCStatsReport;
  assert.equal(missing.sample(withoutDropped,"send").droppedFramePercent,undefined,"missing counters remain unknown");
});

test("fractional media counters do not manufacture FPS or drop-rate evidence",()=>{
  const make=(timestamp:number,decoded:number,dropped:number)=>new Map([["video",{id:"video",type:"inbound-rtp",kind:"video",timestamp,bytesReceived:timestamp,framesDecoded:decoded,framesDropped:dropped}]]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  sampler.sample(make(1000,30,0),"receive");
  const sample=sampler.sample(make(2000,30.5,1),"receive");
  assert.equal(sample.fps,undefined);
  assert.equal(sample.droppedFramePercent,undefined);
});

test("fractional byte counters do not manufacture bitrate evidence",()=>{
  const make=(timestamp:number,bytes:number)=>new Map([["video",{id:"video",type:"inbound-rtp",kind:"video",timestamp,bytesReceived:bytes,framesDecoded:30}]]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  sampler.sample(make(1000,100),"receive");
  assert.equal(sampler.sample(make(2000,200.5),"receive").bitrateKbps,undefined);
});

test("fractional video dimensions do not pollute reported resolution",()=>{
  const make=(width:number,height:number)=>new Map([["video",{id:"video",type:"inbound-rtp",kind:"video",timestamp:1000,bytesReceived:100,framesDecoded:1,frameWidth:width,frameHeight:height}]]) as unknown as RTCStatsReport;
  const sample=new VideoStatsSampler().sample(make(1920.5,1080),"receive");
  assert.equal(sample.width,undefined);
  assert.equal(sample.height,undefined);
});

test("derives sender-side remote packet loss from matching RTCP counter deltas",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,received:number,lost:number)=>new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded:timestamp}],
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:received,packetsLost:lost}],
  ]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1000,100,0),"send").remotePacketLossPercent,undefined,"the first receiver report establishes a baseline");
  assert.equal(sampler.sample(make(2500,190,10),"send").remotePacketLossPercent,10);
  assert.equal(sampler.sample(make(4000,2,0),"send").remotePacketLossPercent,undefined,"counter reset cannot produce an artificial loss rate");
});

test("rejects fractional remote inbound packet counters",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,received:number)=>new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded:timestamp}],
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:received,packetsLost:0}],
  ]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1000,100),"send").remotePacketLossPercent,undefined);
  assert.equal(sampler.sample(make(2500,190.5),"send").remotePacketLossPercent,undefined);
});

test("rejects remote inbound reports without a stable stats id",()=>{
  const sampler=new VideoStatsSampler();
  const first=new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp:1000,bytesSent:1000,framesEncoded:10}],
    ["remote",{type:"remote-inbound-rtp",kind:"video",timestamp:1000,packetsReceived:100,packetsLost:0}],
  ]) as unknown as RTCStatsReport;
  const second=new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp:2500,bytesSent:3000,framesEncoded:30}],
    ["remote",{type:"remote-inbound-rtp",kind:"video",timestamp:2500,packetsReceived:190,packetsLost:10}],
  ]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(first,"send").remotePacketLossPercent,undefined);
  assert.equal(sampler.sample(second,"send").remotePacketLossPercent,undefined);
});

test("rejects negative remote inbound loss counters",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,lost:number)=>new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded:timestamp}],
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:100,packetsLost:lost}],
  ]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1000,0),"send").remotePacketLossPercent,undefined);
  assert.equal(sampler.sample(make(2500,-1),"send").remotePacketLossPercent,undefined);
});

test("reports the maximum valid remote inbound video jitter in milliseconds",()=>{
  const stats=new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp:1_000,bytesSent:1_000}],
    ["remote-low",{id:"remote-low",type:"remote-inbound-rtp",kind:"video",timestamp:1_000,packetsReceived:100,packetsLost:0,jitter:.035}],
    ["remote-high",{id:"remote-high",type:"remote-inbound-rtp",kind:"video",timestamp:1_000,packetsReceived:100,packetsLost:0,jitter:.12}],
  ]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(stats,"send").remoteJitterMs,120);
});

test("invalid and non-video remote jitter cannot become sender pressure evidence",()=>{
  const stats=new Map([
    ["invalid",{id:"invalid",type:"remote-inbound-rtp",kind:"video",timestamp:1_000,packetsReceived:100,packetsLost:0,jitter:11}],
    ["audio",{id:"audio",type:"remote-inbound-rtp",kind:"audio",timestamp:1_000,packetsReceived:100,packetsLost:0,jitter:9}],
  ]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(stats,"send").remoteJitterMs,undefined);
});

test("invalid remote counters cannot contribute jitter evidence",()=>{
  const stats=new Map([
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp:1_000,packetsReceived:100.5,packetsLost:0,jitter:.12}],
  ]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(stats,"send").remoteJitterMs,undefined);
});

test("stale remote RTCP timestamps cannot refresh sender jitter evidence",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,jitter:number)=>new Map([
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:100,packetsLost:0,jitter}],
  ]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1_000,.01),"send").remoteJitterMs,10);
  assert.equal(sampler.sample(make(1_000,.12),"send").remoteJitterMs,undefined,"a repeated RTCP timestamp is not new jitter evidence");
  assert.equal(sampler.sample(make(900,.12),"send").remoteJitterMs,undefined,"a backwards RTCP timestamp is not new jitter evidence");
  assert.equal(sampler.sample(make(2_000,.05),"send").remoteJitterMs,50,"a later RTCP report resumes jitter evidence");
});

test("stale remote RTCP timestamps do not clear the sender RTP telemetry baseline",()=>{
  const sampler=new VideoStatsSampler();
  const make=(outboundTimestamp:number,remoteTimestamp:number,bytes:number,frames:number,received:number,lost:number)=>new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp:outboundTimestamp,bytesSent:bytes,framesEncoded:frames}],
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp:remoteTimestamp,packetsReceived:received,packetsLost:lost}],
  ]) as unknown as RTCStatsReport;
  sampler.sample(make(1_000,1_000,1_000,10,100,0),"send");
  const staleRemote=sampler.sample(make(2_000,1_000,3_000,30,100,0),"send");
  assert.equal(staleRemote.bitrateKbps,16,"local sender bitrate survives an unchanged RTCP timestamp");
  assert.equal(staleRemote.fps,20,"local sender FPS survives an unchanged RTCP timestamp");
  assert.equal(staleRemote.remotePacketLossPercent,undefined,"stale RTCP does not create a loss interval");
  const recovered=sampler.sample(make(3_000,2_000,5_000,50,190,10),"send");
  assert.equal(recovered.bitrateKbps,16);
  assert.equal(recovered.remotePacketLossPercent,10,"the remote loss window resumes after a fresh RTCP timestamp");
});

test("remote RTCP clock movement cannot reset the local sender RTP timeline",()=>{
  const sampler=new VideoStatsSampler();
  const make=(outboundTimestamp:number,remoteTimestamp:number,bytes:number,frames:number)=>new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp:outboundTimestamp,bytesSent:bytes,framesEncoded:frames}],
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp:remoteTimestamp,packetsReceived:100,packetsLost:0}],
  ]) as unknown as RTCStatsReport;
  sampler.sample(make(1_000,5_000,1_000,10),"send");
  const sample=sampler.sample(make(2_000,4_000,3_000,30),"send");
  assert.equal(sample.bitrateKbps,16,"a remote timestamp rollback does not clear local bitrate");
  assert.equal(sample.fps,20,"a remote timestamp rollback does not clear local FPS");
});

test("rejects a negative remote RTCP loss baseline",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,received:number,lost:number)=>new Map([
    ["outbound",{id:"outbound",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded:timestamp}],
    ["remote",{id:"remote",type:"remote-inbound-rtp",kind:"video",timestamp,packetsReceived:received,packetsLost:lost}],
  ]) as unknown as RTCStatsReport;
  assert.equal(sampler.sample(make(1000,100,-10),"send").remotePacketLossPercent,undefined);
  assert.equal(sampler.sample(make(2500,190,0),"send").remotePacketLossPercent,undefined,"negative cumulative loss is not a valid counter baseline");
});

test("sender queue delay stays unavailable for idle, missing, and reset packet counters",()=>{
  const make=(timestamp:number,packets:number,delay?:number)=>new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,packetsSent:packets,totalPacketSendDelay:delay}]]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  assert.equal(sampler.sample(make(1000,100,10),"send").sendQueueMs,undefined);
  assert.equal(sampler.sample(make(2000,100,10),"send").sendQueueMs,undefined);
  assert.equal(sampler.sample(make(3000,110),"send").sendQueueMs,undefined);
  assert.equal(sampler.sample(make(4000,120,11),"send").sendQueueMs,undefined);
  assert.equal(sampler.sample(make(5000,10,1),"send").sendQueueMs,undefined);
  assert.equal(sampler.sample(make(6000,20,1.1),"send").sendQueueMs,10);
});

test("sender queue delay is unavailable when any active stream counter resets",()=>{
  const make=(timestamp:number,highPackets:number,highDelay:number,lowPackets:number,lowDelay:number,highBytes=timestamp*20,lowBytes=timestamp*10)=>new Map([
    ["high",{id:"high",type:"outbound-rtp",kind:"video",timestamp,bytesSent:highBytes,packetsSent:highPackets,totalPacketSendDelay:highDelay}],
    ["low",{id:"low",type:"outbound-rtp",kind:"video",timestamp,bytesSent:lowBytes,packetsSent:lowPackets,totalPacketSendDelay:lowDelay}],
  ]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  sampler.sample(make(1000,100,10,100,10),"send");
  assert.equal(sampler.sample(make(2000,120,11,120,12),"send").sendQueueMs,75);
  assert.equal(sampler.sample(make(3000,10,1,140,14,100,30_000),"send").sendQueueMs,undefined,"a valid second stream must not mask a reset sender counter");
  assert.equal(sampler.sample(make(4000,20,1.5,160,16,5_000,40_000),"send").sendQueueMs,83.3);
});

test("a stale timestamp on one sender stream invalidates the aggregate queue sample",()=>{
  const make=(timestamp:number,highPackets:number,highDelay:number,lowPackets:number,lowDelay:number,highTimestamp=timestamp)=>new Map([
    ["high",{id:"high",type:"outbound-rtp",kind:"video",timestamp:highTimestamp,bytesSent:highTimestamp*20,packetsSent:highPackets,totalPacketSendDelay:highDelay}],
    ["low",{id:"low",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp*10,packetsSent:lowPackets,totalPacketSendDelay:lowDelay}],
  ]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  sampler.sample(make(1000,100,10,100,10),"send");
  assert.equal(sampler.sample(make(2000,120,11,120,12),"send").sendQueueMs,75);
  assert.equal(sampler.sample(make(3000,140,12,140,14,2000),"send").sendQueueMs,undefined,"another fresh stream cannot mask the stale sender timestamp");
  assert.equal(sampler.sample(make(4000,160,14,160,16),"send").sendQueueMs,100);
});

test("a partial sender queue report cannot become a multi-stream average",()=>{
  const make=(timestamp:number,highPackets:number,highDelay:number|undefined,lowPackets:number,lowDelay:number)=>new Map([
    ["high",{id:"high",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp*20,packetsSent:highPackets,totalPacketSendDelay:highDelay}],
    ["low",{id:"low",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp*10,packetsSent:lowPackets,totalPacketSendDelay:lowDelay}],
  ]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  sampler.sample(make(1000,100,10,100,10),"send");
  assert.equal(sampler.sample(make(2000,120,undefined,120,12),"send").sendQueueMs,undefined,"one valid stream cannot stand in for a missing active stream");
  assert.equal(sampler.sample(make(3000,140,12,140,14),"send").sendQueueMs,undefined,"the missing stream first needs a clean counter baseline");
  assert.equal(sampler.sample(make(4000,160,14,160,16),"send").sendQueueMs,100);
});

test("simulcast frame rates are not added together and encoder target remains distinct from traffic",()=>{
  const make=(timestamp:number,frames:number)=>new Map(["high","low"].map(id=>[id,{id,type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp*10,framesEncoded:frames,frameWidth:id==="high"?3840:960,frameHeight:id==="high"?2160:540,targetBitrate:id==="high"?20_000_000:1_000_000}])) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();sampler.sample(make(1000,60),"send");
  const sample=sampler.sample(make(2000,120),"send");assert.equal(sample.fps,60);assert.equal(sample.width,3840);assert.equal(sample.bitrateKbps,160);assert.equal(sample.encoderTargetKbps,21000);
});

test("reports browser codec implementation when the stats implementation exposes it",()=>{
  const outgoing=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:1000,bytesSent:10,framesEncoded:1,codecId:"codec",encoderImplementation:"external encoder (NVENC)",powerEfficientEncoder:true}],
    ["codec",{id:"codec",type:"codec",mimeType:"video/H264"}]]) as unknown as RTCStatsReport;
  const incoming=new Map([["receive",{id:"receive",type:"inbound-rtp",kind:"video",timestamp:1000,bytesReceived:10,framesDecoded:1,codecId:"codec",decoderImplementation:"D3D11VideoDecoder",powerEfficientEncoder:true,powerEfficientDecoder:true}],
    ["codec",{id:"codec",type:"codec",mimeType:"video/H264"}]]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  const sent=sampler.sample(outgoing,"send"),received=sampler.sample(incoming,"receive");
  assert.equal(sent.codec,"H264");
  assert.equal(sent.encoderImplementation,"external encoder (NVENC)");
  assert.equal(sent.encoderPowerEfficient,true);
  assert.equal(received.decoderImplementation,"D3D11VideoDecoder");
  assert.equal(received.encoderPowerEfficient,undefined);
  assert.equal(received.decoderPowerEfficient,true);
});

test("reports a sanitized H.264 profile-level only when one unambiguous codec is observed",()=>{
  const valid=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,codecId:"h264"}],
    ["h264",{id:"h264",type:"codec",mimeType:"video/H264",sdpFmtpLine:"packetization-mode=1; profile-level-id=42E01F"}]]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(valid,"send").codecProfileLevel,"42e01f · level_idc 31");

  const malformed=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,codecId:"h264"}],
    ["h264",{id:"h264",type:"codec",mimeType:"video/H264",sdpFmtpLine:"profile-level-id=42e0\nsecret"}]]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(malformed,"send").codecProfileLevel,undefined);
});

test("omits H.264 profile-level when multiple active codecs disagree",()=>{
  const stats=new Map([
    ["outbound-a",{id:"outbound-a",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,codecId:"h264-a"}],
    ["outbound-b",{id:"outbound-b",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,codecId:"h264-b"}],
    ["h264-a",{id:"h264-a",type:"codec",mimeType:"video/H264",sdpFmtpLine:"profile-level-id=42e01f"}],
    ["h264-b",{id:"h264-b",type:"codec",mimeType:"video/H264",sdpFmtpLine:"profile-level-id=42e00d"}],
  ]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(stats,"send").codecProfileLevel,undefined);
});

test("preserves only explicit browser-reported encoder efficiency booleans",()=>{
  const sample=(value:unknown)=>{
    const stats=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,powerEfficientEncoder:value}]]) as unknown as RTCStatsReport;
    return new VideoStatsSampler().sample(stats,"send").encoderPowerEfficient;
  };
  assert.equal(sample(true),true);
  assert.equal(sample(false),false);
  assert.equal(sample("yes"),undefined);
});

test("preserves only explicit browser-reported decoder efficiency booleans",()=>{
  const sample=(value:unknown)=>{
    const stats=new Map([["receive",{id:"receive",type:"inbound-rtp",kind:"video",timestamp:1,bytesReceived:1,powerEfficientDecoder:value}]]) as unknown as RTCStatsReport;
    return new VideoStatsSampler().sample(stats,"receive").decoderPowerEfficient;
  };
  assert.equal(sample(true),true);
  assert.equal(sample(false),false);
  assert.equal(sample("yes"),undefined);
});

test("does not choose one efficiency hint when multiple inbound streams disagree",()=>{
  const make=(first:boolean,second:boolean)=>new Map([
    ["first",{id:"first",type:"inbound-rtp",kind:"video",timestamp:1,bytesReceived:1,powerEfficientDecoder:first}],
    ["second",{id:"second",type:"inbound-rtp",kind:"video",timestamp:1,bytesReceived:1,powerEfficientDecoder:second}],
  ]) as unknown as RTCStatsReport;
  const sampler=new VideoStatsSampler();
  assert.equal(sampler.sample(make(true,true),"receive").decoderPowerEfficient,true);
  assert.equal(sampler.sample(make(true,false),"receive").decoderPowerEfficient,undefined);
  assert.equal(sampler.sample(make(false,false),"receive").decoderPowerEfficient,false);
});

test("does not choose one codec or implementation when multiple inbound streams disagree",()=>{
  const stats=new Map([
    ["first",{id:"first",type:"inbound-rtp",kind:"video",timestamp:1,bytesReceived:1,codecId:"h264",decoderImplementation:"D3D11VideoDecoder"}],
    ["second",{id:"second",type:"inbound-rtp",kind:"video",timestamp:1,bytesReceived:1,codecId:"vp8",decoderImplementation:"software decoder"}],
    ["h264",{id:"h264",type:"codec",mimeType:"video/H264"}],
    ["vp8",{id:"vp8",type:"codec",mimeType:"video/VP8"}],
  ]) as unknown as RTCStatsReport;
  const sample=new VideoStatsSampler().sample(stats,"receive");
  assert.equal(sample.codec,undefined);
  assert.equal(sample.decoderImplementation,undefined);
});

test("observes sender codec and encoder-report transitions with one per-sample comparison",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,codec:string,implementation:string,efficiency:boolean)=>new Map([
    ["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,codecId:"codec",encoderImplementation:implementation,powerEfficientEncoder:efficiency}],
    ["codec",{id:"codec",type:"codec",mimeType:`video/${codec}`}],
  ]) as unknown as RTCStatsReport;
  const first=sampler.sample(make(1,"H264","NVENC",true),"send");
  const stable=sampler.sample(make(2,"H264","NVENC",true),"send");
  const changed=sampler.sample(make(3,"VP9","software",false),"send");
  const stableAfterChange=sampler.sample(make(4,"VP9","software",false),"send");
  assert.equal(first.encoderObservationChanged,undefined);
  assert.equal(first.encoderObservationChanges,0);
  assert.equal(stable.encoderObservationChanged,false);
  assert.equal(stable.encoderObservationChanges,0);
  assert.equal(changed.encoderObservationChanged,true);
  assert.equal(changed.encoderObservationChanges,1);
  assert.equal(stableAfterChange.encoderObservationChanged,false);
  assert.equal(stableAfterChange.encoderObservationChanges,1);
});

test("reset discards stale RTP counters and encoder observations after transport suspension",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,implementation:string)=>new Map([
    ["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp,bytesSent:timestamp,framesEncoded:timestamp,codecId:"codec",encoderImplementation:implementation}],
    ["codec",{id:"codec",type:"codec",mimeType:"video/H264"}],
  ]) as unknown as RTCStatsReport;
  sampler.sample(make(1_000,"encoder-a"),"send");
  sampler.sample(make(2_000,"encoder-b"),"send");
  sampler.reset();
  const afterReset=sampler.sample(make(10,"encoder-c"),"send");
  assert.equal(afterReset.encoderObservationChanged,undefined);
  assert.equal(afterReset.encoderObservationChanges,0);
  assert.equal(afterReset.bitrateKbps,undefined);
});

test("a long stats gap establishes a fresh baseline instead of measuring across the outage",()=>{
  const sampler=new VideoStatsSampler();
  const make=(timestamp:number,bytes:number,frames:number,implementation:string)=>new Map([
    ["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp,bytesSent:bytes,framesEncoded:frames,codecId:"codec",encoderImplementation:implementation}],
    ["codec",{id:"codec",type:"codec",mimeType:"video/H264"}],
  ]) as unknown as RTCStatsReport;
  sampler.sample(make(1_000,1_000,10,"encoder-a"),"send");
  const afterGap=sampler.sample(make(12_001,12_000,120,"encoder-b"),"send");
  assert.equal(afterGap.bitrateKbps,undefined);
  assert.equal(afterGap.fps,undefined);
  assert.equal(afterGap.encoderObservationChanged,undefined);
  assert.equal(afterGap.encoderObservationChanges,0);
  const recovered=sampler.sample(make(13_501,15_000,130,"encoder-b"),"send");
  assert.equal(recovered.bitrateKbps,16);
  assert.equal(recovered.fps,6.7);
});

test("a backwards timestamp resets the direction baseline before the next interval",()=>{
  const sampler=new VideoStatsSampler();
  const make=(firstTimestamp:number,secondTimestamp:number,bytes:number,frames:number,freezes:number)=>new Map([
    ["first",{id:"first",type:"inbound-rtp",kind:"video",timestamp:firstTimestamp,bytesReceived:bytes,framesDecoded:frames,packetsReceived:100,packetsLost:0,freezeCount:freezes}],
    ["second",{id:"second",type:"inbound-rtp",kind:"video",timestamp:secondTimestamp,bytesReceived:bytes,framesDecoded:frames,packetsReceived:100,packetsLost:0,freezeCount:freezes}],
  ]) as unknown as RTCStatsReport;
  sampler.sample(make(1_000,1_000,100_000,30,1),"receive");
  const backwards=sampler.sample(make(900,1_100,120_000,40,2),"receive");
  assert.equal(backwards.bitrateKbps,undefined);
  assert.equal(backwards.fps,undefined);
  assert.equal(backwards.freezeDelta,undefined);
  const recovered=sampler.sample(make(1_900,2_100,220_000,50,3),"receive");
  assert.equal(recovered.bitrateKbps,1_600);
  assert.equal(recovered.fps,10);
  assert.equal(recovered.freezeDelta,2);
});

test("sanitizes browser implementation strings before diagnostic export",()=>{
  const stats=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,framesEncoded:1,encoderImplementation:"encoder\nAuthorization: secret"}]]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(stats,"send").encoderImplementation,"browser-reported implementation (details omitted)");
});

test("ignores malformed codec labels returned by the WebRTC stats report",()=>{
  const stats=new Map([["send",{id:"send",type:"outbound-rtp",kind:"video",timestamp:1,bytesSent:1,framesEncoded:1,codecId:"codec"}],
    ["codec",{id:"codec",type:"codec",mimeType:"video/H264\nAuthorization: secret"}]]) as unknown as RTCStatsReport;
  assert.equal(new VideoStatsSampler().sample(stats,"send").codec,undefined);
});
