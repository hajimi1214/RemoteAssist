import assert from "node:assert/strict";
import test from "node:test";
import { ReceiveBufferPolicy, ReceiveQualityPolicy, receiveJitterBufferTarget } from "./receiveBuffer.ts";

test("legacy receiver hint preserves its low-latency and immediate pressure targets", () => {
  assert.equal(receiveJitterBufferTarget(false), 15);
  assert.equal(receiveJitterBufferTarget(false, {packetLossPercent: 0.5, jitterMs: 4}), 15);
  assert.equal(receiveJitterBufferTarget(true), 10);
  assert.equal(receiveJitterBufferTarget(true, {packetLossPercent: 0.5, jitterMs: 4}), 10);
  assert.equal(receiveJitterBufferTarget(true, {packetLossPercent: 3}), 40);
  assert.equal(receiveJitterBufferTarget(false, {jitterMs: 20}), 30);
  assert.equal(receiveJitterBufferTarget(false, {packetLossPercent: Number.NaN, jitterMs: Number.POSITIVE_INFINITY}), 15);
  assert.equal(receiveJitterBufferTarget(false, {packetLossPercent: 101, jitterMs: 20}), 30);
});

test("interactive input requests a shorter healthy jitter target without bypassing pressure buffering", () => {
  const policy = new ReceiveBufferPolicy();
  assert.equal(policy.target(false, true), 5);
  assert.equal(policy.target(true, true), 5);
  assert.equal(receiveJitterBufferTarget(false, undefined, true), 5);
  assert.equal(receiveJitterBufferTarget(true, {packetLossPercent: 3}, true), 40);
  assert.equal(receiveJitterBufferTarget(false, {freezeDelta: 1}, true), 30);

  policy.observe({packetLossPercent: 3}, 0);
  policy.observe({packetLossPercent: 3}, 2_000);
  policy.observe({packetLossPercent: 3}, 4_000);
  assert.equal(policy.target(false, true), 30, "sustained pressure keeps the safety target during interaction");
});

test("policy starts low-latency and degrades only after three loss samples over four seconds", () => {
  const policy = new ReceiveBufferPolicy();
  const otherPeer = new ReceiveBufferPolicy();

  policy.observe({packetLossPercent: 3}, 0);
  assert.equal(policy.target(false), 15);
  policy.observe({packetLossPercent: 3}, 2_000);
  assert.equal(policy.target(true), 10);
  policy.observe({packetLossPercent: 3}, 4_000);

  assert.equal(policy.target(false), 30);
  assert.equal(policy.target(true), 40);
  assert.equal(otherPeer.target(false), 15);
  assert.equal(otherPeer.target(true), 10);
});

test("policy degrades on sustained WebRTC jitter measured in milliseconds", () => {
  const policy = new ReceiveBufferPolicy();

  policy.observe({jitterMs: 20}, 0);
  policy.observe({jitterMs: 25}, 2_000);
  assert.equal(policy.target(false), 15);
  policy.observe({jitterMs: 20}, 4_000);

  assert.equal(policy.target(false), 30);
});

test("policy degrades when the receiver jitter buffer itself stays delayed", () => {
  const policy = new ReceiveBufferPolicy();

  policy.observe({jitterBufferMs: 150}, 0);
  policy.observe({jitterBufferMs: 180}, 2_000);
  assert.equal(policy.target(false), 15);
  policy.observe({jitterBufferMs: 160}, 4_000);

  assert.equal(policy.target(false), 30);
});

test("sustained severe network pressure escalates from moderate to high receive buffering",()=>{
  for(const severe of [{packetLossPercent:10},{jitterMs:50}]){
    const policy=new ReceiveBufferPolicy();
    assert.equal(policy.target(false),15);
    policy.observe(severe,0);
    assert.equal(policy.target(false),15,"one severe sample does not add buffering latency");
    policy.observe(severe,2_000);
    assert.equal(policy.target(false),15,"two severe samples do not complete the pressure window");
    policy.observe(severe,4_000);
    assert.equal(policy.target(false),50);
    assert.equal(policy.target(true),60);
  }
});

