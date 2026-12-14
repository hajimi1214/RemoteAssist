import assert from "node:assert/strict";
import test from "node:test";
import { codeAssistHostRecoveryNotice } from "./assistCodeHostStatus.ts";

test("does not show consumed-code recovery guidance before a controller uses the code", () => {
  assert.equal(codeAssistHostRecoveryNotice(""), null);
});

test("does not show failure recovery guidance while the controller is connecting", () => {
  assert.equal(codeAssistHostRecoveryNotice("协助者正在连接"), null);
});

test("does not show failure recovery guidance while the controller connection is recovering", () => {
  assert.equal(codeAssistHostRecoveryNotice("协助者连接暂时中断，正在恢复"), null);
});

test("shows connected status without suggesting that the host retry", () => {
  const notice = codeAssistHostRecoveryNotice("协助者已连接，本码已使用");

  assert.ok(notice);
  assert.match(notice, /协助者已连接/);
  assert.doesNotMatch(notice, /结束本次远程协助|重新生成操控码|旧码不能重复使用/);
});

test("guides the host to end the failed attempt and generate a new code for an unrecognized controller state", () => {
  const notice = codeAssistHostRecoveryNotice("helper");

  assert.ok(notice);
  assert.match(notice, /若协助者未能成功进入桌面/);
  assert.match(notice, /结束本次远程协助/);
  assert.match(notice, /重新生成操控码/);
  assert.match(notice, /旧码不能重复使用/);
});
