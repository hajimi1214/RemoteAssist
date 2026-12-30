import assert from "node:assert/strict";
import test from "node:test";
import { AdaptiveBitrateCeiling, AdaptiveVideoPolicy, availableBitrateCeiling, capVideoBitrate, connectionRoute, connectionRouteDetails, connectionSample, videoEncoding } from "./connectionQuality.ts";

test("available bitrate ceiling is a pure 80-percent calculation for valid estimates", () => {
  assert.equal(availableBitrateCeiling(1_000_001), 800_000);
  assert.equal(availableBitrateCeiling(0), 0);
  for (const estimate of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(availableBitrateCeiling(estimate), undefined);
  }
});

test("adaptive bitrate ceiling initializes immediately and applies decreases including zero", () => {
  const policy = new AdaptiveBitrateCeiling();
  assert.equal(policy.current, undefined);
  assert.equal(policy.observe(1_000_000), 800_000);
  assert.equal(policy.observe(750_000), 600_000);
  assert.equal(policy.observe(0), 0);
});

test("adaptive bitrate ceiling requires three consecutive increases and uses the latest estimate", () => {
  const policy = new AdaptiveBitrateCeiling();
  assert.equal(policy.observe(1_000_000), 800_000);
  assert.equal(policy.observe(1_500_000), 800_000);
  assert.equal(policy.observe(1_250_000), 800_000);
  assert.equal(policy.observe(1_375_000), 1_100_000);
});

test("decreases and missing or invalid estimates break the recovery streak", () => {
  const policy = new AdaptiveBitrateCeiling();
  assert.equal(policy.observe(1_000_000), 800_000);
  assert.equal(policy.observe(1_500_000), 800_000);
  assert.equal(policy.observe(750_000), 600_000);
  assert.equal(policy.observe(1_500_000), 600_000);
  assert.equal(policy.observe(1_500_000), 600_000);
  assert.equal(policy.observe(1_500_000), 1_200_000);
  assert.equal(policy.observe(2_000_000), 1_200_000);
  for (const estimate of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(policy.observe(estimate), 1_200_000);
    assert.equal(policy.observe(2_000_000), 1_200_000);
  }
  assert.equal(policy.observe(2_000_000), 1_200_000);
  assert.equal(policy.observe(2_000_000), 1_600_000);
});

test("reset clears the current ceiling and pending recovery samples", () => {
  const policy = new AdaptiveBitrateCeiling();
  assert.equal(policy.observe(1_000_000), 800_000);
  assert.equal(policy.observe(2_000_000), 800_000);
  assert.equal(policy.observe(2_000_000), 800_000);
  policy.reset();
  assert.equal(policy.current, undefined);
  assert.equal(policy.observe(1_250_000), 1_000_000);
  assert.equal(policy.observe(1_500_000), 1_000_000);
  assert.equal(policy.observe(1_500_000), 1_000_000);
});

test("bitrate cap preserves profile maximum for unavailable or invalid estimates", () => {
  const profileMaxBitrate = 8_000_000;
  for (const estimate of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(capVideoBitrate(profileMaxBitrate, estimate), profileMaxBitrate);
  }
  assert.equal(capVideoBitrate(profileMaxBitrate, 0), 0);
  for (const invalidProfileMaxBitrate of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const result = capVideoBitrate(invalidProfileMaxBitrate, 2_000_000);
    if (Number.isNaN(invalidProfileMaxBitrate)) assert.ok(Number.isNaN(result));
    else assert.equal(result, invalidProfileMaxBitrate);
  }
});

test("bitrate cap reserves 20 percent and never exceeds profile maximum", () => {
  assert.equal(capVideoBitrate(8_000_000, 5_000_001), 4_000_000);
  assert.equal(capVideoBitrate(3_000_000, 10_000_000), 3_000_000);
  assert.equal(capVideoBitrate(8_000_000, 20_000_000), 8_000_000);
});