test("alternating ordinary and severe network pressure still degrades buffering while severe escalation remains sustained",()=>{
  const policy=new ReceiveBufferPolicy();
  policy.observe({jitterMs:20},0);
  policy.observe({jitterMs:50},2_000);
  assert.equal(policy.target(false),15);
  policy.observe({jitterMs:25},4_000);
  assert.equal(policy.target(false),30,"all pressure samples contribute to the moderate receive-buffer tier");
  policy.observe({jitterMs:50},6_000);
  assert.equal(policy.target(false),30,"a single severe sample after moderate pressure does not escalate");
  policy.observe({jitterMs:50},8_000);
  assert.equal(policy.target(false),30,"two severe reports are still insufficient for escalation");
  policy.observe({jitterMs:50},10_000);
  assert.equal(policy.target(false),50,"three consecutive severe reports spanning four seconds escalate the buffer");
});

test("severe pressure escalates an existing moderate receive buffer only after a fresh sustained window",()=>{
  const policy=new ReceiveBufferPolicy();
  for(const time of [0,2_000,4_000])policy.observe({packetLossPercent:3},time);
  assert.equal(policy.target(false),30);
  const severe={jitterMs:50};
  for(const time of [6_000,8_000]){
    policy.observe(severe,time);
    assert.equal(policy.target(false),30,"partial severe evidence preserves the current tier");
  }
  policy.observe(severe,10_000);
  assert.equal(policy.target(false),50);
});

test("fresh freezes raise buffering in bounded steps and healthy windows recover one step at a time",()=>{
  const policy=new ReceiveBufferPolicy();
  policy.observe({freezeDelta:0,packetLossPercent:.5,jitterMs:5},0);
  policy.observe({freezeDelta:1,packetLossPercent:.5,jitterMs:5},2_000);
  assert.equal(policy.target(false),30);
  assert.equal(policy.target(true),40);

  const healthy={packetLossPercent:.5,jitterMs:5,freezeDelta:0};
  policy.observe(healthy,4_000);
  policy.observe(healthy,6_000);
  policy.observe({...healthy,freezeDelta:1},8_000);
  assert.equal(policy.target(false),50,"a repeated freeze raises the preferred buffer one bounded step");
  assert.equal(policy.target(true),60);
  for(let time=10_000;time<20_000;time+=2_000){
    policy.observe(healthy,time);
    assert.equal(policy.target(false),50,"the stronger post-freeze buffer stays until six stable windows span ten seconds");
  }
  policy.observe(healthy,20_000);
  assert.equal(policy.target(false),30,"the first healthy recovery window lowers only one buffer step");
  for(let time=22_000;time<32_000;time+=2_000){
    policy.observe(healthy,time);
    assert.equal(policy.target(false),30,"the receiver remains on the intermediate target during the second healthy window");
  }
  policy.observe(healthy,32_000);
  assert.equal(policy.target(false),15);
});

test("multiple freezes within one fresh stats window request the high buffer tier immediately",()=>{
  const policy=new ReceiveBufferPolicy();
  policy.observe({packetLossPercent:.5,jitterMs:5,freezeDelta:0},0);
  policy.observe({packetLossPercent:.5,jitterMs:5,freezeDelta:2},2_000);
  assert.equal(policy.target(false),50);
  assert.equal(policy.target(true),60);
});

test("continuous freeze evidence keeps the high buffer tier fresh beyond five seconds",()=>{
  const policy=new ReceiveBufferPolicy();
  for(const time of [0,2_000,4_000,6_000,8_000,10_000])policy.observe({freezeDelta:1},time);
  assert.equal(policy.target(false),50,"ongoing freezes must not expire their own pressure evidence");
  assert.equal(policy.target(true),60);
});

