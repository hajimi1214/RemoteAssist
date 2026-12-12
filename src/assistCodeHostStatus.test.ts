import assert from "node:assert/strict";
import test from "node:test";
import { codeAssistHostRecoveryNotice } from "./assistCodeHostStatus.ts";

test("does not show consumed-code recovery guidance before a controller uses the code", () => {
  assert.equal(codeAssistHostRecoveryNotice(""), null);
});

test("guides the host to end the failed attempt and generate a new code", () => {
  const notice = codeAssistHostRecoveryNotice("helper");

  assert.ok(notice);
  assert.match(notice, /若协助者未能成功进入桌面/);
  assert.match(notice, /结束本次远程协助/);
  assert.match(notice, /重新生成操控码/);
  assert.match(notice, /旧码不能重复使用/);
});
