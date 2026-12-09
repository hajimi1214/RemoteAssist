import assert from "node:assert/strict";
import test from "node:test";
import { canCopyServiceAddress, copyServiceAddress } from "./serviceAddressClipboard.ts";

test("copies only the current service root address and reports success", async () => {
  const currentAddress = "https://assist.example.invalid:8443";
  const writes: string[] = [];
  const clipboard = { writeText: async (value: string) => { writes.push(value); } };

  assert.equal(canCopyServiceAddress(currentAddress, "self-hosted"), true);
  assert.equal(await copyServiceAddress(currentAddress, "self-hosted", clipboard), true);
  assert.deepEqual(writes, [currentAddress]);
  assert.equal(currentAddress, "https://assist.example.invalid:8443");
});

test("does not expose an address for missing, invalid, or blank service configuration", async () => {
  const writes: string[] = [];
  const clipboard = { writeText: async (value: string) => { writes.push(value); } };

  for (const [address, profile] of [
    ["", "unconfigured"],
    ["https://assist.example.invalid/path", "invalid"],
    ["   ", "self-hosted"]
  ] as const) {
    assert.equal(canCopyServiceAddress(address, profile), false);
    assert.equal(await copyServiceAddress(address, profile, clipboard), false);
  }
  assert.deepEqual(writes, []);
});

test("reports clipboard unavailability without changing the configured address", async () => {
  const currentAddress = "https://lan-host.local:8443";

  assert.equal(await copyServiceAddress(currentAddress, "lan", undefined), false);
  assert.equal(currentAddress, "https://lan-host.local:8443");
});

test("propagates a rejected clipboard write without altering the configured address", async () => {
  const currentAddress = "https://assist.example.invalid";
  const clipboardFailure = new DOMException("synthetic clipboard denial", "NotAllowedError");
  const clipboard = { writeText: async (_value: string) => { throw clipboardFailure; } };

  await assert.rejects(copyServiceAddress(currentAddress, "self-hosted", clipboard), error => error === clipboardFailure);
  assert.equal(currentAddress, "https://assist.example.invalid");
});