test("automatic receiver quality lowers on sustained freezes and recovers only after stable decode windows",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({freezeDelta:1,decodeMs:20,droppedFramePercent:0},0),undefined);
  assert.equal(policy.observe({freezeDelta:1,decodeMs:20,droppedFramePercent:0},2_000),"economy");
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},4_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},6_000),undefined);
  assert.equal(policy.observe({freezeDelta:1,decodeMs:20,droppedFramePercent:0},8_000),undefined,"a new freeze resets healthy recovery history");
  for(const time of [10_000,12_000,14_000,16_000,18_000])assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},time),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},20_000),"auto");
});

test("automatic receiver quality reacts to sustained WebView presentation pressure",()=>{
  const policy=new ReceiveQualityPolicy();
  const pressured={presentationFps:12,presentationIntervalP95Ms:120};
  assert.equal(policy.observe(pressured,0),undefined);
  assert.equal(policy.observe(pressured,2_000),"economy");
  const healthy={presentationFps:30,presentationIntervalP95Ms:25};
  for(const time of [4_000,6_000,8_000,10_000,12_000])assert.equal(policy.observe(healthy,time),undefined);
  assert.equal(policy.observe(healthy,14_000),"auto");
});

test("severe receive freezes, decode stalls and packet loss lower quality immediately",()=>{
  const severeSamples=[
    {freezeDelta:2},
    {packetLossPercent:25},
    {decodeMs:120},
    {droppedFramePercent:60},
    {jitterBufferMs:300},
    {presentationIntervalMaxMs:1_000},
  ];
  for(const sample of severeSamples){
    const policy=new ReceiveQualityPolicy();
    assert.equal(policy.observe(sample,0),"economy",JSON.stringify(sample));
    assert.equal(policy.observe(sample,2_000),undefined,"continued pressure does not emit duplicate mode changes");
  }
});

test("extreme finite receive statistics cannot fabricate severe quality pressure",()=>{
  for(const sample of [
    {freezeDelta:Number.MAX_SAFE_INTEGER},
    {decodeMs:Number.MAX_VALUE},
    {jitterBufferMs:Number.MAX_VALUE},
    {presentationIntervalP99Ms:Number.MAX_VALUE},
    {presentationIntervalMaxMs:Number.MAX_VALUE},
  ]){
    const policy=new ReceiveQualityPolicy();
    assert.equal(policy.observe(sample,0),undefined,JSON.stringify(sample));
  }
});

test("automatic receiver quality can recover at the authenticated economy frame target",()=>{
  for(const targetFps of [5,15,30,60,90]){
    const policy=new ReceiveQualityPolicy();
    const pressured={presentationFps:1,presentationTargetFps:targetFps};
    assert.equal(policy.observe(pressured,0),undefined);
    assert.equal(policy.observe(pressured,2_000),"economy");
    const frameIntervalMs=1000/targetFps;
    const healthy={presentationFps:targetFps,presentationTargetFps:targetFps,presentationIntervalP95Ms:frameIntervalMs,presentationIntervalP99Ms:frameIntervalMs,presentationIntervalMaxMs:frameIntervalMs};
    for(const time of [4_000,6_000,8_000,10_000,12_000])assert.equal(policy.observe(healthy,time),undefined);
    assert.equal(policy.observe(healthy,14_000),"auto",`${targetFps} FPS at its intended cadence can recover after the full healthy window`);
    assert.equal(policy.observe(healthy,16_000),undefined);
    assert.equal(policy.observe(healthy,18_000),undefined,"the intended low cadence does not force economy again");
  }
});

test("automatic receiver quality reacts when presentation falls behind a high authenticated sender target",()=>{
  const policy=new ReceiveQualityPolicy();
  const pressured={presentationFps:30,presentationTargetFps:60,presentationIntervalP95Ms:33.3};
  assert.equal(policy.observe(pressured,0),undefined);
  assert.equal(policy.observe(pressured,2_000),"economy");
});