test("degrades after sustained congestion, recovers only after three good samples", () => {
  const policy = new AdaptiveVideoPolicy();
  assert.equal(policy.observe({ rttMs: 650 }), "Balanced");
  assert.equal(policy.observe({ rttMs: 650 }), "Constrained");
  assert.equal(policy.observe({ rttMs: 650 }), "Constrained");
  assert.equal(policy.observe({ rttMs: 650 }), "Economy");
  for(let level=0; level<2; level++) for(let sample=0;sample<3;sample++)policy.observe({rttMs:30,availableOutgoingBitrate:8_000_000});
  assert.equal(policy.current,"Balanced");
  assert.equal(policy.observe({ rttMs: 30, availableOutgoingBitrate: 8_000_000 }), "Balanced");
  assert.equal(policy.observe({ rttMs: 30, availableOutgoingBitrate: 8_000_000 }), "Balanced");
  assert.equal(policy.observe({ rttMs: 30, availableOutgoingBitrate: 8_000_000 }), "Sharp");
});

test("ignores unavailable telemetry and resets transient congestion", () => {
  const policy = new AdaptiveVideoPolicy();
  assert.equal(policy.observe({}), "Balanced");
  assert.equal(policy.observe({ rttMs: NaN, availableOutgoingBitrate: NaN }), "Balanced");
  policy.observe({ availableOutgoingBitrate: 500_000 });
  policy.observe({ rttMs: 150, availableOutgoingBitrate: 3_000_000 });
  assert.equal(policy.observe({ availableOutgoingBitrate: 500_000 }), "Balanced");
});

test("does not upgrade on missing bandwidth or infinite estimates", () => {
  const policy = new AdaptiveVideoPolicy();
  policy.observe({ availableOutgoingBitrate: 500_000 });
  policy.observe({ availableOutgoingBitrate: 500_000 });
  for (let i = 0; i < 6; i++) assert.equal(policy.observe({ rttMs: 20, availableOutgoingBitrate: Infinity }), "Constrained");
});

test("responds to CPU encoder pressure without a network estimate", () => {
  const policy = new AdaptiveVideoPolicy();
  assert.equal(policy.observe({ qualityLimitationReason: "cpu" }), "Balanced");
  assert.equal(policy.observe({ qualityLimitationReason: "cpu" }), "Constrained");
  for(let i=0;i<8;i++)assert.equal(policy.observe({ qualityLimitationReason:"cpu" }),"Constrained");
  const stats = new Map([["encoder", { type:"outbound-rtp", kind:"video", qualityLimitationReason:"cpu" }]]) as unknown as RTCStatsReport;
  assert.equal(connectionSample(stats).qualityLimitationReason, "cpu");
});

test("adapts to sustained encoder time even when the browser omits its CPU limitation reason", () => {
  const sharp = new AdaptiveVideoPolicy("Sharp");
  assert.equal(sharp.observe({ encodeMs: 51 }), "Sharp");
  assert.equal(sharp.observe({ encodeMs: 51 }), "Constrained");

  const policy = new AdaptiveVideoPolicy();
  assert.equal(policy.observe({ encodeMs: 51 }), "Balanced");
  assert.equal(policy.observe({ encodeMs: 51 }), "Constrained");
  assert.equal(policy.observe({ encodeMs: 120 }), "Economy");

  const economy = new AdaptiveVideoPolicy("Economy");
  for (let index = 0; index < 4; index++) economy.observe({ availableOutgoingBitrate: 0 });
  assert.equal(economy.observe({ encodeMs: 80, availableOutgoingBitrate: 8_000_000, rttMs: 30 }), "Economy");
});

test("encoder pressure follows the active frame budget rather than a fixed millisecond threshold",()=>{
  const ninetyFps=new AdaptiveVideoPolicy("Sharp");
  assert.equal(ninetyFps.observe({encodeMs:9,targetFramerate:90}),"Sharp");
  assert.equal(ninetyFps.observe({encodeMs:9,targetFramerate:90}),"Constrained","90 fps pressure is detected against its tighter per-frame encode budget");

  const sixtyFps=new AdaptiveVideoPolicy("Sharp");
  assert.equal(sixtyFps.observe({encodeMs:14,targetFramerate:60}),"Sharp");
  assert.equal(sixtyFps.observe({encodeMs:14,targetFramerate:60}),"Constrained");

  const thirtyFps=new AdaptiveVideoPolicy("Sharp");
  assert.equal(thirtyFps.observe({encodeMs:26,targetFramerate:30}),"Sharp");
  assert.equal(thirtyFps.observe({encodeMs:26,targetFramerate:30}),"Sharp");
  assert.equal(thirtyFps.observe({encodeMs:27,targetFramerate:30}),"Sharp");
  assert.equal(thirtyFps.observe({encodeMs:27,targetFramerate:30}),"Constrained");
});

