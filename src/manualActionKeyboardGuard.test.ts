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
  assert.match(app, /<button ref=\{manualRecoveryActionRef\}[^>]*onClick=\{\(\)=>void connect\(\)\}/);
});

test("manual resend claims a synchronous guard before sending and releases it on terminal paths", () => {
  assert.match(filePanel, /resendPendingRef\s*=\s*useRef<ResendPending\s*\|\s*null>\(null\)/);
  assert.match(filePanel, /if \(resendPendingRef\.current \|\| resendPending\)/);
  assert.match(filePanel, /updateResendPending\(pending\);\s*resendTimerRef\.current = setTimeout/);
  assert.match(filePanel, /const active = resendPendingRef\.current/);
  assert.match(filePanel, /function cancelResendWait[\s\S]*?updateResendPending\(null\)/);
  assert.match(filePanel, /<button type="button" className="secondary-action" disabled=\{!supported \|\| recovering \|\| resendWaiting\}/);
  assert.match(filePanel, /onClick=\{\(\) => requestResend\(current\)\}/);
  assert.doesNotMatch(filePanel, /onKeyDown=|onKeyUp=/);
});
