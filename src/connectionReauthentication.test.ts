import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canOfferDeviceReauthentication, reauthenticateDeviceConnection } from "./connectionReauthentication.ts";

test("offers reauthentication after a same-account authentication rejection", () => {
  assert.equal(canOfferDeviceReauthentication({ closeCode: 1008, oneTimeCodeSession: false }), true);
});

test("does not offer reauthentication for one-time-code assistance", () => {
  assert.equal(canOfferDeviceReauthentication({ closeCode: 1008, oneTimeCodeSession: true }), false);
});

test("does not offer reauthentication for other close codes", () => {
  for (const closeCode of [1000, 1001, 1006]) {
    assert.equal(canOfferDeviceReauthentication({ closeCode, oneTimeCodeSession: false }), false);
  }
});

test("clears persisted authentication before opening login", async () => {
  const calls: string[] = [];
  const completed = await reauthenticateDeviceConnection(
    async () => { calls.push("clear"); },
    () => { calls.push("login"); },
  );

  assert.equal(completed, true);
  assert.deepEqual(calls, ["clear", "login"]);
});

test("does not open login when persisted authentication cannot be cleared", async () => {
  const calls: string[] = [];
  const completed = await reauthenticateDeviceConnection(
    async () => { calls.push("clear"); throw new Error("synthetic storage failure"); },
    () => { calls.push("login"); },
  );

  assert.equal(completed, false);
  assert.deepEqual(calls, ["clear"]);
});

test("App wires the re-login action only to same-account authentication rejection", async () => {
  const app = await readFile(new URL("./App.tsx", import.meta.url), "utf8");
  const controlCalls = app.split(/\r?\n/).filter(line => line.includes("<ControlComputer "));
  assert.equal(controlCalls.length, 2, "both connection modes must remain accounted for");

  const deviceCall = controlCalls.find(line => line.includes("targetDevice && <ControlComputer"));
  const assistanceCall = controlCalls.find(line => line.includes("assistCode && <ControlComputer"));
  assert.ok(deviceCall?.includes("onReauthenticate={reauthenticateAfterDeviceRejection}"));
  assert.ok(assistanceCall);
  assert.ok(!assistanceCall.includes("onReauthenticate="), "the one-time-code flow must not wire reauthentication");

  const rejection = app.match(/const rejectAuthentication = \(\) => \{([\s\S]*?)\n\s*\};/);
  assert.ok(rejection, "find the actual WebSocket authentication-rejection handler");
  assert.ok(rejection[1]!.includes("setDeviceReauthenticationAvailable(canOfferDeviceReauthentication({ closeCode, oneTimeCodeSession: Boolean(joinCode) }))"));

  assert.ok(app.includes("deviceReauthenticationAvailable&&onReauthenticate&&<button"));
  assert.ok(app.includes("onClick={()=>void reauthenticateAfterRejection()}"));
  assert.ok(app.includes("{reauthenticationPending?\"正在退出登录…\":\"退出并重新登录\"}"));

  const handler = app.match(/async function reauthenticateAfterRejection\(\) \{([\s\S]*?)\n\s*\}/);
  assert.ok(handler, "find the actual reauthentication button handler");
  assert.ok(handler[1]!.includes("const opened = await onReauthenticate().catch(() => false)"));
  assert.ok(handler[1]!.includes("无法安全清除本机登录凭据，尚未重新登录。请检查本机凭据存储后重试。"));
  assert.ok(!handler[1]!.includes("connect("), "the explicit action must not reconnect");
});
