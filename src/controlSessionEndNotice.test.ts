import assert from "node:assert/strict";
import test from "node:test";
import { controlSessionEndNotice } from "./controlSessionEndNotice.ts";

test("control session terminal notices are fixed and specific to the authorization flow", () => {
  const cases = [
    ["disconnect", true, "对方已结束本次远程协助，远程输入已停止。请让对方重新生成操控码，再返回输入新码。"],
    ["rejected", true, "本次远程协助请求被对方拒绝，远程输入已停止。请确认后让对方重新生成操控码，再返回输入新码。"],
    ["expired", true, "本次远程协助操控码已到期，远程输入已停止。请让对方重新生成操控码，再返回输入新码。"],
    ["disconnect", false, "对方已结束连接，远程输入已停止。请确认对方允许后再手动重新连接。"],
    ["rejected", false, "连接请求已被对方拒绝，远程输入已停止。请确认对方允许后再手动重新连接。"],
    ["expired", false, "本次连接授权已到期，远程输入已停止。请确认对方允许后再手动重新连接。"],
  ] as const;

  for (const [type, oneTimeCodeSession, expected] of cases) {
    const notice = controlSessionEndNotice(type, oneTimeCodeSession);
    assert.equal(notice, expected, `${type}, oneTimeCodeSession=${oneTimeCodeSession}`);
    assert.doesNotMatch(notice, /session|token|address|payload|test-session/i);
  }
});
