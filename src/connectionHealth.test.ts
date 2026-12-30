import assert from "node:assert/strict";
import test from "node:test";
import { appendTrend, connectionHealth, shouldOfferQueueEconomyAction, trendSegments } from "./connectionHealth.ts";
test("static desktop is not mislabeled as a dead or unhealthy connection",()=>{
  assert.equal(connectionHealth({direction:"receive",route:"P2P",fps:0,bitrateKbps:0}).severity,"normal");
  assert.equal(connectionHealth({direction:"receive",route:"Unknown"}).severity,"pending");
});
test("health advice distinguishes network buffering and processing pressure",()=>{
  assert.equal(connectionHealth({direction:"receive",route:"P2P",packetLossPercent:5}).title,"网络存在丢包");
  assert.equal(connectionHealth({direction:"send",route:"P2P",sendQueueMs:65}).title,"发送排队较高");
  assert.equal(connectionHealth({direction:"send",route:"P2P",qualityLimitation:"cpu"}).title,"电脑端编码压力较高");
});
test("health hints use only pressure counters for the local media direction",()=>{
  assert.equal(connectionHealth({direction:"receive",route:"P2P",fps:25,bitrateKbps:800,sendQueueMs:90}).severity,"normal");
  assert.equal(connectionHealth({direction:"send",route:"P2P",fps:25,bitrateKbps:800,packetLossPercent:8}).severity,"normal");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",jitterBufferMs:140}).title,"接收缓冲较高");
  assert.match(connectionHealth({direction:"receive",route:"P2P",jitterBufferMs:140,jitterBufferTargetMs:30}).detail,/约 140 ms/);
  assert.match(connectionHealth({direction:"receive",route:"P2P",jitterBufferMs:140,jitterBufferTargetMs:30}).detail,/目标约 30 ms/);
  assert.equal(connectionHealth({direction:"send",route:"P2P",qualityLimitation:"cpu"}).title,"电脑端编码压力较高");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",decodeMs:80}).title,"接收端解码压力较高");
  assert.equal(connectionHealth({direction:"send",route:"P2P",fps:0,bitrateKbps:0,encodeMs:0}).title,"当前画面更新较少");
});
test("controller health surfaces peer RTP send queue above the existing threshold",()=>{
  const controllerSample={direction:"receive" as const,route:"P2P" as const,fps:30,bitrateKbps:800};
  for(const remoteSendQueueMs of [0,35,50])assert.equal(connectionHealth({...controllerSample,remoteSendQueueMs}).severity,"normal");
  const warning=connectionHealth({...controllerSample,remoteSendQueueMs:65});
  assert.equal(warning.severity,"warning");
  assert.equal(warning.title,"电脑端 RTP 发送排队较高");
  assert.match(warning.detail,/视频 RTP 平均发送排队约 65 ms/);
  assert.match(warning.detail,/发送侧媒体包/);
  assert.doesNotMatch(warning.detail,/RTT|鼠标|端到端/);
});
test("queue economy action requires a connected quality-capable controller above threshold",()=>{
  const sample={direction:"receive" as const,route:"P2P" as const,remoteSendQueueMs:65};
  assert.equal(shouldOfferQueueEconomyAction(sample,true,true,"auto"),true);
  assert.equal(shouldOfferQueueEconomyAction({...sample,remoteSendQueueMs:50},true,true,"auto"),false);
  for(const remoteSendQueueMs of [undefined,-1,Number.NaN,Number.POSITIVE_INFINITY])
    assert.equal(shouldOfferQueueEconomyAction({...sample,remoteSendQueueMs},true,true,"auto"),false);
  assert.equal(shouldOfferQueueEconomyAction(sample,false,true,"auto"),false);
  assert.equal(shouldOfferQueueEconomyAction(sample,true,false,"auto"),false);
  assert.equal(shouldOfferQueueEconomyAction(sample,true,true,"economy"),false);
  assert.equal(shouldOfferQueueEconomyAction({...sample,direction:"send"},true,true,"auto"),false);
  assert.equal(shouldOfferQueueEconomyAction(null,true,true,"auto"),false);
  assert.equal(shouldOfferQueueEconomyAction({...sample,remoteSendQueueMs:undefined,jitterMs:20},true,true,"auto"),true);
  assert.equal(shouldOfferQueueEconomyAction({...sample,remoteSendQueueMs:undefined,jitterMs:19,jitterBufferMs:120},true,true,"auto"),false);
  assert.equal(shouldOfferQueueEconomyAction({...sample,remoteSendQueueMs:undefined,jitterBufferMs:121},true,true,"auto"),true);
});
test("missing, invalid and sender-side remote queue samples do not create controller advice",()=>{
  const controllerSample={direction:"receive" as const,route:"P2P" as const,fps:30,bitrateKbps:800};
  for(const remoteSendQueueMs of [undefined,Number.NaN,Number.POSITIVE_INFINITY,-1]){
    assert.equal(connectionHealth({...controllerSample,remoteSendQueueMs}).severity,"normal");
  }
  const senderSample=connectionHealth({direction:"send",route:"P2P",fps:30,bitrateKbps:800,remoteSendQueueMs:65});
  assert.notEqual(senderSample.title,"电脑端 RTP 发送排队较高");
});
test("recent receive freezes surface a recovery hint without mislabeling sender telemetry",()=>{
  assert.equal(connectionHealth({direction:"receive",route:"P2P",freezeDelta:1}).title,"近期画面出现冻结");
  assert.match(connectionHealth({direction:"receive",route:"P2P",freezeDelta:1}).detail,/可能未生效/);
  const supported=connectionHealth({direction:"receive",route:"P2P",freezeDelta:1,jitterBufferTargetMs:30});
  assert.match(supported.detail,/请求 30 ms/);assert.match(supported.detail,/由浏览器决定/);
  assert.match(connectionHealth({direction:"receive",route:"P2P",freezeDelta:1,jitterBufferTargetMs:Infinity}).detail,/可能未生效/);
  assert.equal(connectionHealth({direction:"receive",route:"P2P",freezeDelta:0}).severity,"pending");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",freezeDelta:Number.POSITIVE_INFINITY}).severity,"pending");
  assert.equal(connectionHealth({direction:"send",route:"P2P",freezeDelta:2}).severity,"pending");
});
test("receive health surfaces a slow first frame without calling it end-to-end latency",()=>{
  const advice=connectionHealth({direction:"receive",route:"P2P",fps:30,bitrateKbps:800,connectToFirstPresentedFrameMs:2_500});
  assert.equal(advice.severity,"warning");
  assert.equal(advice.title,"首帧等待较久");
  assert.match(advice.detail,/约 2500 ms/);
  assert.match(advice.detail,/不是端到端输入延迟/);
  assert.equal(connectionHealth({direction:"receive",route:"P2P",fps:30,connectToFirstPresentedFrameMs:2_499}).severity,"normal");
  assert.equal(connectionHealth({direction:"send",route:"P2P",fps:30,connectToFirstPresentedFrameMs:5_000}).severity,"normal");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",fps:30,connectToFirstPresentedFrameMs:Infinity}).severity,"normal");
});
test("health advice surfaces dropped-frame pressure without calling it network loss",()=>{
  const receive=connectionHealth({direction:"receive",route:"P2P",droppedFramePercent:12});
  assert.equal(receive.severity,"warning");
  assert.equal(receive.title,"接收端丢弃帧偏高");
  assert.match(receive.detail,/不等同于网络丢包/);
  const send=connectionHealth({direction:"send",route:"P2P",droppedFramePercent:15});
  assert.equal(send.severity,"warning");
  assert.equal(send.title,"电脑端编码前丢弃帧偏高");
  for(const value of [undefined,-1,Number.NaN,101])
    assert.equal(connectionHealth({direction:"receive",route:"P2P",droppedFramePercent:value}).severity,"pending");
});
test("receive health surfaces long-tail presentation stalls",()=>{
  const advice=connectionHealth({direction:"receive",route:"P2P",presentation:{samples:120,presentedFrames:120,fps:30,intervalP50Ms:33.3,intervalP95Ms:35,intervalP99Ms:240,intervalMaxMs:600}});
  assert.equal(advice.severity,"warning");
  assert.equal(advice.title,"画面呈现出现长尾停顿");
  assert.match(advice.detail,/自动画质/);
});
test("receive health surfaces P95 presentation pressure before P99 is available",()=>{
  const advice=connectionHealth({direction:"receive",route:"P2P",presentation:{samples:20,presentedFrames:20,fps:30,intervalP50Ms:33.3,intervalP95Ms:120}});
  assert.equal(advice.severity,"warning");
  assert.equal(advice.title,"画面呈现 P95 间隔偏高");
  assert.match(advice.detail,/不等同于网络丢包/);
});
test("health advice surfaces capture pipeline pressure without claiming end-to-end latency",()=>{
  const base={direction:"send" as const,route:"P2P" as const,fps:60,bitrateKbps:8_000};
  const reply=connectionHealth({...base,captureTiming:{samples:20,replyP95Ms:30,renderSubmitP95Ms:4}});
  assert.equal(reply.title,"电脑取帧响应偏高");assert.match(reply.detail,/等待、复制与 IPC/);
  const render=connectionHealth({...base,captureTiming:{samples:20,replyP95Ms:4,renderSubmitP95Ms:20}});
  assert.equal(render.title,"绘制提交耗时偏高");assert.match(render.detail,/不等于显示扫描/);
  const gpu=connectionHealth({...base,captureTiming:{samples:20,replyP95Ms:4,renderSubmitP95Ms:4,gpuImageTiming:{samples:20,p50Ms:4,p95Ms:10}}});
  assert.equal(gpu.title,"GPU 图像更新耗时偏高");assert.match(gpu.detail,/不代表硬件视频编码/);
  assert.equal(connectionHealth({...base,captureTiming:{samples:19,replyP95Ms:30}}).severity,"normal");
});
test("health advice surfaces repeated capture request failures without claiming a root cause",()=>{
  const advice=connectionHealth({direction:"send",route:"P2P",fps:30,bitrateKbps:2_000,captureTiming:{samples:20,replyP95Ms:4,renderSubmitP95Ms:4,capture:{windowMs:5_000,requests:60,pixelFrames:50,fullFrames:2,deltaFrames:48,cursorPackets:2,emptyResponses:3,failedRequests:5,deltaRectangles:60}}});
  assert.equal(advice.severity,"warning");
  assert.equal(advice.title,"电脑端取帧请求持续失败");
  assert.match(advice.detail,/5\/60/);
  assert.match(advice.detail,/可能包含已重试/);
  assert.match(advice.detail,/手动结束并重新连接/);
  assert.equal(connectionHealth({direction:"send",route:"P2P",fps:30,bitrateKbps:2_000,captureTiming:{samples:20,replyP95Ms:4,renderSubmitP95Ms:4,capture:{windowMs:5_000,requests:60,pixelFrames:58,fullFrames:2,deltaFrames:56,cursorPackets:1,emptyResponses:1,failedRequests:2,deltaRectangles:60}}}).severity,"normal");
});
test("receive health surfaces sustained presentation below the authenticated sender target",()=>{
  const advice=connectionHealth({direction:"receive",route:"P2P",remoteTargetFps:60,presentation:{samples:20,presentedFrames:20,fps:30,intervalP50Ms:33.3,intervalP95Ms:35}});
  assert.equal(advice.severity,"warning");
  assert.equal(advice.title,"接收呈现帧率低于发送目标");
  assert.match(advice.detail,/解码或 GPU 压力/);
});
test("sender health explains remote RTCP packet loss separately from local queue pressure",()=>{
  assert.equal(connectionHealth({direction:"send",route:"P2P",remotePacketLossPercent:8}).title,"远端反馈存在丢包");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",remotePacketLossPercent:8}).severity,"pending");
  assert.equal(connectionHealth({direction:"send",route:"P2P",remotePacketLossPercent:2}).severity,"pending");
});
test("sender diagnostics distinguish sustained peer jitter from receive jitter",()=>{
  const warning=connectionHealth({direction:"send",route:"P2P",remoteJitterMs:50});
  assert.equal(warning.severity,"warning");
  assert.equal(warning.title,"远端反馈视频抖动偏高");
  assert.match(warning.detail,/降低画质档位/);
  assert.match(warning.detail,/连续高抖动反馈时发送端会收紧码率/);
  assert.match(warning.detail,/单次采样不代表链路故障/);
  assert.equal(connectionHealth({direction:"send",route:"P2P",remoteJitterMs:34}).severity,"pending");
  assert.equal(connectionHealth({direction:"send",route:"P2P",remoteJitterMs:Infinity}).severity,"pending");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",remoteJitterMs:50}).severity,"pending");
});
test("encoder efficiency telemetry is exposed without claiming hardware acceleration",()=>{
  const inefficient=connectionHealth({direction:"send",route:"P2P",encoderPowerEfficient:false});
  assert.equal(inefficient.severity,"normal");
  assert.match(inefficient.title,/未报告高能效/);
  assert.match(inefficient.detail,/不能单独判断是否使用硬件编码/);
  assert.match(inefficient.detail,/自动模式/);
  const efficient=connectionHealth({direction:"send",route:"P2P",encoderPowerEfficient:true});
  assert.equal(efficient.severity,"normal");
  assert.match(efficient.detail,/不等于硬件编码保证/);
  assert.equal(connectionHealth({direction:"send",route:"P2P",encoderPowerEfficient:false,encodeMs:80}).title,"电脑端编码压力较高");
  assert.equal(connectionHealth({direction:"send",route:"P2P",encoderPowerEfficient:false,sendQueueMs:65}).title,"发送排队较高");
  assert.equal(connectionHealth({direction:"receive",route:"P2P",encoderPowerEfficient:false}).severity,"pending");
});
test("decoder efficiency telemetry is exposed without claiming hardware acceleration",()=>{
  const inefficient=connectionHealth({direction:"receive",route:"P2P",decoderPowerEfficient:false});
  assert.equal(inefficient.severity,"normal");
  assert.match(inefficient.title,/未报告高能效/);
  assert.match(inefficient.detail,/不等于硬件解码保证/);
  assert.match(inefficient.detail,/流畅模式/);
  const efficient=connectionHealth({direction:"receive",route:"P2P",decoderPowerEfficient:true});
  assert.equal(efficient.severity,"normal");
  assert.match(efficient.title,/报告高能效/);
  assert.match(efficient.detail,/不等于硬件解码保证/);
  assert.equal(connectionHealth({direction:"receive",route:"P2P",decoderPowerEfficient:false,decodeMs:80}).title,"接收端解码压力较高");
  assert.equal(connectionHealth({direction:"send",route:"P2P",decoderPowerEfficient:false}).severity,"pending");
});
test("sender health surfaces a browser target below the configured bitrate ceiling",()=>{
  const advice=connectionHealth({direction:"send",route:"P2P",targetBitrateKbps:8_000,encoderTargetKbps:4_000});
  assert.equal(advice.severity,"warning");
  assert.equal(advice.title,"浏览器编码目标低于上限");
  assert.match(advice.detail,/网络拥塞/);
  assert.match(advice.detail,/硬件编码证明/);
});
test("trends retain only bounded numeric aggregates and age out stale data",()=>{
  let points=[] as ReturnType<typeof appendTrend>;
  for(let i=0;i<100;i++)points=appendTrend(points,{direction:"receive",route:"P2P",rttMs:i,bitrateKbps:Infinity},i*2000);
  assert.equal(points.length,30);assert.equal(points[29].bitrateKbps,undefined);assert.equal(trendSegments(points,"rttMs").join().includes("NaN"),false);
  points=appendTrend(points,{direction:"receive",route:"P2P"},400000);assert.equal(points.length,1);
});
test("missing telemetry leaves a visual gap rather than an invented trend",()=>{
  const segments=trendSegments([{at:0,rttMs:10},{at:2000},{at:4000,rttMs:20}],"rttMs");
  assert.equal(segments.length,2);
});
