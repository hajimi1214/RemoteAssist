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
  assert.ok(notice.includes('setPromptForNewAssistCode(true);startManualRecoveryReturn("assist-code")'));
  assert.doesNotMatch(notice, /onJoin|connect|submit/i);
});

test("clearing the connection-end status focuses the explicit manual recovery action", () => {
  assert.match(app, /manualRecoveryActionRef\s*=\s*useRef<HTMLButtonElement\s*\|\s*null>\(null\)/);
  assert.match(app, /onClearConnectionEndNotice=\{dismissInputReleaseNotice\}/);
  const dismissStart = app.indexOf("function dismissInputReleaseNotice");
  const dismissEnd = app.indexOf("function canSendControllerInput", dismissStart);
  assert.ok(dismissStart >= 0 && dismissEnd > dismissStart, "find the input-release dismissal guard");
  const dismiss = app.slice(dismissStart, dismissEnd);
  assert.match(dismiss, /inputReleaseNoticeDismissedGenerationRef\.current === expectedGeneration/);
  assert.match(dismiss, /generationRef\.current !== expectedGeneration \|\| sessionRef\.current \|\| !action\?\.isConnected/);
  assert.match(dismiss, /action\.focus\(\{ preventScroll: true \}\)/);
  assert.equal((app.match(/ref=\{manualRecoveryActionRef\} type="button" disabled=\{busy\} aria-busy=\{busy\} className="primary-action"/g) ?? []).length, 2);
  assert.match(app, /busy\?"正在连接…":"重新连接"/);
  assert.match(recoveryCenter, /role="status" aria-live="polite" aria-atomic="true"/);
});

test("diagnostic return is epoch-bound and accepts only one native button activation", () => {
  const claimStart = app.indexOf("function claimDiagnosticReturnAction");
  const claimEnd = app.indexOf("function focusManualRecoveryEntry", claimStart);
  assert.ok(claimStart >= 0 && claimEnd > claimStart, "find the synchronous diagnostic action guard");
  const claim = app.slice(claimStart, claimEnd);
  assert.match(claim, /expectedEpoch !== sessionRecoveryEpochRef\.current \|\| diagnosticReturnPendingRef\.current/);
  assert.match(claim, /diagnosticReturnPendingRef\.current = true/);
  assert.match(app, /function dismissSessionRecoveryNotice\(expectedEpoch = sessionRecoveryEpoch\)[\s\S]*?expectedEpoch !== sessionRecoveryEpochRef\.current/);
  assert.match(app, /returnFromSessionDiagnosticSnapshot\(sessionRecoveryEpoch\)/);
  assert.equal((app.match(/type="button" className="secondary-action" disabled=\{diagnosticReturnPending\} aria-busy=\{diagnosticReturnPending\}/g) ?? []).length, 5);
  assert.doesNotMatch(app, /onKeyDown=|onKeyUp=/);
  const relayReturnStart = app.indexOf("{showRelayDiagnosticReturn &&");
  const relayReturnEnd = app.indexOf("</div>}", relayReturnStart);
  assert.ok(relayReturnStart >= 0 && relayReturnEnd > relayReturnStart, "find the relay manual-return action");
  assert.doesNotMatch(app.slice(relayReturnStart, relayReturnEnd), /onJoin|connectDevice|serviceAddress/);
});

test("recovery focus fields expose the action guidance without selecting or reconnecting", () => {
  const workflow = readFileSync(new URL("./WorkflowPages.tsx", import.meta.url), "utf8");
  const devices = readFileSync(new URL("./DeviceWorkspace.tsx", import.meta.url), "utf8");
  assert.match(workflow, /<label htmlFor="assist-code">8 位操控码<\/label>/);
  assert.match(workflow, /aria-describedby=\{showNewAssistCodePrompt \? "new-assist-code-prompt" : undefined\}/);
  assert.match(devices, /aria-label="搜索设备" aria-describedby=\{recoverySearchActive \? "device-recovery-selection-hint" : undefined\}/);
  assert.match(devices, /id="device-recovery-selection-hint"[^>]*role="status"/);
  assert.match(devices, /搜索不会自动选择设备/);
});

test("failed diagnostic navigation exposes one fixed privacy-safe manual recovery action", () => {
  const start = app.indexOf("function startManualRecoveryReturn");
  const end = app.indexOf("function dismissSessionRecoveryNotice", start);
  assert.ok(start >= 0 && end > start, "find bounded navigation and focus recovery");
  const flow = app.slice(start, end);
  assert.match(flow, /const deadline = Date\.now\(\) \+ 900/);
  assert.match(flow, /if \(manualRecoveryReturnAttemptRef\.current !== attempt\) return/);
  assert.match(flow, /document\.activeElement === entry/);
  assert.match(flow, /else showManualRecoveryFallback\(destination\)/);
  assert.match(flow, /manualRecoveryFallback\?\.attempt !== expectedAttempt/);

  const marker = "className=\"notice-banner manual-recovery-fallback\"";
  const noticeStart = app.indexOf(marker);
  const noticeEnd = app.indexOf("</div>}", noticeStart);
  assert.ok(noticeStart >= 0 && noticeEnd > noticeStart, "find the fallback notice");
  const notice = app.slice(app.lastIndexOf("<div", noticeStart), noticeEnd);
  assert.match(notice, /role="alert" aria-live="assertive" aria-atomic="true" tabIndex=\{-1\}/);
  assert.match(notice, /不会自动连接、重发或恢复旧操控码/);
  assert.equal((notice.match(/<button\b/g) ?? []).length, 1, "fallback retains one manual entry action");
  assert.match(notice, /onClick=\{\(\)=>retryManualRecoveryFallback/);
  assert.doesNotMatch(notice, /accessToken|serviceAddress|deviceId|设备名称|操控码：|onJoin|sendManualFile|connectDevice/);
});

test("new user navigation or connection actions invalidate old fallback work", () => {
  assert.match(app, /function navigate\(next: View,[\s\S]*?preserveManualRecoveryAttempt = false\)\s*\{\s*if \(!preserveManualRecoveryAttempt\) resetDiagnosticReturnAction\(\)/);
  assert.match(app, /navigate\(nextView, "general", false, true\)/, "the owned return attempt survives only its own route change");
  const deviceConnectStart = app.indexOf("function connectDevice(item:Device)");
  const deviceConnectEnd = app.indexOf("async function refreshDevices", deviceConnectStart);
  assert.ok(deviceConnectStart >= 0 && deviceConnectEnd > deviceConnectStart);
  assert.match(app.slice(deviceConnectStart, deviceConnectEnd), /resetDiagnosticReturnAction\(\)/);
  const onJoinStart = app.indexOf("onJoin={code=>{");
  const onJoinEnd = app.indexOf("onActivity={updateActivity}", onJoinStart);
  assert.ok(onJoinStart >= 0 && onJoinEnd > onJoinStart);
  assert.match(app.slice(onJoinStart, onJoinEnd), /resetDiagnosticReturnAction\(\)/);
});
