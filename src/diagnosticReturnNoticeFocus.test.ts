import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

test("all diagnostic return notices are keyboard and screen-reader discoverable", () => {
  assert.match(source, /diagnosticReturnNoticeRef\s*=\s*useRef<HTMLDivElement\s*\|\s*null>\(null\)/);
  assert.match(source, /showDiagnosticReturnNotice =/);
  assert.match(source, /diagnosticReturnNoticeRef\.current\?\.focus\(\)/);
  assert.match(source, /\[showDiagnosticReturnNotice\]/);
  assert.equal((source.match(/className="notice-banner diagnostic-return-notice"/g) ?? []).length, 3);
  assert.equal((source.match(/aria-label="连接诊断返回提示"/g) ?? []).length, 3);
  assert.equal((source.match(/tabIndex=\{0\}/g) ?? []).length >= 4, true);
});

test("diagnostic return actions remain explicit and discard old return intent", () => {
  const start = source.indexOf("{view === \"Settings\" && <>");
  const end = source.indexOf("<SettingsPage", start);
  assert.ok(start >= 0 && end > start, "find the Settings diagnostic return actions");
  const actions = source.slice(start, end);
  assert.match(actions, /setAssistCodeDiagnosticReturn\(null\)/);
  assert.match(actions, /setAssistCode\(null\)/);
  assert.match(actions, /setRelayDiagnosticReturn\(null\)/);
  assert.match(actions, /setDeviceDiagnosticReturn\(null\)/);
  assert.match(actions, /startManualRecoveryReturn\("assist-code"\)/);
  assert.match(actions, /startManualRecoveryReturn\("device-list"\)/);
  assert.doesNotMatch(actions, /connectDevice|onJoin|自动连接|自动重连/);
});