test("capture and render-submit pressure follow the high-frame-rate deadline",()=>{
  const sixtyFps=new AdaptiveVideoPolicy("Sharp");
  const highRate=(captureTimingRevision:number)=>({captureTimingRevision,targetFramerate:60,captureReplyP95Ms:14,renderSubmitP95Ms:14});
  assert.equal(sixtyFps.observe(highRate(1)),"Sharp");
  assert.equal(sixtyFps.observe(highRate(2)),"Balanced");

  const thirtyFps=new AdaptiveVideoPolicy("Sharp");
  const lowRate=(captureTimingRevision:number)=>({captureTimingRevision,targetFramerate:30,captureReplyP95Ms:14,renderSubmitP95Ms:14});
  assert.equal(thirtyFps.observe(lowRate(1)),"Sharp");
  assert.equal(thirtyFps.observe(lowRate(2)),"Sharp");
});

test("sender queue pressure tracks frame pacing without changing legacy thresholds",()=>{
  const sixtyFps=new AdaptiveVideoPolicy("Sharp");
  const highRate={sendQueueMs:30,targetFramerate:60};
  assert.equal(sixtyFps.observe(highRate),"Sharp");
  assert.equal(sixtyFps.observe(highRate),"Balanced");
  assert.equal(sixtyFps.observe(highRate),"Balanced");
  assert.equal(sixtyFps.observe(highRate),"Constrained");

  const thirtyFps=new AdaptiveVideoPolicy("Sharp");
  const lowRate={sendQueueMs:30,targetFramerate:30};
  assert.equal(thirtyFps.observe(lowRate),"Sharp");
  assert.equal(thirtyFps.observe(lowRate),"Sharp");

  const withoutFrameRate=new AdaptiveVideoPolicy("Sharp");
  assert.equal(withoutFrameRate.observe({sendQueueMs:50}),"Sharp");
  assert.equal(withoutFrameRate.observe({sendQueueMs:50}),"Sharp");
  assert.equal(withoutFrameRate.observe({sendQueueMs:51}),"Sharp");
  assert.equal(withoutFrameRate.observe({sendQueueMs:51}),"Balanced");
});

test("sustained outbound dropped frames lower quality and healthy windows recover it",()=>{
  const policy=new AdaptiveVideoPolicy();
  const dropped={droppedFramePercent:18};
  assert.equal(policy.observe(dropped),"Balanced");
  assert.equal(policy.observe(dropped),"Constrained");
  assert.equal(policy.observe({droppedFramePercent:NaN}),"Constrained");
  const healthy={droppedFramePercent:0,availableOutgoingBitrate:8_000_000,rttMs:40};
  assert.equal(policy.observe(healthy),"Constrained");
  assert.equal(policy.observe(healthy),"Constrained");
  assert.equal(policy.observe(healthy),"Balanced");
});

test("sender adapts to repeated remote packet loss and treats severe loss as immediate pressure",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  assert.equal(policy.observe({remotePacketLossPercent:8}),"Sharp");
  assert.equal(policy.observe({remotePacketLossPercent:8}),"Balanced");
  assert.equal(policy.observe({remotePacketLossPercent:15}),"Balanced");
  assert.equal(policy.observe({remotePacketLossPercent:15}),"Constrained");
  const severe=new AdaptiveVideoPolicy("Sharp");
  assert.equal(severe.observe({remotePacketLossPercent:25}),"Constrained");
  assert.equal(new AdaptiveVideoPolicy().observe({remotePacketLossPercent:101}),"Balanced");
});

test("sender lowers the quality tier on sustained remote jitter instead of only lowering bitrate",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  const jitter={remoteJitterMs:60};
  assert.equal(policy.observe(jitter),"Sharp");
  assert.equal(policy.observe(jitter),"Balanced");
  assert.equal(policy.observe(jitter),"Balanced");
  assert.equal(policy.observe(jitter),"Constrained");
});

test("severe remote jitter applies an immediate bounded quality reduction and invalid values are ignored",()=>{
  const severe=new AdaptiveVideoPolicy("Sharp");
  assert.equal(severe.observe({remoteJitterMs:250}),"Constrained");
  const invalid=new AdaptiveVideoPolicy("Sharp");
  assert.equal(invalid.observe({remoteJitterMs:10_001}),"Sharp");
  assert.equal(invalid.observe({remoteJitterMs:Number.NaN}),"Sharp");
});

