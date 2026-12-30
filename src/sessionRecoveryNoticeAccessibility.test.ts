import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

test("session recovery notice is keyboard and screen-reader discoverable", () => {
  const marker = "session-recovery-notice";
  const start = source.indexOf(marker);
  assert.ok(start >= 0, "find the session recovery notice");
  const notice = source.slice(source.lastIndexOf("<div", start), source.indexOf("</div>}", start) + 6);
  assert.ok(notice.includes('recoveryOperationLiveRegion("retryable")'));
  assert.match(notice, /tabIndex=\{0\}/);
  assert.match(notice, /aria-label="连接恢复提示"/);
  assert.match(notice, /关闭提示/);
  assert.doesNotMatch(notice, /accessToken|refreshToken|serviceAddress|deviceId|操控码/);
});

test("session recovery notice remains an explicit manual recovery message", () => {
  const start = source.indexOf("session-recovery-notice");
  const end = source.indexOf("</div>}", start);
  const notice = source.slice(start, end);
  assert.match(notice, /sessionRecoveryNotice\.message/);
  assert.ok(notice.includes("onClick={()=>dismissSessionRecoveryNotice(sessionRecoveryEpoch)}"));
  assert.doesNotMatch(notice, /connectDevice|onJoin|自动连接|自动重连/);
  const dismissStart = source.indexOf("function dismissSessionRecoveryNotice");
  const dismissEnd = source.indexOf("function clearAccountData", dismissStart);
  assert.ok(dismissStart >= 0 && dismissEnd > dismissStart, "find the notice dismissal handler");
  const dismissHandler = source.slice(dismissStart, dismissEnd);
  assert.ok(dismissHandler.includes("clearSessionRecoveryNotice()"));
  assert.ok(dismissHandler.includes("focusManualRecoveryEntry(sessionRecoveryEpochRef.current)"));
});

test("late session callbacks cannot restore a notice after the control session left", () => {
  const start = source.indexOf("function preserveSessionFailure");
  const end = source.indexOf("function returnFromSessionDiagnosticSnapshot", start);
  assert.ok(start >= 0 && end > start, "find the session failure guard");
  const handler = source.slice(start, end);
  assert.match(handler, /recovery\.kind === "assist-code"/);
  assert.match(handler, /assistCodeRef\.current !== null/);
  assert.match(handler, /targetDeviceRef\.current !== null/);
  assert.match(handler, /!sessionStillBound/);
  assert.match(handler, /expectedEpoch = sessionRecoveryEpoch/);
  assert.match(handler, /expectedEpoch !== sessionRecoveryEpochRef\.current/);
  assert.match(handler, /sessionRecoveryEpochRef\.current \+= 1/);
});

test("opening a fresh diagnostic snapshot clears the page-level recovery notice", () => {
  const start = source.indexOf("function captureSessionDiagnosticSnapshot");
  const end = source.indexOf("function sessionRecoveryMessage", start);
  assert.ok(start >= 0 && end > start, "find the diagnostic snapshot handler");
  assert.match(source.slice(start, end), /clearSessionRecoveryNotice\(\)/);
});
