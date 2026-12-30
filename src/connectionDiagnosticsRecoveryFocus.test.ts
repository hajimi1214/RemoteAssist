import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const recoveryCenter = readFileSync(new URL("./RecoveryCenter.tsx", import.meta.url), "utf8");

test("returning from diagnostics focuses the page-level recovery status", () => {
  assert.match(app, /sessionRecoveryNoticeRef\s*=\s*useRef<HTMLDivElement \| null>\(null\)/);
  assert.match(app, /sessionRecoveryNoticeRef\.current\?\.focus\(\)/);
  assert.match(app, /\[showSessionRecoveryNotice, sessionRecoveryNotice\]/);
  assert.ok(app.includes('ref={sessionRecoveryNoticeRef} className="notice-banner session-recovery-notice" {...recoveryOperationLiveRegion("retryable")}'));
});

test("closing a page recovery notice returns focus to the route-specific manual entry and drops stale focus work", () => {
  const focusStart = app.indexOf("function focusManualRecoveryEntry");
  const dismissStart = app.indexOf("function dismissSessionRecoveryNotice", focusStart);
  assert.ok(focusStart >= 0 && dismissStart > focusStart, "find the manual recovery focus helper");
  const focusHelper = app.slice(focusStart, dismissStart);
  assert.ok(focusHelper.includes("expectedEpoch !== sessionRecoveryEpochRef.current"));
  assert.ok(focusHelper.includes('document.getElementById("assist-code")'));
  assert.ok(focusHelper.includes("document.querySelector<HTMLInputElement>('[aria-label=\"搜索设备\"]')"));
  assert.ok(focusHelper.includes("headingRef.current?.focus({ preventScroll: true })"));
  const start = app.indexOf("function dismissSessionRecoveryNotice");
  const end = app.indexOf("function clearAccountData", start);
  assert.ok(start >= 0 && end > start, "find the dismiss handler");
  const handler = app.slice(start, end);
  assert.match(handler, /clearSessionRecoveryNotice\(\)/);
  assert.ok(handler.includes("focusManualRecoveryEntry(sessionRecoveryEpochRef.current)"));
  assert.doesNotMatch(handler, /connect|onJoin|serviceAddress/);
});

test("diagnostic snapshot keeps a keyboard focus target when the old notice is cleared", () => {
  assert.match(app, /sessionDiagnosticSnapshotRef\s*=\s*useRef<HTMLElement \| null>\(null\)/);
  assert.match(app, /window\.setTimeout\(\(\) => sessionDiagnosticSnapshotRef\.current\?\.focus\(\), 0\)/);
  assert.match(app, /ref=\{sessionDiagnosticSnapshotRef\} tabIndex=\{-1\}[^>]*aria-label="最近一次远程连接诊断"/);
});

test("relay diagnostic return focuses a fresh assist-code entry without joining", () => {
  const start = app.indexOf("showRelayDiagnosticReturn &&");
  const end = app.indexOf("</div>}", start);
  assert.ok(start >= 0 && end > start, "find the relay diagnostic return notice");
  const notice = app.slice(start, end);
  assert.ok(notice.includes('setPromptForNewAssistCode(true);navigate("Remote Assist")'));
  assert.doesNotMatch(notice, /onJoin|connect|submit/i);
});

test("clearing the connection-end status focuses the explicit manual recovery action", () => {
  assert.match(app, /manualRecoveryActionRef\s*=\s*useRef<HTMLButtonElement\s*\|\s*null>\(null\)/);
  assert.match(app, /onClearConnectionEndNotice=\{\(\)=>\{setInputReleaseNotice\(false\);[^}]*manualRecoveryActionRef\.current\?\.focus\(\)/);
  assert.equal((app.match(/ref=\{manualRecoveryActionRef\} type="button" aria-disabled=\{busy\} aria-busy=\{busy\} className="primary-action"/g) ?? []).length, 2);
  assert.match(app, /busy\?"正在连接…":"重新连接"/);
  assert.match(recoveryCenter, /role="status" aria-live="polite" aria-atomic="true"/);
});