test("remote jitter remains actionable when a repeated capture report is attached",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  policy.observe({captureTimingRevision:4,captureReplyP95Ms:4});
  assert.equal(policy.observe({captureTimingRevision:4,remoteJitterMs:250}),"Constrained");
});

test("sender reacts to fresh receiver pressure feedback without accepting invalid values",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  assert.equal(policy.observe({remoteReceiveJitterBufferMs:160}),"Sharp");
  assert.equal(policy.observe({remoteReceiveJitterBufferMs:160}),"Balanced");
  const severe=new AdaptiveVideoPolicy("Sharp");
  assert.equal(severe.observe({remoteReceiveFreezeDelta:2}),"Constrained");
  const invalid=new AdaptiveVideoPolicy("Sharp");
  assert.equal(invalid.observe({remoteReceiveJitterBufferMs:60_001}),"Sharp");
  assert.equal(invalid.observe({remoteReceiveDroppedFramePercent:101}),"Sharp");
});

test("transitional remote packet loss blocks quality recovery until a clean feedback window",()=>{
  const policy=new AdaptiveVideoPolicy("Economy");
  const transitional={availableOutgoingBitrate:8_000_000,rttMs:40,remotePacketLossPercent:2};
  assert.equal(policy.observe(transitional),"Economy");
  assert.equal(policy.observe(transitional),"Economy");
  assert.equal(policy.observe({...transitional,remotePacketLossPercent:0}),"Economy");
  assert.equal(policy.observe({...transitional,remotePacketLossPercent:0}),"Economy");
  assert.equal(policy.observe({...transitional,remotePacketLossPercent:0}),"Constrained");
});

test("mild CPU or bandwidth pressure preserves full-size text while severe pressure reduces resolution",()=>{
  assert.equal(videoEncoding("Constrained","text").scaleResolutionDownBy,1);
  assert.equal(videoEncoding("Constrained","motion").maxFramerate,45);
  assert.equal(videoEncoding("Sharp","text").maxFramerate,15);
  assert.equal(videoEncoding("Economy","auto").scaleResolutionDownBy,2);
});

test("4K60 target budgets source pixels without upscaling smaller desktops",()=>{
  const full=videoEncoding("Sharp","auto",{width:3840,height:2160});
  assert.equal(full.maxFramerate,60);assert.equal(full.maxBitrate,40_000_000);assert.equal(full.scaleResolutionDownBy,1);
  const low=videoEncoding("Sharp","auto",{width:1280,height:720});
  assert.equal(low.scaleResolutionDownBy,1);assert.equal(low.maxFramerate,60);assert.equal(low.maxBitrate,8_000_000);
  const oversized=videoEncoding("Sharp","auto",{width:7680,height:4320});
  assert.equal(oversized.scaleResolutionDownBy,2);assert.equal(oversized.maxBitrate,40_000_000);
  assert.equal(videoEncoding("Sharp","auto",{width:NaN,height:0}).maxBitrate,16_000_000);
});

test("automatic sessions start at a bounded balanced bitrate before measured upgrades",()=>{
  const policy=new AdaptiveVideoPolicy();
  assert.equal(policy.current,"Balanced");
  assert.equal(videoEncoding(policy.current,"auto",{width:3840,height:2160}).maxBitrate,20_000_000);
  assert.equal(videoEncoding("Sharp","auto",{width:3840,height:2160}).maxBitrate,40_000_000);
});

test("high startup target yields to sustained congestion and does not bypass hysteresis",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  assert.equal(policy.observe({}),"Sharp");
  assert.equal(policy.observe({rttMs:650}),"Sharp");
  assert.equal(policy.observe({rttMs:650}),"Balanced");
  policy.observe({sendQueueMs:140});assert.equal(policy.observe({sendQueueMs:140}),"Constrained");
});

test("missing samples break a congestion streak",()=>{
  const policy=new AdaptiveVideoPolicy();
  policy.observe({rttMs:650});policy.observe({});
  assert.equal(policy.observe({rttMs:650}),"Balanced");
});

test("zero available bandwidth is a congestion measurement, not missing telemetry",()=>{
  const policy=new AdaptiveVideoPolicy();
  for(let i=0;i<4;i++)policy.observe({availableOutgoingBitrate:0,rttMs:20});
  assert.equal(policy.current,"Economy");
});

