import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const filePanel = readFileSync(new URL("./ManualFileTransferPanel.tsx", import.meta.url), "utf8");

test("manual reconnect is synchronously guarded against repeated keyboard activation", () => {
  const connectStart = app.indexOf("async function connect()");
  const connectEnd = app.indexOf("function sendPointer", connectStart);
  assert.ok(connectStart >= 0 && connectEnd > connectStart, "find the connection action");
  const connect = app.slice(connectStart, connectEnd);
  assert.match(connect, /if \(connectingRef\.current\) return/);
  assert.equal((app.match(/ref=\{manualRecoveryActionRef\} type="button" disabled=\{busy\} aria-busy=\{busy\} className="primary-action" onClick=\{\(\)=>void connect\(\)\}/g) ?? []).length, 2);
  assert.doesNotMatch(app, /onKeyDown=|onKeyUp=/);
  assert.match(app, /busy\?"正在连接…":"重新连接"/);
  assert.ok(app.includes('busy&&<p {...recoveryOperationLiveRegion("pending")}>正在连接设备'));
  assert.match(app, /busy\?"取消连接并返回":joinCode\?"返回远程协助":"返回我的设备"/);
  assert.match(app, /连接尝试已取消；不会自动重试，请确认设备后手动重新连接。/);
  assert.match(app, /连接尝试已取消；旧操控码不会自动重用，请手动输入新码。/);
});

test("assist-code recovery explains the fresh-code state and keeps one explicit submit", () => {
  const start = app.indexOf("function returnFromSessionDiagnosticSnapshot");
  assert.ok(start >= 0, "find the diagnostic return handler");
  assert.match(app.slice(start, start + 700), /claimDiagnosticReturnAction\(expectedEpoch\)/);
  const workflow = readFileSync(new URL("./WorkflowPages.tsx", import.meta.url), "utf8");
  assert.match(workflow, /id="new-assist-code-prompt" className="field-hint" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(workflow, /id="assist-code"[^>]*aria-describedby=\{showNewAssistCodePrompt \? "new-assist-code-prompt" : undefined\}/);
  assert.match(workflow, /type="submit" className="primary-action" disabled=\{!validCode\|\|joinPending\} aria-busy=\{joinPending\}/);
  assert.match(workflow, /if\(!validCode\|\|joinStarted\.current\)return;joinStarted\.current=true/);
  assert.doesNotMatch(workflow, /onKeyDown=|onKeyUp=/);
});

test("manual resend claims a synchronous guard before sending and releases it on terminal paths", () => {
  assert.match(filePanel, /resendPendingRef\s*=\s*useRef<ResendPending\s*\|\s*null>\(null\)/);
  assert.match(filePanel, /resendAttemptRef\s*=\s*useRef\(0\)/);
  assert.match(filePanel, /if \(!supported \|\| recovering \|\| resendPendingRef\.current \|\| resendPending\) return/);
  assert.match(filePanel, /attempt: \+\+resendAttemptRef\.current/);
  assert.match(filePanel, /const active = resendPendingRef\.current;\s*if \(active\?\.attempt !== pending\.attempt\) return/);
  assert.match(filePanel, /function cancelResendWait[\s\S]*?updateResendPending\(null\)/);
  assert.match(filePanel, /aria-disabled=\{!supported \|\| recovering \|\| resendPending !== null\}/);
  assert.match(filePanel, /处理中：等待对方重新发送…/);
  assert.match(filePanel, /另一个重发请求处理中/);
  assert.match(filePanel, /已取消等待；可再次要求对方重新发送/);
  assert.match(filePanel, /重发未送达；可手动重试/);
  assert.match(filePanel, /resendRequestButtonRefs\.current\.get\(resendRequestKey\(current\)\)\?\.focus\(\)/);
  assert.match(filePanel, /正在等待发送方重新选择并手动发送/);
  assert.match(filePanel, /onClick=\{\(\) => requestResend\(current\)\}/);
  assert.doesNotMatch(filePanel, /onKeyDown=|onKeyUp=/);
});