test("a stream arriving without decoded frames immediately requests economy exactly once",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({streamArrivedWithoutDecode:true},0),"economy");
  assert.equal(policy.observe({streamArrivedWithoutDecode:true},1),undefined);
  assert.equal(new ReceiveQualityPolicy().observe({streamArrivedWithoutDecode:false},0),undefined);
  assert.equal(new ReceiveQualityPolicy().observe({},0),undefined);
});

test("missing or invalid sender targets keep the original presentation thresholds",()=>{
  for(const presentationTargetFps of [undefined,0,4.9,-1,Number.NaN,Number.POSITIVE_INFINITY,121]){
    const policy=new ReceiveQualityPolicy();
    const sample={presentationFps:15,presentationTargetFps,presentationIntervalP95Ms:1000/15};
    assert.equal(policy.observe(sample,0),undefined);
    assert.equal(policy.observe(sample,2_000),"economy");
  }
});

test("a low sender target cannot hide receive loss or presentation stalls during recovery",()=>{
  for(const pressure of [{packetLossPercent:5},{freezeDelta:1},{presentationFps:6},{presentationIntervalP95Ms:150},{presentationIntervalP99Ms:250},{presentationIntervalMaxMs:600}]){
    const policy=new ReceiveQualityPolicy();
    assert.equal(policy.observe({freezeDelta:1},0),undefined);
    assert.equal(policy.observe({freezeDelta:1},2_000),"economy");
    const healthy={presentationTargetFps:15,presentationFps:15,presentationIntervalP95Ms:1000/15};
    for(const time of [4_000,6_000,8_000,10_000,12_000,14_000])assert.equal(policy.observe({...healthy,...pressure},time),undefined);
    for(const time of [16_000,18_000,20_000,22_000,24_000])assert.equal(policy.observe(healthy,time),undefined);
    assert.equal(policy.observe(healthy,26_000),"auto");
  }
});

test("automatic receiver quality reacts to sustained jitter-buffer delay",()=>{
  const policy=new ReceiveQualityPolicy();
  const pressured={jitterBufferMs:180};
  assert.equal(policy.observe(pressured,0),undefined);
  assert.equal(policy.observe(pressured,2_000),"economy");
  const healthy={jitterBufferMs:40};
  for(const time of [4_000,6_000,8_000,10_000,12_000])assert.equal(policy.observe(healthy,time),undefined);
  assert.equal(policy.observe(healthy,14_000),"auto");
});

test("automatic receiver quality reacts to sustained host RTP send queue",()=>{
  const policy=new ReceiveQualityPolicy();
  const pressured={remoteSendQueueMs:60,decodeMs:20,droppedFramePercent:0};
  assert.equal(policy.observe(pressured,0),undefined);
  assert.equal(policy.observe(pressured,2_000),"economy");
  const healthy={remoteSendQueueMs:0,decodeMs:20,droppedFramePercent:0};
  for(const time of [4_000,6_000,8_000,10_000,12_000])assert.equal(policy.observe(healthy,time),undefined);
  assert.equal(policy.observe(healthy,14_000),"auto");
});

test("severe host RTP send queue lowers receiver quality immediately",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({remoteSendQueueMs:250},0),"economy");
  assert.equal(policy.observe({remoteSendQueueMs:250},2_000),undefined);
});

test("automatic receiver quality reacts to sustained browser decoder inefficiency",()=>{
  const policy=new ReceiveQualityPolicy();
  const pressured={decoderPowerEfficient:false,decodeMs:20,droppedFramePercent:0};
  assert.equal(policy.observe(pressured,0),undefined);
  assert.equal(policy.observe(pressured,2_000),"economy");
  const healthy={decoderPowerEfficient:true,decodeMs:20,droppedFramePercent:0};
  for(const time of [4_000,6_000,8_000,10_000,12_000])assert.equal(policy.observe(healthy,time),undefined);
  assert.equal(policy.observe(healthy,14_000),"auto");
});

test("stale receive quality evidence releases an automatic economy reduction",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({decoderPowerEfficient:false},0),undefined);
  assert.equal(policy.observe({decoderPowerEfficient:false},2_000),"economy");
  assert.equal(policy.observe(undefined,7_001),"auto");
  assert.equal(policy.observe({decoderPowerEfficient:false},8_000),undefined);
});

