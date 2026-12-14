import assert from "node:assert/strict";
import test from "node:test";
import { parseAssistInvitePaste } from "./assistInvitePaste.ts";

test("keeps plain, spaced, and hyphenated assist codes compatible", () => {
  assert.deepEqual(
    [
      "01234567",
      "0123 4567",
      "0123-4567",
      "01 23-45 67",
    ].map(text => parseAssistInvitePaste({
      text,
      configuredServiceAddress: "https://assist.example.test/",
    })),
    [
      { kind: "code", code: "01234567" },
      { kind: "code", code: "01234567" },
      { kind: "code", code: "01234567" },
      { kind: "code", code: "01234567" },
    ],
  );
});

test("extracts the code from a copied invite on the configured service", () => {
  assert.deepEqual(
    parseAssistInvitePaste({
      text: [
        "RemoteAssist 远程协助邀请",
        "服务地址：https://assist.example.test/",
        "一次性操控码：76543210",
        "复制时剩余有效时间：04:59",
      ].join("\n"),
      configuredServiceAddress: "https://assist.example.test/",
    }),
    { kind: "code", code: "76543210" },
  );
});

test("reports a copied invite from another origin as a service mismatch", () => {
  assert.deepEqual(
    parseAssistInvitePaste({
      text: "服务地址：https://other.example.test/\n一次性操控码：76543210",
      configuredServiceAddress: "https://assist.example.test/",
    }),
    {
      kind: "mismatch",
      configuredOrigin: "https://assist.example.test",
      inviteOrigin: "https://other.example.test",
    },
  );
});

test("rejects malformed invites and invites containing multiple codes", () => {
  assert.deepEqual(
    [
      "服务地址：https://assist.example.test/\n一次性操控码：7654321",
      "服务地址：not a URL\n一次性操控码：76543210",
      "服务地址：https://assist.example.test/\n一次性操控码：76543210\n一次性操控码：01234567",
      "服务地址：https://assist.example.test/",
    ].map(text => parseAssistInvitePaste({
      text,
      configuredServiceAddress: "https://assist.example.test/",
    })),
    [
      { kind: "invalid" },
      { kind: "invalid" },
      { kind: "invalid" },
      { kind: "invalid" },
    ],
  );
});

test("returns only a code result and leaves connection control to the caller", () => {
  assert.deepEqual(
    parseAssistInvitePaste({
      text: "服务地址：https://assist.example.test/\n一次性操控码：76543210",
      configuredServiceAddress: "https://assist.example.test/",
    }),
    { kind: "code", code: "76543210" },
  );
});