test("persistent local packet queue pressure reduces quality even with an optimistic bandwidth estimate",()=>{
  const policy=new AdaptiveVideoPolicy();
  const queued={availableOutgoingBitrate:8_000_000,rttMs:30,sendQueueMs:140};
  assert.equal(policy.observe(queued),"Balanced");
  assert.equal(policy.observe(queued),"Constrained");
  policy.observe(queued); assert.equal(policy.observe(queued),"Economy");
  for(let i=0;i<5;i++)assert.equal(policy.observe({...queued,sendQueueMs:65}),"Economy");
  for(let i=0;i<5;i++)assert.equal(policy.observe({...queued,sendQueueMs:35}),"Economy");
  assert.equal(policy.observe({...queued,sendQueueMs:5}),"Economy");
  assert.equal(policy.observe({...queued,sendQueueMs:5}),"Economy");
  assert.equal(policy.observe({...queued,sendQueueMs:5}),"Constrained");
});

test("transient, unavailable and invalid queue samples cannot manufacture sustained pressure",()=>{
  const policy=new AdaptiveVideoPolicy();
  policy.observe({sendQueueMs:150}); policy.observe({sendQueueMs:0});
  assert.equal(policy.observe({sendQueueMs:150}),"Balanced");
  policy.observe({sendQueueMs:NaN});
  assert.equal(policy.observe({sendQueueMs:150}),"Balanced");
  policy.observe({sendQueueMs:-1}); policy.observe({sendQueueMs:Infinity});
  assert.equal(policy.observe({sendQueueMs:150}),"Balanced");
});

test("a reported CPU ceiling does not promote economy quality during continued pressure",()=>{
  const policy=new AdaptiveVideoPolicy();
  for(let i=0;i<4;i++)policy.observe({availableOutgoingBitrate:0});
  for(let i=0;i<5;i++)assert.equal(policy.observe({qualityLimitationReason:"cpu"}),"Economy");
});

test("video limitation aggregation is independent of stream order and never loses bandwidth pressure",()=>{
  for(const reasons of [["bandwidth","none"],["none","bandwidth"],["cpu","bandwidth","other"],["bandwidth","cpu","none"]]){
    const stats=new Map(reasons.map((reason,index)=>[String(index),{type:"outbound-rtp",kind:"video",qualityLimitationReason:reason}])) as unknown as RTCStatsReport;
    assert.equal(connectionSample(stats).qualityLimitationReason,"bandwidth");
  }
});

test("uses selected transport pair and detects relay on the local side", () => {
  const stats = new Map([
    ["old", { id: "old", type: "candidate-pair", state: "succeeded", nominated: true }],
    ["transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote", currentRoundTripTime: .045, availableOutgoingBitrate: 2_000_000 }],
    ["local", { id: "local", type: "local-candidate", candidateType: "relay", protocol: "udp", relayProtocol: "udp" }],
    ["remote", { id: "remote", type: "remote-candidate", candidateType: "srflx", protocol: "udp" }]
  ]) as unknown as RTCStatsReport;
  assert.equal(connectionRoute(stats), "TURN Relay");
  assert.deepEqual(connectionRouteDetails(stats), {
    route: "TURN Relay", localProtocol: "udp", remoteProtocol: "udp", relayProtocol: "udp",
    localCandidateType: "relay", remoteCandidateType: "srflx",
  });
  assert.deepEqual(connectionSample(stats), { rttMs: 45, availableOutgoingBitrate: 2_000_000 });
  assert.equal(connectionRoute(new Map() as unknown as RTCStatsReport), "Unknown");
});

test("connection samples ignore non-finite or negative network measurements", () => {
  const stats = new Map([
    ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { type: "candidate-pair", currentRoundTripTime: Number.NaN, availableOutgoingBitrate: -1 }],
  ]) as unknown as RTCStatsReport;
  assert.deepEqual(connectionSample(stats), {});
});

test("connection samples ignore RTT conversion overflow", () => {
  const stats = new Map([
    ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { type: "candidate-pair", currentRoundTripTime: Number.MAX_VALUE }],
  ]) as unknown as RTCStatsReport;
  assert.deepEqual(connectionSample(stats), {});
});

