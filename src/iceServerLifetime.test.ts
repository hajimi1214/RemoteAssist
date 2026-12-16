import assert from "node:assert/strict";
import test from "node:test";
import { canReusePreloadedIceConfiguration } from "./iceServerPreload.ts";

test("applies fractional server-reported TURN lifetime at the negotiation boundary", () => {
  const preload = {
    configuration: {
      iceServers: [{ urls: ["turn:relay.example.test"] }],
      credentialLifetimeSeconds: 59.5,
    },
    requestStartedAt: 1_000,
  };

  assert.equal(canReusePreloadedIceConfiguration(preload, 35_000, 25_000), true);
  assert.equal(canReusePreloadedIceConfiguration(preload, 35_500, 25_000), false);
});
