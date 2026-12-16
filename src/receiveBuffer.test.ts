import assert from "node:assert/strict";
import test from "node:test";
import { receiveJitterBufferTarget } from "./receiveBuffer.ts";

test("receiver buffer asks for low latency when the path is healthy",()=>{
  assert.equal(receiveJitterBufferTarget(false),15);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:0.5,jitterMs:4}),15);
  assert.equal(receiveJitterBufferTarget(true),10);
  assert.equal(receiveJitterBufferTarget(true,{packetLossPercent:0.5,jitterMs:4}),10);
});

test("receiver buffer keeps low latency for borderline interval samples",()=>{
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:2.9}),15);
  assert.equal(receiveJitterBufferTarget(false,{jitterMs:19.9}),15);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:2.1,jitterMs:12.1}),15);
  assert.equal(receiveJitterBufferTarget(true,{packetLossPercent:2.9,jitterMs:19.9}),10);
});

test("receiver buffer requests headroom when measured loss or jitter is clearly degraded",()=>{
  assert.equal(receiveJitterBufferTarget(true,{packetLossPercent:3}),40);
  assert.equal(receiveJitterBufferTarget(true,{jitterMs:20}),40);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:3}),30);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:10,jitterMs:50}),30);
});

test("receiver buffer ignores invalid metrics but still uses valid degradation evidence",()=>{
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:Number.NaN,jitterMs:Number.POSITIVE_INFINITY}),15);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:-1,jitterMs:-1}),15);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:101}),15);
  assert.equal(receiveJitterBufferTarget(false,{packetLossPercent:101,jitterMs:20}),30);
});