test("fresh pressure keeps economy active when stale evidence would otherwise release it",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({decodeMs:60},0),undefined);
  assert.equal(policy.observe({decodeMs:60},2_000),"economy");
  assert.equal(policy.observe({decodeMs:60},7_001),undefined,"fresh pressure renews the reduced mode instead of briefly restoring a high-quality profile");
  assert.equal(policy.observe({decodeMs:60},9_001),undefined,"continued pressure keeps economy active");
  const healthy={decodeMs:20,droppedFramePercent:0};
  for(const time of [11_001,13_001,15_001,17_001,19_001])assert.equal(policy.observe(healthy,time),undefined);
  assert.equal(policy.observe(healthy,21_001),"auto","recovery still requires the full healthy hysteresis window");
});

test("automatic receiver quality reacts to a long presentation pause with fewer than one hundred samples",()=>{
  const policy=new ReceiveQualityPolicy();
  const pressured={presentationFps:30,presentationIntervalP95Ms:35,presentationIntervalMaxMs:600};
  assert.equal(policy.observe(pressured,0),undefined);
  assert.equal(policy.observe(pressured,2_000),"economy");
  const healthy={presentationFps:30,presentationIntervalP95Ms:25,presentationIntervalMaxMs:80};
  for(const time of [4_000,6_000,8_000,10_000,12_000])assert.equal(policy.observe(healthy,time),undefined);
  assert.equal(policy.observe(healthy,14_000),"auto");
});

test("invalid or missing receive quality stats never force a mode or complete recovery",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({freezeDelta:NaN,decodeMs:Infinity,droppedFramePercent:101},0),undefined);
  assert.equal(policy.observe(undefined,2_000),undefined);
  assert.equal(policy.observe({freezeDelta:1,decodeMs:10},4_000),undefined);
  assert.equal(policy.observe({freezeDelta:1,decodeMs:10},6_000),"economy");
  for(const time of [8_000,10_000,12_000,14_000,16_000,18_000])assert.equal(policy.observe({freezeDelta:0},time),undefined);
});

test("automatic quality recovery requires every available decode and drop metric to be healthy",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({freezeDelta:1,decodeMs:20,droppedFramePercent:0},0),undefined);
  assert.equal(policy.observe({freezeDelta:1,decodeMs:20,droppedFramePercent:0},2_000),"economy");
  for(const time of [4_000,6_000,8_000,10_000,12_000,14_000]){
    assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:10},time),undefined,"moderate loss of frames blocks the recovery streak despite low decode time");
  }
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},16_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},18_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},20_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},22_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},24_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,decodeMs:20,droppedFramePercent:0},26_000),"auto");
});

test("automatic receiver quality recovers from healthy measurements when freeze counters are unavailable",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({packetLossPercent:5,decodeMs:20,droppedFramePercent:0},0),undefined);
  assert.equal(policy.observe({packetLossPercent:5,decodeMs:20,droppedFramePercent:0},2_000),"economy");
  for(const time of [4_000,6_000,8_000,10_000,12_000]){
    assert.equal(policy.observe({packetLossPercent:0,decodeMs:20,droppedFramePercent:0},time),undefined);
  }
  assert.equal(policy.observe({packetLossPercent:0,decodeMs:20,droppedFramePercent:0},14_000),"auto");
});

test("an invalid freeze counter blocks recovery while available healthy metrics do not",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({packetLossPercent:5,decodeMs:20,droppedFramePercent:0},0),undefined);
  assert.equal(policy.observe({packetLossPercent:5,decodeMs:20,droppedFramePercent:0},2_000),"economy");
  for(const time of [4_000,6_000,8_000,10_000,12_000,14_000]){
    assert.equal(policy.observe({freezeDelta:Number.NaN,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},time),undefined);
  }
  for(const time of [16_000,18_000,20_000,22_000,24_000])assert.equal(policy.observe({packetLossPercent:0,decodeMs:20,droppedFramePercent:0},time),undefined);
  assert.equal(policy.observe({packetLossPercent:0,decodeMs:20,droppedFramePercent:0},26_000),"auto");
});