test("reports direct P2P only when both selected candidate types are recognized as non-relay", () => {
  for (const [localType, remoteType] of [["host", "srflx"], ["prflx", "host"], ["srflx", "prflx"]]) {
    const stats = new Map([
      ["transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { id: "local", type: "local-candidate", candidateType: localType, protocol: "udp" }],
      ["remote", { id: "remote", type: "remote-candidate", candidateType: remoteType, protocol: "udp" }],
    ]) as unknown as RTCStatsReport;
    assert.equal(connectionRoute(stats), "P2P", `${localType}/${remoteType}`);
    const details = connectionRouteDetails(stats);
    assert.deepEqual([details.localCandidateType, details.remoteCandidateType], [localType, remoteType], `selected candidate types ${localType}/${remoteType}`);
  }
});

test("omits missing or unsupported candidate types without changing route inference", () => {
  for (const localCandidate of [
    { id: "local", type: "local-candidate", protocol: "udp" },
    { id: "local", type: "local-candidate", candidateType: "unknown", protocol: "udp" },
  ]) {
    const stats = new Map([
      ["transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", localCandidate],
      ["remote", { id: "remote", type: "remote-candidate", candidateType: "host", protocol: "udp" }],
    ]) as unknown as RTCStatsReport;
    assert.equal(connectionRoute(stats), "Unknown");
    const details = connectionRouteDetails(stats);
    assert.equal(details.route, "Unknown");
    assert.equal(details.localCandidateType, undefined);
    assert.equal(details.remoteCandidateType, "host");
  }

  const missingRemote = new Map([
    ["transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "missing" }],
    ["local", { id: "local", type: "local-candidate", candidateType: "host" }],
  ]) as unknown as RTCStatsReport;
  assert.equal(connectionRoute(missingRemote), "Unknown");
  assert.deepEqual(connectionRouteDetails(missingRemote), { route: "Unknown", localCandidateType: "host" });

  const relayedWithMissingRemoteType = new Map([
    ["transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote" }],
    ["local", { id: "local", type: "local-candidate", candidateType: "relay", protocol: "udp" }],
    ["remote", { id: "remote", type: "remote-candidate", candidateType: "unsupported", protocol: "udp" }],
  ]) as unknown as RTCStatsReport;
  assert.deepEqual(connectionRouteDetails(relayedWithMissingRemoteType), {
    route: "TURN Relay", localProtocol: "udp", remoteProtocol: "udp", localCandidateType: "relay",
  });
});

test("keeps unknown TURN transport unknown while retaining selected candidate details",()=>{
  const stats=new Map([
    ["transport",{id:"transport",type:"transport",selectedCandidatePairId:"pair"}],
    ["pair",{id:"pair",type:"candidate-pair",localCandidateId:"local",remoteCandidateId:"remote"}],
    ["local",{id:"local",type:"local-candidate",candidateType:"relay",protocol:"udp",relayProtocol:"not-reported"}],
    ["remote",{id:"remote",type:"remote-candidate",candidateType:"host",protocol:"udp"}]
  ]) as unknown as RTCStatsReport;
  assert.deepEqual(connectionRouteDetails(stats),{
    route:"TURN Relay",localProtocol:"udp",remoteProtocol:"udp",localCandidateType:"relay",remoteCandidateType:"host",
  });
});

test("detects TURN when the remote selected candidate is relayed", () => {
  const stats = new Map([
    ["transport", { id: "transport", type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { id: "pair", type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "remote" }],
    ["local", { id: "local", type: "local-candidate", candidateType: "host", protocol: "udp" }],
    ["remote", { id: "remote", type: "remote-candidate", candidateType: "relay", protocol: "udp", relayProtocol: "tcp" }],
  ]) as unknown as RTCStatsReport;
  assert.deepEqual(connectionRouteDetails(stats), {
    route: "TURN Relay",
    localCandidateType: "host",
    remoteCandidateType: "relay",
    localProtocol: "udp",
    remoteProtocol: "udp",
    relayProtocol: "tcp",
  });
});


test("severe sender queue immediately lowers quality while recovery stays hysteretic",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  assert.equal(policy.observe({sendQueueMs:249}),"Sharp");
  assert.equal(policy.observe({sendQueueMs:250}),"Balanced");
  assert.equal(policy.observe({sendQueueMs:10,availableOutgoingBitrate:8_000_000,rttMs:40}),"Balanced");
  assert.equal(policy.observe({sendQueueMs:10,availableOutgoingBitrate:8_000_000,rttMs:40}),"Balanced");
  assert.equal(policy.observe({sendQueueMs:10,availableOutgoingBitrate:8_000_000,rttMs:40}),"Sharp");
});

test("very low available bandwidth and severe encoder pressure use an emergency ceiling",()=>{
  const network=new AdaptiveVideoPolicy("Sharp");
  assert.equal(network.observe({availableOutgoingBitrate:299_999}),"Constrained");
  const cpu=new AdaptiveVideoPolicy("Sharp");
  assert.equal(cpu.observe({qualityLimitationReason:"cpu",encodeMs:120}),"Constrained");
  const queue=new AdaptiveVideoPolicy("Sharp");
  assert.equal(queue.observe({sendQueueMs:500}),"Constrained");
});

test("fresh native capture and render-submit P95 pressure adapt quality with recovery hysteresis",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  const pressure=(captureTimingRevision:number)=>({captureTimingRevision,captureReplyP95Ms:35,renderSubmitP95Ms:8});
  assert.equal(policy.observe(pressure(1)),"Sharp");
  assert.equal(policy.observe(pressure(2)),"Balanced");
  assert.equal(policy.observe(pressure(3)),"Balanced");
  assert.equal(policy.observe(pressure(4)),"Constrained");
  const recovered=(captureTimingRevision:number)=>({captureTimingRevision,captureReplyP95Ms:5,renderSubmitP95Ms:3,availableOutgoingBitrate:8_000_000,rttMs:40});
  assert.equal(policy.observe(recovered(5)),"Constrained");
  assert.equal(policy.observe(recovered(6)),"Constrained");
  assert.equal(policy.observe(recovered(7)),"Balanced");
});

