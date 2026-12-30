import assert from "node:assert/strict";
import test from "node:test";
import { activeBitratePressure, adaptiveBitratePressureLabel, parseAdaptiveBitratePressure } from "./adaptiveBitratePressure.ts";

test("identifies the lowest active bitrate ceiling", () => {
  assert.equal(activeBitratePressure(8_000_000, { bandwidth: 6_400_000 }), "bandwidth");
  assert.equal(activeBitratePressure(8_000_000, { remoteJitter: 6_000_000 }), "remote-jitter");
  assert.equal(activeBitratePressure(8_000_000, { packetLoss: 4_000_000 }), "packet-loss");
});

test("reports combined pressure only when active ceilings tie for the minimum", () => {
  assert.equal(activeBitratePressure(8_000_000, { bandwidth: 4_000_000, packetLoss: 4_000_000 }), "multiple");
  assert.equal(activeBitratePressure(8_000_000, { bandwidth: 4_000_000, packetLoss: 6_000_000 }), "bandwidth");
  assert.equal(activeBitratePressure(8_000_000, { bandwidth: 8_000_000, packetLoss: 8_000_000 }), "none");
});

test("ignores invalid or non-limiting ceilings", () => {
  assert.equal(activeBitratePressure(Number.NaN, { bandwidth: 1 }), "none");
  assert.equal(activeBitratePressure(8_000_000, { bandwidth: undefined, remoteJitter: -1, packetLoss: Number.POSITIVE_INFINITY }), "none");
  assert.equal(activeBitratePressure(8_000_000, { bandwidth: 0 }), "bandwidth");
});

test("keeps pressure labels explicit and bounded", () => {
  assert.equal(adaptiveBitratePressureLabel("remote-jitter"), "远端抖动压力");
  assert.equal(adaptiveBitratePressureLabel("unknown"), "暂不可用");
  assert.equal(parseAdaptiveBitratePressure("packet-loss"),"packet-loss");
  assert.equal(parseAdaptiveBitratePressure("credential"),undefined);
});
