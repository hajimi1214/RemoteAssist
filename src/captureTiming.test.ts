import assert from "node:assert/strict";
import test from "node:test";
import { CAPTURE_TIMING_WINDOW, CaptureTimingWindow, parseCaptureTiming } from "./captureTiming.ts";

test("capture timings report bounded p50, p95, p99 and maximum only after enough changed frames",()=>{
  const timing=new CaptureTimingWindow();
  for(let value=0;value<19;value++)timing.add(value,value*2);
  assert.equal(timing.snapshot(),undefined);
  timing.add(19,38);
  assert.deepEqual(timing.snapshot(),{samples:20,replyP50Ms:9,replyP95Ms:18,replyMaxMs:19,renderSubmitP50Ms:18,renderSubmitP95Ms:36,renderSubmitMaxMs:38});
});

test("capture P95 waits until one exceptional frame no longer defines the tail",()=>{
  const timing=new CaptureTimingWindow();
  for(let value=0;value<18;value++)timing.add(value,value);
  timing.add(556,556);
  assert.equal(timing.snapshot(),undefined);
  timing.add(18,18);
  const summary=timing.snapshot();
  assert.equal(summary?.replyP95Ms,18);
  assert.equal(summary?.renderSubmitP95Ms,18);
  assert.equal(summary?.replyMaxMs,556);
});

test("capture timing history stays bounded and ignores invalid measurements",()=>{
  const timing=new CaptureTimingWindow();
  timing.add(Number.NaN,1);timing.add(1,Number.POSITIVE_INFINITY);timing.add(-1,1);
  for(let value=0;value<=CAPTURE_TIMING_WINDOW;value++)timing.add(value,value);
  const result=timing.snapshot();
  assert.equal(result?.samples,CAPTURE_TIMING_WINDOW);
  assert.equal(result?.replyP50Ms,150);
  assert.equal(result?.replyP95Ms,285);
  assert.equal(result?.replyP99Ms,297);
  assert.equal(result?.replyMaxMs,300);
});

test("capture timing exposes maximum latency before the P99 sample threshold",()=>{
  const timing=new CaptureTimingWindow();
  for(let value=0;value<20;value++)timing.add(value,value*2);
  const summary=timing.snapshot();
  assert.equal(summary?.replyP99Ms,undefined);
  assert.equal(summary?.replyMaxMs,19);
  assert.equal(summary?.renderSubmitP99Ms,undefined);
  assert.equal(summary?.renderSubmitMaxMs,38);
  assert.deepEqual(parseCaptureTiming(summary),summary);
});

test("capture timing windows reset so idle windows cannot reuse stale frame timings",()=>{
  const timing=new CaptureTimingWindow();
  for(let value=0;value<20;value++)timing.add(value,value);
  assert.equal(timing.snapshot()?.samples,20);
  timing.reset();
  assert.equal(timing.snapshot(),undefined);
});

test("GPU disjoint reset clears only GPU samples and allows fresh timing to repopulate",()=>{
  const timing=new CaptureTimingWindow();
  for(let value=0;value<20;value++){
    timing.add(value,value/2);
    timing.addGpuImageTime(value/10);
  }
  assert.ok(timing.snapshot()?.gpuImageTiming);
  timing.resetGpuImageTimes();
  const cpuOnly=timing.snapshot();
  assert.equal(cpuOnly?.samples,20);
  assert.equal(cpuOnly?.gpuImageTiming,undefined);
  for(let value=0;value<20;value++)timing.addGpuImageTime(value/5);
  assert.ok(timing.snapshot()?.gpuImageTiming);
});

test("capture timing parser rejects malformed, inconsistent, or oversized host reports",()=>{
  const valid={samples:100,replyP50Ms:4,replyP95Ms:8,replyP99Ms:9,replyMaxMs:10,renderSubmitP50Ms:.4,renderSubmitP95Ms:1.2,renderSubmitP99Ms:1.4,renderSubmitMaxMs:1.5};
  assert.deepEqual(parseCaptureTiming(valid),valid);
  const legacy={samples:20,replyP50Ms:4,replyP95Ms:8,renderSubmitP50Ms:.4,renderSubmitP95Ms:1.2};
  assert.deepEqual(parseCaptureTiming(legacy),legacy);
  assert.equal(parseCaptureTiming({samples:0}),undefined);
  for(const value of [null,[],{...valid,samples:1},{...valid,samples:301},{...valid,replyP50Ms:9},{...valid,replyP95Ms:8,replyP99Ms:7},{...valid,renderSubmitP95Ms:Infinity},{...valid,replyMaxMs:10_001}])assert.equal(parseCaptureTiming(value),undefined);
  assert.equal(parseCaptureTiming({...valid,samples:50}),undefined);
});

test("capture runtime telemetry validates request classes, response bytes and failure counters",()=>{
  const summary={samples:0,capture:{windowMs:5000,requests:300,pixelFrames:80,fullFrames:2,deltaFrames:78,cursorPackets:10,emptyResponses:210,failedRequests:0,deltaRectangles:92,frameResponseBytes:20_000_000,fullFrameEquivalentBytes:50_000_000,textureUploadCalls:180,textureUploadBytes:18_000_000,pixelFps:16,fullFramePercent:2.5,textureUploadPath:"bgra-direct" as const}};
  assert.deepEqual(parseCaptureTiming(summary),summary);
  const {frameResponseBytes:_legacyField,fullFrameEquivalentBytes:_legacyBaseline,...legacyCapture}=summary.capture;
  const legacy={samples:0,capture:legacyCapture};
  assert.deepEqual(parseCaptureTiming(legacy),legacy);
  const failedResponse={samples:0,capture:{...summary.capture,requests:301,failedRequests:1}};
  assert.deepEqual(parseCaptureTiming(failedResponse),failedResponse);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,failedRequests:1_000_001}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,pixelFrames:79}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,fullFramePercent:101}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,requests:301}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,deltaRectangles:1}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,pixelFps:17}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,deltaRectangles:5_000}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,frameResponseBytes:-1}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,frameResponseBytes:1_000_000_000_001}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,fullFrameEquivalentBytes:-1}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,pixelFps:16.1}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,textureUploadPath:"unknown"}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,textureUploadPath:"nv12-yuv420"}})?.capture?.textureUploadPath,"nv12-yuv420");
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,textureUploadCalls:-1}}),undefined);
  assert.equal(parseCaptureTiming({...summary,capture:{...summary.capture,textureUploadBytes:1_000_000_000_001}}),undefined);
});

test("GPU image timings stay bounded and require enough samples for tail percentiles",()=>{
  const window=new CaptureTimingWindow();
  for(let sample=1;sample<20;sample++)window.addGpuImageTime(sample);
  assert.equal(window.snapshot(),undefined);
  window.addGpuImageTime(19);
  let summary=window.snapshot();
  assert.equal(summary?.samples,0);
  assert.deepEqual(summary?.gpuImageTiming,{samples:20,p50Ms:10,p95Ms:19});
  assert.deepEqual(parseCaptureTiming(summary),summary);
  for(let sample=21;sample<=100;sample++)window.addGpuImageTime(sample);
  window.addGpuImageTime(Number.NaN);
  window.addGpuImageTime(-1);
  summary=window.snapshot();
  assert.deepEqual(summary?.gpuImageTiming,{samples:100,p50Ms:50,p95Ms:95,p99Ms:99,maxMs:100});
  assert.equal(parseCaptureTiming({...summary,gpuImageTiming:{...summary!.gpuImageTiming!,p99Ms:94}}),undefined);
});
