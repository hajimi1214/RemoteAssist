import assert from "node:assert/strict";
import test from "node:test";
import { cancelVideoPresentationCallback, isCurrentVideoPresentation, PRESENTATION_WINDOW_SAMPLES, requestVideoPresentationCallback, VideoPresentationWindow } from "./videoPresentation.ts";

test("presentation callback registration failures are contained and invalid handles are ignored",()=>{
  const callback=()=>{};
  assert.equal(requestVideoPresentationCallback({},callback),undefined);
  assert.equal(requestVideoPresentationCallback({requestVideoFrameCallback:()=>{throw new Error("temporarily unavailable");}},callback),undefined);
  assert.equal(requestVideoPresentationCallback({requestVideoFrameCallback:()=>Number.NaN},callback),undefined);
  assert.equal(requestVideoPresentationCallback({requestVideoFrameCallback:()=>0},callback),0);
});

test("presentation callback cleanup contains stale cancellation handles",()=>{
  const cancelled:number[]=[];
  cancelVideoPresentationCallback({cancelVideoFrameCallback:handle=>cancelled.push(handle)},7);
  cancelVideoPresentationCallback({cancelVideoFrameCallback:()=>{throw new Error("stale callback");}},8);
  cancelVideoPresentationCallback({},9);
  cancelVideoPresentationCallback({cancelVideoFrameCallback:handle=>cancelled.push(handle)},Number.NaN);
  assert.deepEqual(cancelled,[7]);
});

test("a presentation callback belongs only to its captured stream revision",()=>{
  const original={id:"original-stream"};
  const replacement={id:"replacement-stream"};
  assert.equal(isCurrentVideoPresentation(3,3,original,original),true);
  assert.equal(isCurrentVideoPresentation(3,4,original,original),false);
  assert.equal(isCurrentVideoPresentation(3,3,original,replacement),false);
});

test("presentation callback samples report cadence and a bounded tail distribution", () => {
  const window = new VideoPresentationWindow();
  let sample;
  for (let frame = 0; frame < 10; frame++) sample = window.add(frame * 16, frame + 1) ?? sample;
  assert.deepEqual(sample, {
    samples: 9, presentedFrames: 9, fps: 62.5,
    intervalP50Ms: 16, intervalP95Ms: 16
  });
  for (let frame = 10; frame < 72; frame++) sample = window.add(frame * 16, frame + 1) ?? sample;
  assert.equal(sample.samples,9,"summary work stays below one update per second");
  sample = window.add(1152,73);
  assert.equal(sample?.samples,72);
});

test("presentation counters reset, stale samples, and malformed callbacks do not invent measurements", () => {
  const window = new VideoPresentationWindow();
  assert.equal(window.add(Number.NaN, 1), undefined);
  assert.equal(window.add(0, 0), undefined);
  for (let frame = 0; frame < 10; frame++) window.add(frame * 16, frame + 1);
  assert.equal(window.add(160, 10), undefined);
  for (let frame = 0; frame < 10; frame++) window.add(1000 + frame * 16, frame + 1);
  assert.equal(window.add(1160, 11)?.fps, 62.5);
  window.reset();
  assert.equal(window.add(2000, 1), undefined);
});

test("presentation window stays bounded and drops measurements after callbacks stop", () => {
  const window = new VideoPresentationWindow();
  let sample;
  for (let frame = 0; frame < 500; frame++) sample = window.add(frame * 4, frame + 1) ?? sample;
  assert.ok(sample);
  assert.ok(sample.samples <= 300);
  assert.ok(sample.intervalP99Ms != null && sample.intervalMaxMs != null);
  assert.equal(window.add(5000, 501), undefined);
});

test("longest presentation interval remains available below the P99 sample threshold",()=>{
  const window=new VideoPresentationWindow();
  let sample;
  let now=0;
  for(let frame=0;frame<36;frame++){
    now+=frame===20?500:33.3;
    sample=window.add(now,frame+1)??sample;
  }
  assert.ok(sample?.samples!=null&&sample.samples>=20&&sample.samples<100);
  assert.equal(sample?.intervalP99Ms,undefined);
  assert.equal(sample?.intervalMaxMs,500);
});

test("presentation sample ring stays fixed-size and reclaims expired entries during long sessions", () => {
  const window = new VideoPresentationWindow();
  const storage = window as unknown as { sampleTimes: Float64Array; frameCounts: Float64Array; sampleCount: number };
  const times = storage.sampleTimes;
  const frameCounts = storage.frameCounts;
  for (let frame = 0; frame < 20_000; frame++) {
    window.add(frame * 16, frame + 1);
  }
  assert.ok(storage.sampleCount <= PRESENTATION_WINDOW_SAMPLES);
  assert.equal(storage.sampleCount, 126, "only the two-second window of 60 fps observations stays live");
  assert.equal(storage.sampleTimes, times, "timestamps use fixed storage rather than growing sample objects");
  assert.equal(storage.frameCounts, frameCounts, "frame counters use the same fixed-size ring");
  assert.equal(storage.sampleTimes.length, PRESENTATION_WINDOW_SAMPLES);
  assert.equal(storage.frameCounts.length, PRESENTATION_WINDOW_SAMPLES);
});
