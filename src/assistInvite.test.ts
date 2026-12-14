import assert from "node:assert/strict";
import test from "node:test";
import { formatAssistInvite } from "./assistInvite.ts";

const nowMs = Date.parse("2026-12-14T04:05:00.000Z");

test("formats a valid invite with the code, copy-time lifetime snapshot, UTC expiry, and manual connection guidance", () => {
  const invite = formatAssistInvite({
    serviceAddress: "https://assist.example.com/",
    serviceProfile: "self-hosted",
    code: "01230456",
    expiresAt: "2026-12-14T04:10:05.000Z",
    consumed: false,
    nowMs,
  });

  assert.ok(invite);
  assert.match(invite, /服务地址：https:\/\/assist\.example\.com/);
  assert.match(invite, /一次性操控码：01230456/);
  assert.match(invite, /复制时剩余有效时间：05:05/);
  assert.match(invite, /到期时间（UTC）：2026-12-14T04:10:05\.000Z/);
  assert.match(invite, /手动输入此码/);
});

test("rejects unconfigured, insecure, and malformed service addresses", () => {
  for (const serviceAddress of ["", "http://assist.example.com/", "https://assist.example.com/path", "not a URL"]) {
    assert.equal(formatAssistInvite({
      serviceAddress,
      serviceProfile: "self-hosted",
      code: "01230456",
      expiresAt: "2026-12-14T04:06:05.000Z",
      consumed: false,
      nowMs,
    }), null, `expected rejection for ${JSON.stringify(serviceAddress)}`);
  }
});
test("rejects a service profile that does not match the address", () => {
  assert.equal(formatAssistInvite({
    serviceAddress: "https://assist.example.com/",
    serviceProfile: "lan",
    code: "01230456",
    expiresAt: "2026-12-14T04:06:05.000Z",
    consumed: false,
    nowMs,
  }), null);
});

test("rejects malformed assist codes instead of formatting them", () => {
  for (const code of ["1234567", "012345678", "0123abcd", "0123 4567", ""]) {
    assert.equal(formatAssistInvite({
      serviceAddress: "https://assist.example.com/",
      serviceProfile: "self-hosted",
      code,
      expiresAt: "2026-12-14T04:06:05.000Z",
      consumed: false,
      nowMs,
    }), null, `expected rejection for code ${JSON.stringify(code)}`);
  }
});

test("rejects an already consumed invite", () => {
  assert.equal(formatAssistInvite({
    serviceAddress: "https://assist.example.com/",
    serviceProfile: "self-hosted",
    code: "01230456",
    expiresAt: "2026-12-14T04:06:05.000Z",
    consumed: true,
    nowMs,
  }), null);
});

test("rejects an invite at or past expiry and an invalid expiry timestamp", () => {
  for (const expiresAt of ["2026-12-14T04:05:00.000Z", "2026-12-14T04:04:59.000Z", "not-a-time"]) {
    assert.equal(formatAssistInvite({
      serviceAddress: "https://assist.example.com/",
      serviceProfile: "self-hosted",
      code: "01230456",
      expiresAt,
      consumed: false,
      nowMs,
    }), null, `expected rejection for expiry ${expiresAt}`);
  }
});