test("sustained packet loss requests lower sender quality and transitional loss blocks recovery",()=>{
  const policy=new ReceiveQualityPolicy();
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:5,decodeMs:20,droppedFramePercent:0},0),undefined);
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:5,decodeMs:20,droppedFramePercent:0},2_000),"economy");
  for(const time of [4_000,6_000,8_000,10_000,12_000,14_000]){
    assert.equal(policy.observe({freezeDelta:0,packetLossPercent:2,decodeMs:20,droppedFramePercent:0},time),undefined,"moderate loss is neither emergency pressure nor a healthy recovery sample");
  }
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},16_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},18_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},20_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},22_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},24_000),undefined);
  assert.equal(policy.observe({freezeDelta:0,packetLossPercent:0,decodeMs:20,droppedFramePercent:0},26_000),"auto");
});

test("transitional and missing samples break pressure streaks without changing the target", () => {
  const policy = new ReceiveBufferPolicy();

  policy.observe({packetLossPercent: 3}, 0);
  policy.observe({packetLossPercent: 3}, 2_000);
  policy.observe({packetLossPercent: 2}, 4_000);
  policy.observe({packetLossPercent: 3}, 6_000);
  policy.observe(undefined, 8_000);
  policy.observe({packetLossPercent: 3}, 10_000);
  policy.observe({packetLossPercent: 3}, 12_000);
  assert.equal(policy.target(false), 15);
  policy.observe({packetLossPercent: 3}, 14_000);

  assert.equal(policy.target(false), 30);
});

test("policy recovers only after six clearly healthy samples over ten seconds", () => {
  const policy = new ReceiveBufferPolicy();
  policy.observe({packetLossPercent: 3}, 0);
  policy.observe({packetLossPercent: 3}, 2_000);
  policy.observe({packetLossPercent: 3}, 4_000);

  for (let index = 0; index < 5; index += 1) {
    policy.observe({packetLossPercent: 0.5, jitterMs: 5}, 6_000 + index * 2_000);
  }
  assert.equal(policy.target(true), 40);
  policy.observe({packetLossPercent: 0.5, jitterMs: 5}, 16_000);

  assert.equal(policy.target(true), 10);
});

test("stale receive evidence releases an elevated buffer target",()=>{
  const policy=new ReceiveBufferPolicy();
  policy.observe({packetLossPercent:3},0);
  policy.observe({packetLossPercent:3},2_000);
  policy.observe({packetLossPercent:3},4_000);
  assert.equal(policy.target(false),30);
  policy.observe(undefined,9_001);
  assert.equal(policy.target(false),15,"missing stats cannot keep a high-latency buffer indefinitely");
});

test("zero freeze deltas recover an elevated buffer when network counters are unavailable",()=>{
  const policy=new ReceiveBufferPolicy();
  policy.observe({freezeDelta:1},0);
  assert.equal(policy.target(false),30);
  for(const time of [2_000,4_000,6_000,8_000,10_000]){
    policy.observe({freezeDelta:0},time);
    assert.equal(policy.target(false),30);
  }
  policy.observe({freezeDelta:0},12_000);
  assert.equal(policy.target(false),15,"freeze-only healthy windows return to the low-latency target after the full recovery hysteresis");
});