test("fresh GPU image timing P95 adapts quality without treating missing GPU samples as pressure",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  const gpuPressure=(captureTimingRevision:number,captureGpuP95Ms?:number)=>({captureTimingRevision,captureGpuP95Ms});
  assert.equal(policy.observe(gpuPressure(1)) ,"Sharp");
  assert.equal(policy.observe(gpuPressure(2,9)),"Sharp");
  assert.equal(policy.observe(gpuPressure(3,9)),"Balanced");
  assert.equal(policy.observe(gpuPressure(4,9)),"Balanced");
  assert.equal(policy.observe(gpuPressure(5,33)),"Economy");
  assert.equal(policy.observe(gpuPressure(6)),"Economy");
});

test("a repeated capture timing report cannot compound pressure or break hysteresis",()=>{
  const policy=new AdaptiveVideoPolicy("Sharp");
  const severe={captureTimingRevision:1,captureReplyP95Ms:75};
  assert.equal(policy.observe(severe),"Constrained");
  assert.equal(policy.observe(severe),"Constrained");
  assert.equal(policy.observe({...severe,captureTimingRevision:2}),"Economy");
  assert.equal(policy.observe({...severe,captureTimingRevision:2}),"Economy");

  const mildPolicy=new AdaptiveVideoPolicy("Sharp");
  const mild={captureReplyP95Ms:35,renderSubmitP95Ms:8};
  assert.equal(mildPolicy.observe({...mild,captureTimingRevision:1}),"Sharp");
  assert.equal(mildPolicy.observe({...mild,captureTimingRevision:1}),"Sharp");
  assert.equal(mildPolicy.observe({...mild,captureTimingRevision:2}),"Balanced");
  assert.equal(mildPolicy.observe({...mild,captureTimingRevision:2}),"Balanced");
});

test("severe native capture or WebView submission pressure drops two levels immediately",()=>{
  for (const sample of [
    {captureReplyP95Ms:75},
    {renderSubmitP95Ms:50},
  ]) {
    const policy=new AdaptiveVideoPolicy("Sharp");
    assert.equal(policy.observe(sample),"Constrained");
  }
});

test("unavailable or invalid capture timing cannot change the quality ceiling",()=>{
  const withoutTiming = new AdaptiveVideoPolicy("Sharp");
  const withInvalidTiming = new AdaptiveVideoPolicy("Sharp");
  for (const sample of [
    {},
    {captureReplyP95Ms:Number.NaN,renderSubmitP95Ms:Number.POSITIVE_INFINITY},
    {captureReplyP95Ms:-1,renderSubmitP95Ms:-1},
    {captureTimingRevision:Number.NaN,captureReplyP95Ms:100,renderSubmitP95Ms:100},
  ]) {
    assert.equal(withInvalidTiming.observe(sample), withoutTiming.observe({}));
    assert.equal(withInvalidTiming.current, "Sharp");
  }
});