test("missing invalid and transitional samples cannot manufacture recovery after stale pressure expires", () => {
  const policy = new ReceiveBufferPolicy();
  policy.observe({jitterMs: 20}, 0);
  policy.observe({jitterMs: 20}, 2_000);
  policy.observe({jitterMs: 20}, 4_000);

  policy.observe({packetLossPercent: Number.NaN, jitterMs: Number.POSITIVE_INFINITY}, 6_000);
  policy.observe(undefined, 8_000);
  policy.observe({packetLossPercent: 2, jitterMs: 15}, 10_000);
  assert.equal(policy.target(false), 15, "stale pressure evidence expires instead of keeping the old high-latency target");

  for (let index = 0; index < 5; index += 1) {
    policy.observe({packetLossPercent: 0.5, jitterMs: 5}, 12_000 + index * 2_000);
  }
  assert.equal(policy.target(false), 15, "healthy samples cannot recover a level that already expired as stale");
  policy.observe({packetLossPercent: 0.5, jitterMs: 5}, 22_000);

  assert.equal(policy.target(false), 15);
});

test("invalid and wholly missing measurements do not degrade initial policy", () => {
  const policy = new ReceiveBufferPolicy();

  policy.observe(undefined, 0);
  policy.observe({}, 2_000);
  policy.observe({packetLossPercent: Number.NaN}, 4_000);
  policy.observe({jitterMs: Number.POSITIVE_INFINITY}, 6_000);
  policy.observe({packetLossPercent: -1, jitterMs: -1}, 8_000);
  policy.observe({packetLossPercent: 101}, 10_000);
  policy.observe({freezeDelta: Number.NaN}, 12_000);
  policy.observe({freezeDelta: -1}, 14_000);

  assert.equal(policy.target(false), 15);
  assert.equal(policy.target(true), 10);
});

test("long observation gaps restart rather than complete a pressure streak", () => {
  const policy = new ReceiveBufferPolicy();

  policy.observe({packetLossPercent: 3}, 0);
  policy.observe({packetLossPercent: 3}, 2_000);
  policy.observe({packetLossPercent: 3}, 10_000);
  policy.observe({packetLossPercent: 3}, 12_000);
  assert.equal(policy.target(false), 15);
  policy.observe({packetLossPercent: 3}, 14_000);

  assert.equal(policy.target(false), 30);
});

test("out-of-order receive-buffer samples are discarded before changing pressure evidence", () => {
  const policy = new ReceiveBufferPolicy();
  policy.observe({ packetLossPercent: 3 }, 0);
  policy.observe({ packetLossPercent: 3 }, 2_000);
  policy.observe({ packetLossPercent: 3 }, 1_000);
  policy.observe({ packetLossPercent: 3 }, 4_000);
  policy.observe({ packetLossPercent: 3 }, 6_000);
  assert.equal(policy.target(false), 15, "a stale sample cannot complete the pressure window");
  policy.observe({ packetLossPercent: 3 }, 8_000);
  assert.equal(policy.target(false), 30);
});

test("out-of-order receive-quality samples restart recovery evidence without changing the active tier", () => {
  const policy = new ReceiveQualityPolicy();
  const pressured = { freezeDelta: 1, decodeMs: 20, droppedFramePercent: 0 };
  assert.equal(policy.observe(pressured, 0), undefined);
  assert.equal(policy.observe(pressured, 2_000), "economy");
  const healthy = { freezeDelta: 0, decodeMs: 20, droppedFramePercent: 0 };
  for (const time of [4_000, 6_000, 8_000]) assert.equal(policy.observe(healthy, time), undefined);
  assert.equal(policy.observe(healthy, 7_000), undefined);
  for (const time of [10_000, 12_000, 14_000, 16_000, 18_000]) assert.equal(policy.observe(healthy, time), undefined);
  assert.equal(policy.observe(healthy, 20_000), "auto");
});

test("reset clears both active degradation and pending pressure history", () => {
  const policy = new ReceiveBufferPolicy();
  policy.observe({packetLossPercent: 3}, 0);
  policy.observe({packetLossPercent: 3}, 2_000);
  policy.reset();

  policy.observe({packetLossPercent: 3}, 4_000);
  policy.observe({packetLossPercent: 3}, 6_000);
  assert.equal(policy.target(false), 15);
  policy.observe({packetLossPercent: 3}, 8_000);
  assert.equal(policy.target(false), 30);
  policy.reset();

  assert.equal(policy.target(false), 15);
  assert.equal(policy.target(true), 10);
});
